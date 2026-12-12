"""Download release assets without credentials and check them against the local build."""
import argparse
import hashlib
import json
import re
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import Request, urlopen


def require(value, message):
    if not value:
        raise SystemExit(message)
    return value


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(url):
    request = Request(url, headers={"User-Agent":"hrenovium-public-verification",
                                    "Cache-Control":"no-cache", "Accept":"application/vnd.github+json"})
    with urlopen(request, timeout=60) as response:
        return json.load(response)


def verify():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dist", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--archived", action="store_true", help="Check a previous public tag")
    parser.add_argument("--jobs", type=int, choices=(1, 2, 3), default=1,
                        help="Parallel downloads after checking the signed manifest")
    args = parser.parse_args()
    dist, output = args.dist.resolve(), args.output.resolve()
    require(dist != output, "Use a separate verification folder")
    output.mkdir(parents=True, exist_ok=True)
    manifest = json.loads((dist/"release-manifest.json").read_text("utf-8-sig"))
    tag = f"{manifest['tag']}-r{manifest['build_revision']}"
    require(re.fullmatch(r"[0-9.]+-[0-9.]+-r[0-9]+", tag), "Unexpected tag")
    repo = "saske2k18/hrenovium"
    api = "https://api.github.com/repos/"+repo
    release = read(api+"/releases/tags/"+tag)
    require(release["tag_name"] == tag and not release["draft"] and not release["prerelease"],
            "Expected a public stable release")
    if manifest["build_revision"] >= 15:
        require(release["name"] == f"HrenOvium Stable 1.{manifest['build_revision']} · Windows x64",
                "Unexpected Stable release name")
        require(manifest.get("install_test_passed") is True and manifest.get("installed") is False,
                "Expected a tested public package, not local installation state")
    if not args.archived:
        require(read(api+"/releases/latest")["id"] == release["id"], "Latest release differs")
    commit = read(api+"/commits/"+tag)["sha"]
    require(commit == manifest["repo_commit"], "Unexpected source revision")
    print("Public", release["html_url"], commit, flush=True)
    expected = ["release-manifest.json", "SHA256SUMS.txt", "HrenOvium-setup-x64.exe",
                "HrenOvium-windows-x64.zip", "HrenOvium-Media-Module-x64.zip"]
    files = {a["name"]:a for a in release["assets"]}
    require(set(files) == set(expected), "Unexpected assets")
    def download(name):
        local = dist/name
        remote = output/name
        info = files[name]
        url = f"https://github.com/{repo}/releases/download/{tag}/{name}"
        sha = digest(local)
        require(info["browser_download_url"] == url and info["state"] == "uploaded" and
                info["size"] == local.stat().st_size and info["digest"] == "sha256:"+sha, "Metadata mismatch " + name)
        require(not remote.is_symlink() and (not remote.exists() or not remote.samefile(local)),
                "Use a separate verification file")
        subprocess.run(["curl.exe", "--disable", "--proto", "=https", "--proto-redir", "=https",
                        "--location", "--fail", "--silent", "--show-error", "--connect-timeout", "40",
                        "--max-time", "1200", "--retry", "3", "--output", str(remote), url], check=True)
        require(digest(remote) == sha and remote.stat().st_size == info["size"], "Download mismatch " + name)
        if name == "release-manifest.json":
            subprocess.run(["node", str(Path(__file__).with_name("verify-release-manifest.mjs")),
                            str(remote), tag], check=True)
            print()
        print("PASS", name, info["size"], sha, flush=True)

    download(expected[0])
    download(expected[1])
    with ThreadPoolExecutor(max_workers=args.jobs) as executor:
        list(executor.map(download, expected[2:]))


if __name__ == "__main__":
    verify()
