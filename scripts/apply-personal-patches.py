"""Validate a local patch series against the prepared Chromium tree."""

import argparse
import shutil
import subprocess
import tempfile
from pathlib import Path, PurePosixPath


def git_apply(root, patch, *, reverse=False, check=False):
    command = ['git', '-C', str(root), 'apply']
    if reverse:
        command.append('--reverse')
    if check:
        command.append('--check')
    return subprocess.run(
        [*command, str(patch)], capture_output=True, text=True, encoding='utf-8',
        errors='replace', check=False,
    )


def require_patch(root, patch, *, reverse=False):
    result = git_apply(root, patch, reverse=reverse)
    if result.returncode:
        raise SystemExit(f'Could not apply {patch.name}:\n{result.stderr.strip()}')


def get_paths(patches):
    paths = set()
    for patch in patches:
        for line in patch.read_text(encoding='utf-8').splitlines():
            if line.startswith('diff --git a/'):
                # Binary diffs have no --- / +++ header. Our Chromium resource
                # paths use unquoted names and retain the same destination.
                old, sep, new = line[len('diff --git a/'):].partition(' b/')
                if not sep or old != new:
                    raise SystemExit(f'Unsupported diff header in {patch.name}: {line}')
                line = '+++ b/' + new
            if line.startswith(('--- a/', '+++ b/')):
                relative = PurePosixPath(line[6:].split('\t', 1)[0])
                if relative.is_absolute() or '..' in relative.parts or ':' in str(relative):
                    raise SystemExit(f'Invalid source path {relative} in {patch.name}')
                paths.add(Path(*relative.parts))
    return paths


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check-only', action='store_true',
                        help='Validate the series without modifying the source tree.')
    parser.add_argument('source', type=Path)
    parser.add_argument('series', type=Path)
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    series = args.series.resolve(strict=True)
    patches = [
        (series.parent / line).resolve(strict=True)
        for entry in series.read_text(encoding='utf-8-sig').splitlines()
        if (line := entry.split('#', 1)[0].strip())
    ]
    pending = []
    with tempfile.TemporaryDirectory(prefix='patch-series-', dir=source.parent) as directory:
        stage = Path(directory)
        # Otherwise Git discovers the outer Windows packaging repository and
        # silently skips paths outside this temporary subdirectory.
        subprocess.run(['git', 'init', '--quiet', str(stage)], check=True)
        for relative in get_paths(patches):
            original = source / relative
            if original.is_file():
                target = stage / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(original, target)

        # Undo newer patches first so that they can extend earlier patches.
        for patch in reversed(patches):
            if git_apply(stage, patch, reverse=True, check=True).returncode:
                pending.append(patch)
            else:
                require_patch(stage, patch, reverse=True)

        # Validate the whole series before applying any pending patches to Chromium.
        for patch in patches:
            require_patch(stage, patch)

    if args.check_only:
        print(f'Validated {len(patches)} patches; {len(pending)} pending.')
        return

    for patch in reversed(pending):
        require_patch(source, patch)
        print(f'Applied {patch.name}')


if __name__ == '__main__':
    main()
