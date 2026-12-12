"""Index candidate desktop surfaces and reconcile advertised URLs with an audit run.

Usage: python scripts/inventory-surfaces.py PATH_TO_CHROMIUM_SRC AUDIT_FOLDER
Counts source units, not windows. Flags are for review, not defect counts.
"""
import csv
import json
import re
import sys
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit

project = Path(__file__).resolve().parents[1]
src, out = map(Path, sys.argv[1:])
out.mkdir(exist_ok=True, parents=True)
bases = {
    'chrome/browser/ui/views': 'Views',
    'chrome/browser/ui/toolbar': 'Toolbar',
    'chrome/browser/ui/menus': 'Menu',
    'chrome/browser/ui/color': 'Palette',
    'chrome/browser/ui/webui': 'Host',
    'chrome/browser/resources': 'WebUI',
    'ui/webui/resources': 'SharedWebUI',
    'components/webui': 'Components',
    'components/resources': 'Components',
    'ui/views/controls': 'Controls',
    'ui/views/bubble': 'Bubble',
    'ui/views/window': 'Window',
    'chrome/app': 'Startup',
}
skip = re.compile(r'(^|/)(android|ash|ios|chromeos|linux|mac|cocoa|fuchsia|lacros|gtk|wayland|x11|examples?|test(s|ing|_data)?|third_party)(/|$)|(?:_linux|_mac|_android|_chromeos|_test|_unittest|_browsertest|_interactive_uitest|_test_util|_test_utils)\.')
series = project / 'patches/custom'
touched = {}
for line in (series / 'series').read_text('utf-8-sig').splitlines():
    name = line.partition('#')[0].strip()
    if name:
        for path in re.findall(r'^\+\+\+ b/([^\r\n]+)', (series / name).read_text('utf8', errors='replace'), re.M):
            touched[path] = name
rows = []
def inspect(file, path, group, family):
    data = file.read_text('utf-8', errors='replace')
    signs = []
    for label, pattern in [
        ('fixed-min-width',r'min-width\s*:\s*(?:39[1-9]|[4-9]\d\d|\d{4,})px'),
        ('forced-colors',r'forced.colors|ForcedColors|HighContrast'),
        ('motion',r'prefers-reduced-motion|ShouldRenderRichAnimation'),
        ('shared',r'hrenovium[-_]|HrenOvium|GetColorProvider|var\(--cr-'),
        ('literal-color',r'#[a-fA-F0-9]{6}\b|SkColorSet|Color.FromArgb'),
        ('breakpoint',r'@(?:media|container)[^{]*width|GetAvailableSize'),
        ('dialog',r'<(?:cr-)?dialog|DialogDelegate|DialogModel|ShowDialog|BubbleDialog'),
    ]:
        if re.search(pattern, data):
            signs.append(label)
    rows.append([group, family, path, touched.get(path,''), ' '.join(signs)])
for base, group in bases.items():
    folder = src / base
    for f in sorted(folder.rglob('*')):
        if f.suffix not in ('.cc','.html','.css','.ts','.js','.rc') or not f.is_file():
            continue
        rel = f.relative_to(folder).as_posix()
        if skip.search(rel) or 'test.' in f.name or f.name.startswith(('test_', 'mock_', 'fake_')):
            continue
        if f.suffix in ('.js','.ts') and not (f.name.endswith('.html.ts') or 'hrenovium_sites/' in rel or re.search('dialog|panel|menu|popup|window|bubble|toolbar|_app[.]',f.name)):
            continue
        inspect(f, f.relative_to(src).as_posix(), group, rel.partition('/')[0] if '/' in rel else group)
inspect(project/'tools/studio/Setup.cs','tools/studio/Setup.cs','Setup','Setup')
def table(name, header, data):
    with (out / name).open('w', encoding='utf-8-sig', newline='') as stream:
        writer=csv.writer(stream)
        writer.writerow(header)
        writer.writerows(data)
table('surfaces.csv',['layer','family','source','last_patch','signals'],rows)
families=Counter((r[0],r[1]) for r in rows)
table('families.csv',['layer','family','files','has_patch','fixed_min_width'],[
    [*key,n,sum(bool(r[3]) for r in rows if tuple(r[:2])==key),sum('fixed-min-width' in r[4] for r in rows if tuple(r[:2])==key)]
    for key,n in sorted(families.items())])
print(len(rows),'source files,',len(families),'families',Counter(r[0] for r in rows))
if (out/'routes.json').exists():
    urls=json.loads((out/'routes.json').read_text('utf8'))
    checks=json.loads((out/'audit.json').read_text('utf8'))
    links=[]
    for url in sorted(set(urls)):
        target=urlsplit(url)
        hits=[r for r in checks if target.scheme=='chrome' and r['name'].split('/')[0]==target.netloc]
        ok=[r for r in hits if not r.get('error') and urlsplit(r['href']).netloc==target.netloc and r.get('outcome')=='rendered']
        state='rendered' if ok else 'redirect' if hits and all(r.get('outcome')=='redirect' for r in hits) else 'inspect' if hits else 'parent/isolated' if target.scheme=='chrome-untrusted' else 'not-run'
        links.append([url,state,len(ok),len(hits),', '.join(sorted(set(r['name'] for r in hits)))])
    table('routes.csv',['advertised','state','rendered_samples','samples','cases'],links)
    print(len(links),'advertised routes',Counter(r[1] for r in links))
