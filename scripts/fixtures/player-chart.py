"""Generate the test card for verify-player-tools.mjs with local FFmpeg."""
import argparse
import subprocess
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("ffmpeg", type=Path)
    parser.add_argument("file", type=Path)
    args = parser.parse_args()
    args.file.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        str(args.ffmpeg.resolve(strict=True)), "-nostdin", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc2=size=480x210:rate=25,"
        "drawbox=x=0:y=0:w=38:h=38:color=white:t=fill,pad=480:270:0:30:black",
        "-f", "lavfi", "-i", "aevalsrc=0.11*sin(2*PI*110*t)+"
        "0.08*sin(2*PI*1700*t)+0.08*sin(2*PI*6100*t):s=48000",
        "-t", "38", "-threads", "2", "-c:v", "libvpx", "-speed", "6",
        "-deadline", "realtime", "-g", "25", "-b:v", "380k", "-c:a", "libopus",
        "-n", str(args.file.resolve()),
    ], check=True)


if __name__ == "__main__":
    main()
