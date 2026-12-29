"""Compare complete local voice sessions in the bundled Windows runtime.

Use only our test WAV. No profile, system audio, user files or speech cache.
Measure the child, excluding the .NET launcher and the controller. Private
bytes are committed memory, working set includes shared resident pages.
"""
import argparse
import base64
import ctypes as c
import io
import json
import os
from pathlib import Path
import statistics
import struct
import subprocess as sp
import sys
import time
import wave
from concurrent.futures import ThreadPoolExecutor

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument("out",type=Path)
parser.add_argument("--core",type=Path,default=Path(sys.executable).parent.parent)
parser.add_argument("--reference",type=Path,help="Previous studio.py from an already verified local package")
parser.add_argument("--input",type=Path,default=Path("docs/audit-r11/English.wav"))
parser.add_argument("--configs",nargs="+",default=["installed"])
parser.add_argument("--device",choices=("cpu","cuda","subtitles"),default="subtitles")
parser.add_argument("--trials",type=int,default=2)
args=parser.parse_args()
args.out.parent.mkdir(parents=True,exist_ok=True)
sys.stdout.reconfigure(encoding="utf-8")
exe=args.core/"runtime/python.exe"
if args.device!="subtitles":
    # The fixture contains our synthetic English sentence.
    sample=sp.check_output([args.core.parent/"media-downloader/ffmpeg.exe","-loglevel","error","-i",
           args.input,"-ac","1","-ar","16000","-f","s16le","-"])
    assert 40000<len(sample)<320000
    pcm=base64.b64encode(sample).decode()
class Counters(c.Structure):
    _fields_=[("cb",c.c_ulong),("faults",c.c_ulong)]+[(s,c.c_size_t) for s in
     "peakSet set peakPool pool peakNonPool nonPool page peakPage private".split()]
mem=c.WinDLL("psapi.dll").GetProcessMemoryInfo
mem.argtypes=[c.c_void_p,c.POINTER(Counters),c.c_ulong]
mem.restype=c.c_int
kernel=c.WinDLL("kernel32.dll",use_last_error=True)
kernel.OpenProcess.argtypes=[c.c_ulong,c.c_int,c.c_ulong]
kernel.OpenProcess.restype=c.c_void_p
kernel.CloseHandle.argtypes=[c.c_void_p]
kernel.GetProcessTimes.argtypes=[c.c_void_p]+[c.POINTER(c.c_uint64)]*4
def stats(handle):
    a=Counters()
    a.cb=c.sizeof(a)
    times=[c.c_uint64() for _ in range(4)]
    if not mem(handle,c.byref(a),a.cb) or not kernel.GetProcessTimes(handle,*(c.byref(x) for x in times)):
        raise c.WinError()
    return dict(commitMiB=round(a.private/1048576,2),setMiB=round(a.set/1048576,2),
                peakSetMiB=round(a.peakSet/1048576,2),cpuMs=round((times[2].value+times[3].value)/10000,2))
configs={
    "installed":{},
    "blas":dict(OPENBLAS_NUM_THREADS="1"),
    "lean":dict(OPENBLAS_NUM_THREADS="1",CT2_PACKED_GEMM="0"),
    "latency":dict(OPENBLAS_NUM_THREADS="1",CT2_PACKED_GEMM="0",KMP_BLOCKTIME="1"),
    "wait5":dict(OPENBLAS_NUM_THREADS="1",CT2_PACKED_GEMM="0",KMP_BLOCKTIME="5"),
    "keep":dict(OPENBLAS_NUM_THREADS="1",KMP_BLOCKTIME="1"),
    "dnn":dict(OPENBLAS_NUM_THREADS="1",CT2_USE_MKL="0",KMP_BLOCKTIME="1"),
}
if args.reference:
    assert args.reference.is_file() and args.reference.name=="studio.py"
    configs["reference"]={}
def run(cfg):
    stamp=time.monotonic()
    # Keep identical local paths for the two revisions. Only the worker
    # source is switched. Never overwrite the installed module or settings.
    command=[exe,"-B","studio.py"]
    if cfg=="reference":
        command=[exe,"-B","-c","import sys,pathlib; __file__='studio.py'; "
                 "exec(compile(pathlib.Path(sys.argv[1]).read_bytes(),__file__,'exec'))",
                 str(args.reference.resolve())]
    child=sp.Popen(command,stdin=sp.PIPE,stdout=sp.PIPE,cwd=args.core,
            env={**os.environ,**configs[cfg]},creationflags=sp.CREATE_NO_WINDOW)
    handle=kernel.OpenProcess(0x410,0,child.pid)
    jobs=ThreadPoolExecutor(1)
    def exchange(req):
        req["id"]=73
        b=json.dumps(req).encode("utf-8")
        child.stdin.write(struct.pack("<I",len(b))+b)
        child.stdin.flush()
        n=struct.unpack("<I",child.stdout.read(4))[0]
        assert n<1000000
        data=json.loads(child.stdout.read(n))
        assert data.get("id")==73 and not data.get("error"),data.get("error")
        return data
    def request(**kw):
        return jobs.submit(exchange,kw).result(timeout=45)
    try:
        assert handle
        voices=["ru-voca-f","ru-voca-m"]
        assert set(voices)<=set(request(action="status")["voices"])
        row=dict(config=cfg,device=args.device,options=stats(handle),
                 optionsMs=round(1000*(time.monotonic()-stamp)))
        opts=dict(mode="local",cache=False,device=args.device)
        if args.device!="subtitles":
            opts["device"]=args.device
            assert request(action="prepare",source="en",target="ru",voice=voices[0],options=opts)["ready"]
        timings=[]
        cpu=[]
        lengths={}
        words=set()
        for i in range(8):
            voice=voices[i%2]
            payload=dict(source="en",target="ru",voice=voice,rate=1.25,span=2.7,options=opts)
            if args.device=="subtitles":
                payload.update(action="translate",text="Hello, welcome to the world of science.")
            else:payload.update(action="listen",pcm=pcm)
            then=time.monotonic()
            before=stats(handle)
            ans=request(**payload)
            assert "science" in ans["text"].lower() and "наук" in ans["translation"] and voice==ans["voice"]
            words.add(ans["translation"])
            raw=base64.b64decode(ans["audio"],validate=True)
            with wave.open(io.BytesIO(raw)) as w:
                assert w.getframerate()==24000 and w.getnchannels()==1
                length=round(w.getnframes()/24)
                assert 1100<length<3200
                lengths[voice]=length
            wall=round(1000*(time.monotonic()-then),2)
            if i==0:
                row["first"]=stats(handle)
                row["firstMs"]=round(1000*(time.monotonic()-stamp))
            # Include work done between cues, e.g. idle threadpool spins.
            time.sleep(.24)
            after=stats(handle)
            if i>=2:
                timings.append(wall)
                cpu.append(after["cpuMs"]-before["cpuMs"])
        row.update(steady=after,wallMs=round(statistics.median(timings),1),
            maxMs=max(timings),meanCpuMs=round(statistics.mean(cpu),1),audioMs=lengths,translation=sorted(words))
        return row
    finally:
        if handle:kernel.CloseHandle(handle)
        try:
            child.stdin.close()
            assert child.wait(10)==0
        except (BrokenPipeError,sp.TimeoutExpired):
            if child.poll() is None:child.kill()
            child.wait()
            raise
        finally:
            jobs.shutdown()
            child.stdout.close()

rows=[]
for trial in range(args.trials):
    for cfg in args.configs[::1 if trial%2==0 else -1]:
        row=run(cfg)
        rows.append(row)
        print(cfg,row["optionsMs"],row["firstMs"],row["wallMs"],row["meanCpuMs"],
              row["steady"]["commitMiB"],row["steady"]["setMiB"],flush=True)
        args.out.write_text(json.dumps(rows,ensure_ascii=False,indent=2)+"\n","utf-8",newline="\n")
