"""Compare ONNX defaults with the packaged local Russian voice session.

Run in the installer's Python runtime. Each measurement uses a new process
and the same two voices, local translation, 1.25x and time-stretch. The CPU
figure includes all the process's threads and can exceed wall time.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import statistics
import subprocess
import sys
import time

parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument("out",type=Path)
parser.add_argument("--run",choices=("default","bounded"))
args=parser.parse_args()

def trial():
    core=Path(sys.executable).parent.parent
    spec=importlib.util.spec_from_file_location("studio",core/"studio.py")
    studio=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(studio)
    if hasattr(studio,"configure_inference"):studio.configure_inference()
    def forbid(*args,**kwargs):
        raise AssertionError("Expected local-only processing")
    studio.online=forbid
    assert len(studio.compact_voices())==2
    if args.run=="default":
        from functools import lru_cache
        @lru_cache(maxsize=1)
        def original():
            from tiny_voca_ru.infer import OnnxSynthesizer
            from tiny_voca_ru.frontend.stress import FullStress
            root=studio.VOICES/"voca"
            return OnnxSynthesizer(root),FullStress(root/"omograph.onnx",local_files_only=True)
        studio.compact_tts=original
    req=dict(action="translate",source="en",target="ru",voice=studio.VOCA[0],rate=1.25,
             span=2.6,options={"cache":False,"mode":"local"},text="Hello, welcome to the world of science.")
    start=time.monotonic()
    import ctranslate2, numpy
    assert studio.phrase(req)["audio"]
    cold=time.monotonic()-start
    session=studio.compact_tts()[0].session
    state=session.get_session_options()
    if args.run=="bounded":
        assert state.intra_op_num_threads==2
        assert state.get_session_config_entry("session.intra_op.allow_spinning")=="0"
    timings=[]
    cpu=time.process_time()
    for i in range(10):
        req["voice"]=studio.VOCA[i%2]
        start=time.monotonic()
        result=studio.phrase(req)
        timings.append(time.monotonic()-start)
        assert result["audio"] and result["voice"]==req["voice"] and "наук" in result["translation"]
    elapsed=time.process_time()-cpu
    return dict(mode=args.run,first_ms=round(1000*cold),wall_ms=round(1000*statistics.median(timings)),
                mean_cpu_ms=round(1000*elapsed/len(timings)),longest_ms=round(1000*max(timings)))

if args.run:
    print(json.dumps(trial()))
else:
    rows=[]
    for mode in ["default","bounded","bounded","default"]*2:
        result=subprocess.check_output([sys.executable,"-B",__file__,args.out,"--run",mode])
        rows.append(json.loads(result))
        print(rows[-1],flush=True)
    medians={mode:{k:statistics.median(r[k] for r in rows if r["mode"]==mode)
                   for k in ("first_ms","wall_ms","mean_cpu_ms")} for mode in ("default","bounded")}
    print(medians)
    args.out.parent.mkdir(parents=True,exist_ok=True)
    args.out.write_text(json.dumps(dict(runs=rows,medians=medians),indent=2)+"\n","utf8",newline="\n")
