"""Verify the download links and the checked-in illustrations for one release."""
import argparse
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("revision", type=int)
parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
args = parser.parse_args()
root = args.root.resolve()
rev = args.revision
showcase = f"docs/showcase/r{rev}/"
text = (root / "README.md").read_text("utf-8-sig")
name = f"HrenOvium Stable 1.{rev}"


def require(ok, cause):
    if not ok:
        raise SystemExit(cause)


require(f">{name}</h1>" in text or text.startswith("# " + name + "\n"), "Stale README title")
require(f"## Что изменилось в 1.{rev}\n" in text, "Review what's new in README")
for term in ("## Начало работы", "## Как обновиться", "## Видео и перевод",
             "## Сочетания клавиш", "chrome://settings/help", "Preview", "SHA-256"):
    require(term in text, "Missing section or instruction: " + term)
if rev >= 15:
    for term in ("Снимок", "Запись", "Блокнот", "Абрикос", "Часто посещаемые"):
        require(term in text, "Review the feature guide: " + term)
anchors = {m.lower().replace(" ", "-") for m in re.findall(r"^#{1,6} (.+)$", text, re.M)}
links = re.findall(r'(?:src|href)="([^"]+)"|\]\(([^)]+)\)', text)
images = set()
binaries = set()
for pair in links:
    target = unquote(pair[0] or pair[1])
    link = urlsplit(target)
    if link.scheme:
        require(link.scheme == "https", target)
        if "/releases/download/" in link.path:
            require(link.netloc == "github.com" and link.path.startswith("/saske2k18/hrenovium/"), target)
            require(re.search(rf"-r{rev}/[^/]+$", link.path), "Old download: " + target)
            binaries.add(link.path.rsplit("/", 1)[-1])
        continue
    if not link.path:
        require(link.fragment in anchors, "Missing anchor: " + target)
        continue
    p = (root / link.path).resolve()
    require(p.is_relative_to(root) and p.is_file() and p.stat().st_size, "Missing file: " + target)
    if link.path.startswith("docs/showcase/r"):
        require(link.path.startswith(showcase), "Review old screenshot: " + target)
        require(p.suffix == ".png" and p.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n", target)
        if rev >= 31:
            require(link.path not in images, "Review duplicate illustration: " + target)
        images.add(link.path)
required_assets = {"HrenOvium-setup-x64.exe", "HrenOvium-windows-x64.zip"}
if rev >= 30:
    # The file verification panel links directly to the release's checksum list.
    required_assets.add("SHA256SUMS.txt")
require(binaries == required_assets, "Unexpected or missing release links: " +
        ", ".join(sorted(required_assets ^ binaries)))
require(images, "Check release-specific UI images in the public README")
print(f"{name} | {len(links)} checked references | {len(images)} release images")
