"""Check discovery and GPU lock contention. OMNI_TEST_LOAD=1 also loads local O5 weights."""
from contextlib import ExitStack
import fcntl
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import tempfile
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[3]


def run():
    with tempfile.TemporaryDirectory() as work, socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
        sock.close()
        real = os.environ.get('OMNI_TEST_LOAD') == '1'
        path = Path(os.environ.get('OMNI_GPU_LOCK', ROOT.parent / 'strata/gpu.lock')) if real else Path(work) / 'gpu.lock'
        with ExitStack() as stack:
            server = subprocess.Popen(
                [str(ROOT / 'start.command'), '--port', str(port), '--sleep-idle-seconds', '2'],
                env=dict(os.environ, OMNI_GPU_LOCK=str(path), LLAMA_ARG_ALIAS=""))
            try:
                url = f'http://127.0.0.1:{port}/health'
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                for _ in range(600):
                    assert server.poll() is None
                    try:
                        with opener.open(url, timeout=2) as response:
                            assert response.status == 200
                        break
                    except urllib.error.URLError:
                        time.sleep(.1)
                else:
                    raise TimeoutError('listener did not become ready')

                def models():
                    with opener.open(f'http://127.0.0.1:{port}/v1/models', timeout=2) as response:
                        assert response.status == 200
                        assert response.headers.get_content_type() == 'application/json'
                        return json.load(response)

                listing = models()
                if not real:
                    assert not path.exists(), 'model discovery opened the GPU lock'
                lock = stack.enter_context(path.open('a'))
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                assert models() == listing
                assert listing['object'] == 'list'
                model, = listing['data']
                assert model['id'] == 'MiniCPM-o-5.5'
                assert model['object'] == 'model'
                assert isinstance(model['created'], int) and model['created'] > 0
                assert model['owned_by'] == 'llamacpp'

                def session(expected):
                    subprocess.run(['node', '--input-type=module', '-e', """
                        import assert from 'node:assert/strict';
                        import {once} from 'node:events';
                        import {setTimeout as sleep} from 'node:timers/promises';
                        const ws = new WebSocket('ws://127.0.0.1:'+process.argv[1]+'/backend');
                        const done = once(ws,'close');
                        await once(ws,'open');
                        const next = async () => JSON.parse((await once(ws,'message'))[0].data);
                        ws.send(JSON.stringify({type:'session.init',payload:{
                            mode:'full_duplex',input_mode:'audio',use_tts:true,fc_duplex:false}}));
                        const start = await next();
                        if(process.argv[2]==='gpu_busy'){
                            assert.equal(start.type,'session.closed');
                            assert.equal(start.reason,'gpu_busy');
                        }else{
                            assert.equal(start.type,'session.created');
                            await sleep(2600);
                            ws.send(JSON.stringify({type:'input.append',input:{
                                input_id:'silent',force_listen:true,
                                audio_base64:Buffer.alloc(64000).toString('base64')}}));
                            const unit=await next();
                            assert.equal(unit.kind,'listen');
                            assert.equal(unit.input_id,'silent');
                            ws.send(JSON.stringify({type:'session.close'}));
                            assert.equal((await next()).type,'session.closed');
                        }
                        await done;
                    """, str(port), expected], check=True, timeout=90)

                session('gpu_busy')
                if real:
                    for _ in range(2):
                        fcntl.flock(lock, fcntl.LOCK_UN)
                        session('ready')
                        try:
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            pass
                        else:
                            raise AssertionError('lock lost before timeout')
                        # Repeated discovery must not extend the two-second idle timeout.
                        for _ in range(6):
                            assert models() == listing
                            time.sleep(.5)
                        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        with opener.open(url, timeout=2) as response:
                            assert response.status == 200
                        assert models() == listing
                        session('gpu_busy')
            finally:
                if server.poll() is None:
                    server.send_signal(signal.SIGINT)
                assert server.wait(timeout=90) == 0


if __name__ == '__main__':
    run()
