"""Assemble the public Windows release manifest after the unpacked ZIP checks.

Signing is a separate step. Files for local Preview never enter this manifest.
"""
import argparse
import csv
import hashlib
import json
import re
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from zipfile import ZipFile

FILES = {"installer_exe":"HrenOvium-setup-x64.exe",
         "media_module_zip":"HrenOvium-Media-Module-x64.zip",
         "windows_zip":"HrenOvium-windows-x64.zip"}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def git(path, *args):
    return subprocess.check_output(["git", "-C", str(path), *args],
                                   encoding="utf-8").strip()


def require(value, message):
    if not value:
        raise SystemExit(message)
    return value


def prepare():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="Chromium build/src")
    parser.add_argument("--repo", type=Path, required=True, help="Clean public source checkout")
    parser.add_argument("--dist", type=Path, required=True)
    parser.add_argument("--regression", type=Path, required=True)
    parser.add_argument("--installed", action="store_true", help="Stable EXE was installed in an isolated test system")
    args = parser.parse_args()
    src, repo, dist = args.source.resolve(), args.repo.resolve(), args.dist.resolve()
    require(not git(repo, "status", "--porcelain"), "Source checkout contains uncommitted changes")
    lock = json.loads((repo / "versions.lock.json").read_text("utf-8-sig"))
    upstream = lock["upstream"]
    require(git(src.parents[1], "rev-parse", "HEAD") == upstream["commit"], "Wrong Windows base")
    require(git(src.parents[1] / upstream["submodule"]["path"], "rev-parse", "HEAD") ==
            upstream["submodule"]["commit"], "Wrong ungoogled-chromium commit")
    version = (src / "chrome/VERSION").read_text()
    digits = dict(re.findall(r"^(\w+)=(\d+)$", version, re.M))
    actual = ".".join(digits[k] for k in ("MAJOR", "MINOR", "BUILD", "PATCH"))
    updater = (src / "chrome/browser/ui/webui/new_tab_page_third_party/personal_local_updater.cc").read_text("utf-8")
    # The comparator normalizes the engine suffix into numeric components.
    # Refuse to publish a channel whose own browser would offer it again.
    suffix = require(re.search(r'CurrentBuildTag\(\) \{\s*return [^\n;]*\+ "(-\d+(?:\.\d+)*)";', updater),
                     "The updater must declare its upstream patch version")[1]
    require(actual == lock["chromium"]["version"] and upstream["tag"] == actual + suffix,
            "The public tag and running updater use different engine versions")
    current = (src / "chrome/browser/ui/webui/hrenovium_build_version.h").read_text()
    revision = int(require(re.search(r"kCurrentHrenoviumBuildRevision = (\d+);", current),
                           "No build revision found")[1])
    require(dist.name == f"hrenovium-r{revision}", "Distribution folder does not match revision")
    commit = require(re.search(r"^LASTCHANGE=([a-f0-9]{40})", (src / "build/util/LASTCHANGE").read_text(), re.M),
                     "Missing source commit")[1]
    suite = list(csv.DictReader(args.regression.read_text("utf-8-sig").splitlines()))
    require(len(suite) >= 18 and all(int(t["exitCode"]) == 0 and int(t["passes"]) > 0 for t in suite),
            "Regression suite missing or failed")
    tag = upstream["tag"] + "-r" + str(revision)
    root = "https://github.com/saske2k18/hrenovium/releases/download/" + tag + "/"
    artifacts = {}
    for key, name in FILES.items():
        path = dist / name
        artifacts[key] = dict(file=name, sha256=digest(path), bytes=path.stat().st_size, url=root + name)
    media = next(x for x in json.loads((repo / "tools/studio/catalog.json").read_text("utf-8-sig"))
                 if x["group"] == "media")
    require(artifacts["media_module_zip"]["sha256"] == media["hash"], "Unexpected media module")
    output = src / "out/Default"
    with ZipFile(dist / FILES["windows_zip"]) as z:
        for name in ("chrome.exe", "chrome.dll", "resources.pak", "locales/ru.pak", "locales/en-US.pak"):
            with z.open("HrenOvium-windows-x64/" + name) as f:
                require(hashlib.file_digest(f, "sha256").hexdigest() == digest(output / name),
                        "Archive differs from build: " + name)
    series = repo / "patches/custom/series"
    contents = hashlib.sha256()
    for line in series.read_text("utf-8-sig").splitlines():
        patch = line.partition("#")[0].strip()
        if patch:
            contents.update((digest(series.parent / patch) + "  " + patch + "\n").encode())
    stamp = datetime.fromtimestamp((dist / FILES["installer_exe"]).stat().st_mtime, timezone.utc)
    manifest = dict(product="hrenovium", tag=upstream["tag"], build_revision=revision,
                    repo_commit=git(repo, "rev-parse", "HEAD"), upstream_windows_commit=upstream["commit"],
                    ungoogled_chromium_commit=upstream["submodule"]["commit"], chromium_source_commit=commit,
                    gn_args_sha256=digest(output / "args.gn"), patch_series_sha256=digest(series),
                    ordered_patch_digests_sha256=contents.hexdigest(), built_at_utc=stamp.isoformat(),
                    # Consumers reject installed=true. It describes the local
                    # package, not the publisher's verification machine.
                    verified=True, launch_test_passed=True, installed=False,
                    install_test_passed=args.installed, artifacts=artifacts)
    (dist / "release-manifest.json").write_text(json.dumps(manifest, indent=2)+"\n", encoding="utf-8", newline="\n")
    (dist / "SHA256SUMS.txt").write_text("".join(
        item["sha256"]+"  "+item["file"]+"\n" for item in artifacts.values()), encoding="ascii", newline="\n")
    print(tag, manifest["repo_commit"], "unsigned")


if __name__ == "__main__":
    prepare()
