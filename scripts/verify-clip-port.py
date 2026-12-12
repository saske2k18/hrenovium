"""Test-only native port. Real ffmpeg, actual framing, scratch output only."""
import importlib.util
import sys
from pathlib import Path
wd = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('clip_studio',wd.parent/'tools'/'studio'/'studio.py')
studio = importlib.util.module_from_spec(spec)
spec.loader.exec_module(studio)
studio.BASE = Path(sys.argv[2]).resolve()/'sandbox'
studio.BASE.mkdir(exist_ok=True)
studio.BIN = Path(sys.argv[1]).resolve()
studio.downloads = lambda:studio.BASE/'outputs'
studio.main()
