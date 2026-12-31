// Single-producer / single-consumer queues. No allocation, locks, or JS in CoreAudio callbacks.
#import <AVFoundation/AVFoundation.h>
#include <AudioToolbox/AudioToolbox.h>
#include <iterator>
#define MA_NO_DEVICE_IO
#define MA_NO_DECODING
#define MA_NO_ENCODING
#define MA_NO_RESOURCE_MANAGER
#define MA_NO_NODE_GRAPH
#define MA_NO_ENGINE
#define MA_NO_GENERATION
#define MINIAUDIO_IMPLEMENTATION
#include "miniaudio.h"
#include <node_api.h>
#include <atomic>
#include <algorithm>

template<size_t N> struct Ring {
    float samples[N];
    std::atomic<uint64_t> head{0}, tail{0}, discardTo{0};
    void clear() { discardTo.store(tail.load()); }
    bool push(const float *src, size_t n) {
        auto t=tail.load();
        if (t-head.load()+n>N) return false;
        for(size_t i=0;i<n;++i) samples[(t+i)%N]=src[i];
        tail.store(t+n);
        return true;
    }
    size_t take(float *dst,size_t n,bool exact=false) {
        auto h=std::max(head.load(),discardTo.load());
        auto count=std::min<size_t>(n,tail.load()-h);
        if(exact && count<n) return 0;
        for(size_t i=0;i<count;++i) dst[i]=samples[(h+i)%N];
        head.store(h+count);
        return count;
    }
};
static Ring<24000*8> speakers;
static Ring<24000*3> mic;
static ma_resampler convert;
static bool converting=false;
static AudioUnit voice=nullptr;
static std::atomic<OSStatus> fault{noErr};
static float input[8192];
static void render(float *dst,size_t n) {
    size_t used=speakers.take(dst,n);
    std::fill(dst+used,dst+n,0.f);
}
static OSStatus playback(void*, AudioUnitRenderActionFlags*,const AudioTimeStamp*,UInt32,UInt32 n,AudioBufferList *data){
    render(static_cast<float*>(data->mBuffers[0].mData),n);
    return noErr;
}
static OSStatus record(void*, AudioUnitRenderActionFlags *flags,const AudioTimeStamp *time,UInt32 bus,UInt32 n,AudioBufferList*){
    if(n>std::size(input)){fault=kAudioUnitErr_TooManyFramesToProcess;return fault.load();}
    AudioBufferList buf{1,{{1,UInt32(n*sizeof(float)),input}}};
    OSStatus err=AudioUnitRender(voice,flags,time,bus,n,&buf);
    if(err)fault=err;
    else if(!mic.push(input,n))fault=kAudioUnitErr_CannotDoInCurrentContext;
    return err;
}
static void closeDevices(void*){
    if(!voice)return;
    AudioOutputUnitStop(voice);
    AudioUnitUninitialize(voice);
    AudioComponentInstanceDispose(voice);
    voice=nullptr;
    if(converting){ma_resampler_uninit(&convert,nullptr);converting=false;}
}
static napi_value fail(napi_env e,const char *msg){napi_throw_error(e,nullptr,msg);return nullptr;}
static napi_value error(napi_env e,const char *step,OSStatus status){
    char text[224];
    snprintf(text,sizeof text,"VoiceProcessingIO %s (OSStatus %d)",step,int(status));
    closeDevices(nullptr);
    return fail(e,text);
}
static AudioStreamBasicDescription mono(double hz){
    return {hz,kAudioFormatLinearPCM,kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved,4,1,4,1,32,0};
}
static napi_value openDevices(napi_env e,napi_callback_info){
    if(voice)return fail(e,"already started");
    @autoreleasepool {
        AVAuthorizationStatus auth=[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        if(auth==AVAuthorizationStatusNotDetermined){
            auto ready=dispatch_semaphore_create(0);
            [AVCaptureDevice requestAccessForMediaType:AVMediaTypeAudio completionHandler:^(BOOL){
                dispatch_semaphore_signal(ready);
            }];
            dispatch_semaphore_wait(ready,DISPATCH_TIME_FOREVER);
            auth=[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio];
        }
        if(auth!=AVAuthorizationStatusAuthorized)
            return fail(e,"麦克风未获授权，请在系统设置的隐私与安全性中允许当前终端使用麦克风。");
    }
    AudioComponentDescription desc{kAudioUnitType_Output,kAudioUnitSubType_VoiceProcessingIO,kAudioUnitManufacturer_Apple,0,0};
    AudioComponent component=AudioComponentFindNext(nullptr,&desc);
    if(!component)return fail(e,"VoiceProcessingIO unavailable");
    OSStatus status=AudioComponentInstanceNew(component,&voice);
    if(status)return error(e,"create",status);
    UInt32 on=1,off=0;
    // macOS requires identical client formats for both VPIO buses.
    auto format=mono(24000);
    auto config=ma_resampler_config_init(ma_format_f32,1,24000,16000,ma_resample_algorithm_linear);
    config.linear.lpfOrder=8;
    auto result=ma_resampler_init(&config,nullptr,&convert);
    if(result!=MA_SUCCESS)return error(e,"mic resampler",result);
    converting=true;
    AURenderCallbackStruct writer{playback,nullptr},reader{record,nullptr};
    // One full-duplex unit. The exact rendered samples serve as the AEC reference.
#define SET(prop,scope,bus,value) do { \
    status=AudioUnitSetProperty(voice,prop,kAudioUnitScope_##scope,bus,&value,sizeof(value)); \
    if(status)return error(e,#prop " " #scope,status); } while(false)
    SET(kAudioOutputUnitProperty_EnableIO,Input,1,on);
    SET(kAudioOutputUnitProperty_EnableIO,Output,0,on);
    SET(kAudioUnitProperty_StreamFormat,Input,0,format);
    SET(kAudioUnitProperty_StreamFormat,Output,1,format);
    SET(kAudioUnitProperty_SetRenderCallback,Input,0,writer);
    SET(kAudioOutputUnitProperty_SetInputCallback,Global,1,reader);
    SET(kAUVoiceIOProperty_BypassVoiceProcessing,Global,1,off);
#undef SET
    status=AudioUnitInitialize(voice);
    if(status)return error(e,"initialize",status);
    UInt32 bypass=1,size=sizeof bypass;
    status=AudioUnitGetProperty(voice,kAUVoiceIOProperty_BypassVoiceProcessing,kAudioUnitScope_Global,1,&bypass,&size);
    if(status || bypass)return error(e,"AEC bypass check",status);
    status=AudioOutputUnitStart(voice);
    if(status)return error(e,"start",status);
    return nullptr;
}
static napi_value stop(napi_env,napi_callback_info){closeDevices(nullptr);return nullptr;}
static napi_value enqueue(napi_env e,napi_callback_info info){
    napi_value a;size_t n=1;void* data;napi_typedarray_type ty;
    napi_get_cb_info(e,info,&n,&a,nullptr,nullptr);
    if(n!=1||napi_get_typedarray_info(e,a,&ty,&n,&data,nullptr,nullptr)!=napi_ok||ty!=napi_float32_array)
        return fail(e,"expected Float32Array");
    if(!speakers.push((float*)data,n))return fail(e,"playback queue overflow");
    return nullptr;
}
static napi_value cut(napi_env,napi_callback_info){speakers.clear();return nullptr;}
static napi_value capture(napi_env e,napi_callback_info){
    if(auto status=fault.load())return error(e,"capture or queue overrun",status);
    // One spare slot lets the converter consume the last input sample.
    float raw[240],x[161];napi_value b;
    if(!mic.take(raw,240,true))return nullptr;
    ma_uint64 in=240,out=161;
    auto result=ma_resampler_process_pcm_frames(&convert,raw,&in,x,&out);
    if(result!=MA_SUCCESS || in!=240 || out!=160)return error(e,"convert mic",result);
    napi_create_buffer_copy(e,out*sizeof(float),x,nullptr,&b);return b;
}
static napi_value tick(napi_env e,napi_callback_info){
    if(voice)return fail(e,"offline renderer only");
    float x[240];napi_value b;render(x,240);
    napi_create_buffer_copy(e,sizeof x,x,nullptr,&b);return b;
}
static napi_value init(napi_env e,napi_value m){
    napi_add_env_cleanup_hook(e,closeDevices,nullptr);
    auto bind=[&](const char* name,napi_callback cb){
        napi_value f;napi_create_function(e,name,NAPI_AUTO_LENGTH,cb,nullptr,&f);napi_set_named_property(e,m,name,f);
    };
    bind("start",openDevices);bind("stop",stop);bind("read",capture);bind("push",enqueue);bind("clear",cut);bind("tick",tick);
    return m;
}
NAPI_MODULE(audio,init)
