"""Read-only inventory and static map generator for the Chromium Windows x64 tree.

Classifies custom local code/patches, upstream Chromium files, and vendored
third_party dependencies, plus GN targets (optional when ninja is idle),
feature flags, Mojom IPC files, platform applicability, and Windows entrypoints.
The custom patch inventory includes binary files and new files in the worktree.
Does not modify build/src and skips out/Default inspection unless --with-gn
is explicitly passed when no build process is active.
"""

import argparse
import collections
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT_SRC = Path(os.environ.get('HRENOVIUM_BUILD_ROOT', str(Path(__file__).resolve().parent.parent.parent / 'chromium-base'))) / 'ungoogled-chromium-windows' / 'build' / 'src'
REPO_WIN = Path(os.environ.get('HRENOVIUM_BUILD_ROOT', str(Path(__file__).resolve().parent.parent.parent / 'chromium-base'))) / 'ungoogled-chromium-windows'
PROJECT_ROOT = Path(__file__).resolve().parent.parent

NON_WIN_TOP_DIRS = {
    'ash', 'chromeos', 'ios', 'android_webview', 'fuchsia_web',
    'remoting', 'infra', 'agents',
}
PLATFORM_SEGMENTS = {
    'android', 'ios', 'chromeos', 'ash', 'mac', 'darwin', 'cocoa',
    'linux', 'ozone', 'fuchsia', 'lacros', 'gtk', 'qt', 'wayland', 'x11',
}


def run_git(repo: Path, *args: str) -> str:
    res = subprocess.run(
        ['git', '-C', str(repo), *args],
        capture_output=True, text=True, encoding='utf-8', errors='replace', check=True,
    )
    return res.stdout


def count_series(series_file: Path) -> list[str]:
    if not series_file.is_file():
        return []
    out = []
    for line in series_file.read_text(encoding='utf-8-sig').splitlines():
        item = line.split('#', 1)[0].strip()
        if item:
            out.append(item)
    return out


def parse_patch_targets(patch_files: list[Path]) -> dict[str, list[str]]:
    by_patch: dict[str, list[str]] = {}
    for patch in patch_files:
        fields = iter(run_git(ROOT_SRC, 'apply', '--numstat', '-z', str(patch)).split('\0'))
        targets = set()
        for record in fields:
            if not record:
                continue
            _added, _removed, path = record.split('\t', 2)
            if path:
                targets.add(path)
            else:
                # For renames Git emits an empty path followed by the two
                # NUL-terminated names.
                targets.update((next(fields), next(fields)))
        by_patch[patch.name] = sorted(targets)
    return by_patch

def is_non_win_path(rel: str) -> str | None:
    parts = rel.split('/')
    if parts[0] in NON_WIN_TOP_DIRS:
        return parts[0]
    for seg in parts[:-1]:
        if seg in PLATFORM_SEGMENTS:
            return seg
    name = parts[-1]
    for marker in ('_android.', '_ios.', '_mac.', '_mm', '_chromeos.', '_ash.', '_linux.', '_fuchsia.'):
        if marker in name:
            return marker.strip('_.')
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--with-gn', action='store_true', help='Also query gn ls/desc on out/Default (only when ninja is idle)')
    parser.add_argument('--json-out', type=Path, default=None)
    args = parser.parse_args()

    tracked = [path for path in run_git(ROOT_SRC, 'ls-files', '-z').split('\0') if path]
    tracked_paths = set(tracked)
    custom_series = count_series(PROJECT_ROOT / 'patches' / 'custom' / 'series')
    custom_targets = parse_patch_targets([PROJECT_ROOT / 'patches' / 'custom' / n for n in custom_series])
    custom_paths = set().union(*custom_targets.values())
    custom_worktree_only = sorted(path for path in custom_paths - tracked_paths
                                  if (ROOT_SRC / path).is_file())

    top_counts: collections.Counter[str] = collections.Counter()
    non_win_counts: collections.Counter[str] = collections.Counter()
    ext_counts: collections.Counter[str] = collections.Counter()
    third_party_counts: collections.Counter[str] = collections.Counter()
    mojom_by_top: collections.Counter[str] = collections.Counter()
    gn_by_top: collections.Counter[str] = collections.Counter()

    for rel in tracked:
        top = rel.split('/', 1)[0]
        top_counts[top] += 1
        ext = Path(rel).suffix.lower() or '<noext>'
        ext_counts[ext] += 1
        if rel.endswith('.mojom'):
            mojom_by_top[top] += 1
        if rel.endswith('BUILD.gn') or rel.endswith('.gni'):
            gn_by_top[top] += 1
        plat = is_non_win_path(rel)
        if plat:
            non_win_counts[plat] += 1
        if top == 'third_party':
            parts = rel.split('/')
            sub = parts[1] if len(parts) > 1 else '<root>'
            third_party_counts[sub] += 1

    # Inspect key Windows runtime zones for BASE_FEATURE, IPC, and OS hooks.
    zones = {
        'startup_session': 'chrome/browser/sessions',
        'lifecycle_memory': 'chrome/browser/resource_coordinator',
        'ntp_webui': 'chrome/browser/ui/webui/new_tab_page_third_party',
        'views_frame_ui': 'chrome/browser/ui/views/frame',
        'tab_groups': 'chrome/browser/ui/tabs/saved_tab_groups',
        'omnibox': 'components/omnibox/browser',
        'privacy_network': 'chrome/browser/net',
        'importer': 'chrome/browser/importer',
        'password_store': 'components/password_manager/core/browser',
        'updates_win': 'chrome/updater',
        'os_crypt_win': 'components/os_crypt',
        'metrics_telemetry': 'components/metrics',
    }
    zone_stats = {}
    feat_re = re.compile(r'BASE_FEATURE\(')
    win_hook_re = re.compile(r'SetWindowsHookEx|RegisterHotKey|CryptProtectData|CryptUnprotectData|HWNDMessageHandler|WM_[A-Z0-9_]+|BUILDFLAG\(IS_WIN\)')
    mojom_re = re.compile(r'\binterface\s+[A-Za-z0-9_]+')

    for zname, zpath in zones.items():
        zone_prefix = zpath + '/'
        tracked_zone_files = [r for r in tracked if r.startswith(zone_prefix) or r == zpath]
        worktree_zone_files = [r for r in custom_worktree_only if r.startswith(zone_prefix) or r == zpath]
        feat_hits = 0
        win_hits = 0
        mojom_ifaces = 0
        for rel in tracked_zone_files + worktree_zone_files:
            fp = ROOT_SRC / rel
            if not fp.is_file():
                continue
            txt = fp.read_text(encoding='utf-8', errors='replace')
            feat_hits += len(feat_re.findall(txt))
            win_hits += len(win_hook_re.findall(txt))
            if rel.endswith('.mojom'):
                mojom_ifaces += len(mojom_re.findall(txt))
        zone_stats[zname] = {
            'path': zpath,
            'tracked_files': len(tracked_zone_files),
            'custom_worktree_only_files': len(worktree_zone_files),
            'base_features': feat_hits,
            'win_specific_markers': win_hits,
            'mojom_interfaces': mojom_ifaces,
        }

    uc_patches = count_series(REPO_WIN / 'ungoogled-chromium' / 'patches' / 'series')
    win_patches = count_series(REPO_WIN / 'patches' / 'series')

    gn_summary = None
    if args.with_gn:
        gn_exe = ROOT_SRC / 'out' / 'Default' / 'gn.exe'
        if gn_exe.is_file():
            gn_env = dict(os.environ)
            py_dir = str(Path(sys.executable).resolve().parent)
            gn_env['PATH'] = py_dir + os.pathsep + gn_env.get('PATH', '')
            gn_env['DEPOT_TOOLS_WIN_TOOLCHAIN'] = '0'
            gn_env.setdefault('WINDOWSSDKDIR', r'C:\Program Files (x86)\Windows Kits\10')
            gn_env.setdefault('GYP_MSVS_VERSION', '2022')
            if 'vs2022_install' not in gn_env:
                vswhere = Path(r'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe')
                if vswhere.is_file():
                    vs_res = subprocess.run(
                        [str(vswhere), '-products', '*', '-prerelease', '-latest', '-property', 'installationPath'],
                        capture_output=True, text=True, check=False,
                    )
                    if vs_res.returncode == 0 and vs_res.stdout.strip():
                        gn_env['vs2022_install'] = vs_res.stdout.strip()
            ls_res = subprocess.run(
                [str(gn_exe), 'ls', 'out/Default', '//chrome/*'],
                cwd=ROOT_SRC, env=gn_env, capture_output=True, text=True, encoding='utf-8', errors='replace', check=False,
            )
            deps_res = subprocess.run(
                [str(gn_exe), 'desc', 'out/Default', '//chrome:chrome_dll', 'deps'],
                cwd=ROOT_SRC, env=gn_env, capture_output=True, text=True, encoding='utf-8', errors='replace', check=False,
            )
            deps = [l.strip() for l in deps_res.stdout.splitlines() if l.strip().startswith('//')]
            gn_summary = {
                'chrome_targets_count': len([l for l in ls_res.stdout.splitlines() if l.strip()]),
                'chrome_dll_direct_deps_count': len(deps),
                'chrome_dll_direct_deps_sample': deps[:40],
                'gn_desc_stderr': deps_res.stderr.strip()[:400] if deps_res.returncode != 0 else '',
            }

    report = {
        'tracked_total': len(tracked),
        'top_dirs_top25': top_counts.most_common(25),
        'non_win_path_markers': non_win_counts.most_common(20),
        'extensions_top15': ext_counts.most_common(15),
        'third_party_subdirs_count': len(third_party_counts),
        'third_party_top20': third_party_counts.most_common(20),
        'gn_files_top15': gn_by_top.most_common(15),
        'mojom_files_top15': mojom_by_top.most_common(15),
        'patch_layers': {
            'ungoogled_core_count': len(uc_patches),
            'ungoogled_windows_count': len(win_patches),
            'custom_series': custom_targets,
            'custom_worktree_only': custom_worktree_only,
        },
        'zones': zone_stats,
        'gn_summary': gn_summary,
    }

    out = json.dumps(report, ensure_ascii=False, indent=2)
    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(out, encoding='utf-8')
    print(out)


if __name__ == '__main__':
    main()
