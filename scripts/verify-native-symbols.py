"""Verify the native symbol patch in a scratch directory and export a visual proof.

py scripts/verify-native-symbols.py <chromium-src> <output> [--browser <preview-exe>] [--clang]
Reconstruct both native symbol patches in order, preserving size and RTL data.
"""
import argparse
import collections
import html
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


PATCH = Path(__file__).resolve().parents[1] / 'patches/custom/hr14-native-symbols.patch'
TOOLBAR = PATCH.with_name('hr15-toolbar-symbols.patch')
CAPTURE = """
import { spawn } from 'node:child_process';
import { readFile,writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { connect,evaluate,waitFor } from './chromium-test-cdp.mjs';
import { closeNativeTestBrowser } from './native-browser-uia.mjs';
const [exe,profile,url,output,width,height] = process.argv.slice(1);
const proc = spawn(exe,['--user-data-dir='+profile,'--headless=new','--no-first-run',
    '--no-default-browser-check','--remote-debugging-port=0','--disable-background-networking',
    '--hide-scrollbars','about:blank'],{stdio:'ignore',windowsHide:true});
let browser,page;
try {
    const port = await waitFor(async () =>
        (await readFile(join(profile,'DevToolsActivePort'),'utf8')).split(/\\s+/)[0],'CDP');
    const json = async name => (await fetch('http://127.0.0.1:'+port+'/json/'+name)).json();
    browser = await connect((await json('version')).webSocketDebuggerUrl);
    const target = await waitFor(async () => (await json('list')).find(
        tab=>tab.type==='page' && tab.url==='about:blank'),'blank page');
    page = await connect(target.webSocketDebuggerUrl);
    await page.send('Emulation.setDeviceMetricsOverride',
        {width:+width,height:+height,deviceScaleFactor:1,mobile:false});
    await page.send('Page.navigate',{url});
    await waitFor(()=>evaluate(page,
        'document.documentElement.localName==="svg" && document.readyState==="complete"'),'sheet');
    await evaluate(page,'document.fonts.ready.then(()=>true)');
    const shot = await page.send('Page.captureScreenshot',{format:'png'});
    await writeFile(output,Buffer.from(shot.data,'base64'));
} finally {
    await closeNativeTestBrowser(proc,browser,page?[page]:[]);
}
"""
DIRS = ('chrome/app/vector_icons', 'components/vector_icons', 'ui/views/vector_icons',
        'components/omnibox/browser/vector_icons')
OPS = {'MOVE_TO': ('M', 2), 'LINE_TO': ('L', 2), 'H_LINE_TO': ('H', 1),
       'V_LINE_TO': ('V', 1), 'QUADRATIC_TO': ('Q', 4), 'CUBIC_TO': ('C', 6),
       'CLOSE': ('Z', 0), 'CIRCLE': ('O', 3), 'ROUND_RECT': ('R', 5),
       'NEW_PATH': (';', 0), 'STROKE': ('S', 1), 'FLIPS_IN_RTL': ('F', 0)}


def representations(text):
    source = re.sub(r'//[^\n]*', '', text).strip()
    sizes = [int(n) for n in re.findall(r'CANVAS_DIMENSIONS,\s*(\d+)', source)]
    if not source.startswith('CANVAS_DIMENSIONS'):
        sizes.insert(0, 48)
    return sizes, 'FLIPS_IN_RTL' in source


def staged_icons(root, scratch):
    headers = [x for x in PATCH.read_text(encoding='utf-8').splitlines() if x.startswith('diff --git ')]
    records = {}
    for header in headers:
        matched = re.fullmatch(r'diff --git a/([a-z0-9_/]+\.icon) b/\1', header)
        if not matched or str(Path(matched[1]).parent.as_posix()) not in DIRS:
            raise ValueError(header)
        name = matched[1]
        if name in records:
            raise ValueError('Repeated asset: ' + name)
        target = scratch / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / name, target)
        records[name] = target
    if not records:
        raise ValueError('Empty patch')

    def apply(*options, patch=PATCH, check=True):
        return subprocess.run(['git', 'apply', '--no-index', '--whitespace=nowarn',
                               *options, str(patch)], cwd=scratch, check=check,
                              capture_output=True)

    if TOOLBAR.is_file():
        for path in re.findall(r'^diff --git a/(\S+) b/', TOOLBAR.read_text(encoding='utf-8'), re.M):
            if path not in records:
                raise ValueError('Unexpected toolbar resource: ' + path)
        if not apply('--reverse', '--check', patch=TOOLBAR, check=False).returncode:
            apply('--reverse', patch=TOOLBAR)

    if apply('--check', check=False).returncode:
        if apply('--check', '--reverse', check=False).returncode:
            raise ValueError('Patch does not match the source tree in either direction')
        apply('--reverse')
    before = {name: representations(file.read_text('utf-8')) for name, file in records.items()}
    apply()
    apply('--reverse', '--check')
    if TOOLBAR.is_file():
        apply('--check', patch=TOOLBAR)
        apply(patch=TOOLBAR)
        apply('--reverse', '--check', patch=TOOLBAR)
    for name, file in records.items():
        if representations(file.read_text('utf-8')) != before[name]:
            raise ValueError('Size or RTL metadata changed: ' + name)
    return records


def check_cpp(root, scratch, folder):
    """Run clang-cl /Zs only, without invoking Ninja or writing any build outputs."""
    out = root / 'out/Default'
    compiler = root / 'third_party/llvm-build/Release+Asserts/bin/clang-cl.exe'
    prefix = folder if folder in DIRS[:2] else folder.removesuffix('/vector_icons')
    target = 'views' if prefix == 'ui/views' else 'vector_icons'
    ninja = (out / 'obj' / prefix / (target + '.ninja')).read_text('utf-8')
    values = dict(re.findall(r'^(defines|include_dirs|cflags_cc) = (.*)$', ninja, re.M))
    flags = '\n'.join(values[key] for key in ('defines', 'include_dirs', 'cflags_cc'))
    rsp = scratch / folder / 'syntax.rsp'
    rsp.write_text(flags.replace('$:', ':').replace('$ ', ' '), encoding='utf-8')
    header = scratch / prefix / 'vector_icons.h'
    shutil.copyfile(scratch / folder / 'generated.h', header)
    env = os.environ.copy()
    for pair in (out / 'environment.x64').read_bytes().decode('utf-8').split('\0'):
        key, _, value = pair.partition('=')
        if key.upper() == 'INCLUDE':
            env[key] = value
    subprocess.run([str(compiler), '/nologo', '/Zs', '/utf-8', '-fmsc-version=1934',
                    '-Wno-unknown-warning-option', '-I' + str(scratch), '@' + str(rsp),
                    str(scratch / folder / 'generated.cc')], env=env, cwd=out, check=True)


def aggregate(root, scratch, records, clang):
    tool = root / 'components/vector_icons/aggregate_vector_icons.py'
    for folder in DIRS:
        names = [name for name in records if name.startswith(folder + '/')]
        if not names:
            continue
        build = root / folder / 'BUILD.gn'
        if not build.exists():
            build = build.parent.parent / 'BUILD.gn'
        manifest = build.read_text('utf-8')
        for name in names:
            if '"' + Path(name).name + '"' not in manifest:
                raise ValueError('Missing from BUILD.gn: ' + name)
        directory = scratch / folder
        (directory / 'icons.rsp').write_text(' '.join(names), encoding='ascii')
        args = [sys.executable, str(tool), '--working_directory=' + str(root / folder),
                '--file_list=' + folder + '/icons.rsp', '--output_cc=' + folder + '/generated.cc',
                '--output_h=' + folder + '/generated.h']
        if (root / folder / 'vector_icons_unittest.h.template').exists():
            args.append('--output_test_h=' + folder + '/generated_test.h')
        subprocess.run(args, cwd=scratch, check=True)
        content = (directory / 'generated.cc').read_text('utf-8')
        if content.count('VECTOR_ICON_TEMPLATE_CC(') != len(names):
            raise ValueError('Unexpected symbol count in ' + folder)
        if clang:
            check_cpp(root, scratch, folder)
        print(f'{folder}: {len(names)} generated' + (' and C++ syntax checked' if clang else ''))


def geometry(file):
    # Validate command arity and the numeric literals accepted by PathElement.
    # Normalize to a 20-unit design grid only for deduplicating the proof sheet.
    designs = []
    for raw in file.read_text('utf-8').splitlines():
        line = raw.partition('//')[0].strip().rstrip(',')
        if not line:
            continue
        cmd, *args = [t.strip() for t in line.split(',')]
        if cmd == 'CANVAS_DIMENSIONS':
            scale = int(args[0]) / 20
            designs.append([])
            continue
        if cmd not in OPS or len(args) != OPS[cmd][1]:
            raise ValueError(f'{file.name}: {line}')
        if not all(re.fullmatch(r'\d+(?:\.\d+f)?', t) for t in args):
            raise ValueError(f'{file.name}: invalid C++ literal in {line}')
        values = tuple(round(float(t.rstrip('f')) / scale, 2) for t in args)
        if not all(0 <= n <= 20 for n in values):
            raise ValueError(f'{file.name}: outside canvas in {line}')
        if cmd != 'FLIPS_IN_RTL':
            designs[-1].append((OPS[cmd][0], *values))
    for design in designs:
        if not design or not any(c[0] in 'MOR' for c in design):
            raise ValueError('Empty geometry: ' + file.name)
    return tuple(designs[0])


def render(shape, color):
    parts = []
    width = None
    d = ''
    for op, *values in (*shape, (';',)):
        if op == 'S':
            width = values[0]
            continue
        style = (f'fill="none" stroke="{color}" stroke-width="{width}" stroke-linecap="round"'
                 if width else f'fill="{color}" fill-rule="evenodd"')
        if op == ';':
            if d:
                parts.append(f'<path d="{d}" {style}/>')
            d, width = '', None
        elif op == 'R':
            x, y, w, h, r = values
            parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" {style}/>')
        elif op == 'O':
            x, y, r = values
            parts.append(f'<circle cx="{x}" cy="{y}" r="{r}" {style}/>')
        else:
            d += op + ' '.join(map(str, values))
    return ''.join(parts)


def proof(records, output):
    groups = collections.defaultdict(list)
    for name, file in records.items():
        groups[geometry(file)].append(name)
    columns = 8
    width = 128 * columns
    block = 64 + 70 * ((len(groups) + columns - 1) // columns)
    height = block * 2
    svg = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" font-family="Segoe UI, sans-serif">']
    for y0, bg, fg in [(0, '#f5f6f9', '#1d2430'), (block, '#20232a', '#f4f6fb')]:
        svg.append(f'<rect y="{y0}" width="{width}" height="{block}" fill="{bg}"/>')
        svg.append(f'<text x="20" y="{y0+32}" font-size="17" font-weight="600" fill="{fg}">HrenOvium   /   {len(groups)} symbols   ·   {len(records)} resources   /   16   20   32 px</text>')
        for i, (shape, names) in enumerate(groups.items()):
            x, y = 128 * (i % columns), y0 + 65 + 70 * (i // columns)
            for dx, size in [(23, 16), (55, 20), (95, 32)]:
                svg.append(f'<g transform="translate({x+dx-size//2} {y-size//2}) scale({size/20})">{render(shape, fg)}</g>')
            label = Path(names[0]).stem.removeprefix('hrenovium_').replace('_', ' ')
            px = min(11, 199 / len(label))
            svg.append(f'<text x="{x+62}" y="{y+33}" fill="{fg}" font-size="{px}" text-anchor="middle">{html.escape(label)}</text>')
    (output / 'native-symbols.svg').write_text('\n'.join(svg + ['</svg>']), encoding='utf-8')
    (output / 'native-symbols.txt').write_text('\n'.join('  '.join(names) for names in groups.values()), encoding='utf-8')
    return width, height


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('src', type=Path)
    parser.add_argument('out', type=Path)
    parser.add_argument('--browser', type=Path)
    parser.add_argument('--clang', action='store_true', help='check generated C++ on a prepared Windows tree')
    args = parser.parse_args()
    root, output = args.src.resolve(), args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='hr-symbols-') as tmp:
        scratch = Path(tmp)
        icons = staged_icons(root, scratch)
        aggregate(root, scratch, icons, args.clang)
        width, height = proof(icons, output)
        if args.browser:
            subprocess.run(['node', '--input-type=module', '-e', CAPTURE, str(args.browser.resolve()),
                            str(scratch / 'profile'), (output / 'native-symbols.svg').as_uri(),
                            str(output / 'native-symbols.png'), str(width), str(height)],
                           cwd=Path(__file__).resolve().parent, check=True)
    print('PASS', output / 'native-symbols.svg')


if __name__ == '__main__':
    main()
