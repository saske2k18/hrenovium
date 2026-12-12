"""Verify HrenOvium desktop detail icons without modifying the checkout.

From repository root, with the patch in patches/custom or beside this script:
py -B scripts/verify-native-detail-symbols.py <src> <output> [--browser <exe>] [--clang]
"""
import argparse
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile

CASES = (
    ("Сведения о сайте",
     'secure_page_info_chrome_refresh_old page_info_custom',
     'components/omnibox/browser/location_bar_model_util.cc'),
    ("Веб-страница",
     'page_chrome_refresh_old public',
     'components/omnibox/browser/autocomplete_match.cc'),
    ("Показать",
     'eye_refresh_old visibility',
     'chrome/browser/ui/views/location_bar/cookie_controls/cookie_controls_page_action_controller.cc'),
    ("Скрыть",
     'eye_crossed_refresh_old visibility_off',
     'chrome/browser/ui/views/location_bar/cookie_controls/cookie_controls_page_action_controller.cc'),
    ("Файлы cookie",
     'cookie_chrome_refresh_old cookie',
     'chrome/browser/ui/views/page_info/page_info_main_view.cc'),
    ("Загрузка идёт",
     'download_in_progress_chrome_refresh_old arrow_downward_alt download_in_progress_touch_old',
     'chrome/browser/ui/views/download/bubble/download_toolbar_ui_controller.cc'),
    ("Файл",
     'insert_drive_file_outline_old draft',
     'chrome/browser/ui/views/download/bubble/download_bubble_row_view.cc'),
    ("Подробности",
     'chevron_right_chrome_refresh_old chevron_right',
     'chrome/browser/ui/views/download/bubble/download_bubble_row_view.cc'),
    ("Звук",
     'volume_up_chrome_refresh_old volume_up',
     'chrome/browser/ui/tabs/alert/tab_alert_icon.cc'),
    ("Без звука",
     'volume_off_chrome_refresh_old volume_off',
     'chrome/browser/ui/tabs/alert/tab_alert_icon.cc'),
    ("Мини-плеер",
     'picture_in_picture_alt_old picture_in_picture_alt',
     'chrome/browser/ui/tabs/alert/tab_alert_icon.cc'),
    ("Вынести видео",
     'picture_in_picture_old picture_in_picture',
     'chrome/browser/renderer_context_menu/render_view_context_menu.cc'),
    ("Вернуть видео",
     'pip_exit_old pip_exit',
     'chrome/browser/renderer_context_menu/render_view_context_menu.cc'),
    ("К вкладке",
     'back_to_tab_chrome_refresh_old back_to_tab',
     'chrome/browser/ui/views/frame/picture_in_picture_browser_frame_view.cc'),
    ("Инкогнито",
     'incognito_refresh_menu_old incognito',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Приватный профиль",
     'incognito_old incognito_circle_filled',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Пароли",
     'password_manager_old password_manager',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Оплата",
     'credit_card_chrome_refresh_old credit_card',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Документы",
     'id_card_old id_card',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Позже",
     'read_later_add_old list_alt_add',
     'chrome/browser/ui/toolbar/reading_list_sub_menu_model.cc'),
    ("Превью вкладки",
     'globe_old globe',
     'chrome/browser/ui/views/tabs/hovercard/tab_hover_card_bubble_view.cc'),
    ("QR-код",
     'qr_code_chrome_refresh_old qr_code',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Адрес",
     'location_on_chrome_refresh_old location_on',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Геопозиция выкл.",
     'location_off_chrome_refresh_old location_off',
     'chrome/browser/ui/views/page_info/page_info_view_factory.cc'),
    ("Поездки",
     'trip_old trip',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
    ("Профили",
     'account_manage_chrome_refresh_old manage_accounts',
     'chrome/browser/ui/toolbar/app_menu_model.cc'),
)
names = [case[1] for case in CASES]
labels = [case[0] for case in CASES]

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path)
parser.add_argument('output', type=Path)
parser.add_argument('--browser', type=Path)
parser.add_argument('--clang', action='store_true')
args = parser.parse_args()
s = args.source.resolve()
d = args.output.resolve()
d.mkdir(parents=True, exist_ok=True)
os.environ['PYTHONDONTWRITEBYTECODE'] = '1'
scripts = Path(__file__).parent.resolve()
if not (scripts / 'verify-native-symbols.py').is_file():
    scripts = Path.cwd() / 'scripts'
ops = runpy.run_path(str(scripts / 'verify-native-symbols.py'))
patch = Path(__file__).resolve().with_name('hr15-native-detail-symbols.patch')
if not patch.is_file():
    patch = scripts.parent / 'patches/custom' / patch.name


def require(ok, message):
    if not ok:
        raise ValueError(message)


def parse_patch():
    """Recover both versions from the single contiguous edit in each icon."""
    before, after = {}, {}
    raw = patch.read_bytes()
    require(b'\r' not in raw, 'Expected LF')
    for section in raw.decode('utf-8').split('diff --git ')[1:]:
        head, src, dst, hunk, *changes = section.splitlines(keepends=True)
        name = dst.removeprefix('+++ b/').strip()
        require(re.fullmatch(r'[a-z0-9_/]+\.icon', name) and
                Path(name).parent.as_posix() in ops['DIRS'] and name not in before and
                head == f'a/{name} b/{name}\n' and src == f'--- a/{name}\n', head)
        info = re.fullmatch(r'@@ -(\d+),(\d+) \+(\d+),(\d+) @@\n', hunk)
        require(info and info[1] == info[3], hunk)
        prefix = (s / name).read_text('utf-8').splitlines(True)[:int(info[1])-1]
        left, right = [], []
        for line in changes:
            if line == '\\ No newline at end of file\n':
                left[-1] = left[-1].removesuffix('\n')
                continue
            require(line[0] in ' +-','Unexpected edit in '+name)
            if line[0] != '+':
                left.append(line[1:])
            if line[0] != '-':
                right.append(line[1:])
        require(len(left) == int(info[2]) and len(right) == int(info[4]), name)
        before[name] = ''.join(prefix + left)
        after[name] = ''.join(prefix + right)
        require(before[name] != after[name] and
                ops['representations'](before[name]) == ops['representations'](after[name]), name)
    for older in (ops['PATCH'], ops['TOOLBAR']):
        original = set(re.findall(r'^diff --git a/(\S+) b/', older.read_text('utf-8'), re.M))
        require(not original.intersection(before), f'Duplicate resource in {older}')
    flag = []
    if all((s / name).read_text('utf-8') == text for name, text in after.items()):
        flag = ['--reverse']
    expected = after if flag else before
    for name in before:
        require((s / name).read_text('utf-8') == expected[name], 'Source mismatch: ' + name)
    subprocess.run(['git', '-C', str(s), 'apply', '--check', '--whitespace=nowarn',
                    *flag, str(patch)], check=True)
    return before, after


def verify_files(root, files):
    records, covered, designs = {}, set(), {}
    locations = ['name\tresource\tcall']
    for label, group, call in CASES:
        code = (s / call).read_text('utf-8')
        base = None
        for stem in group.split():
            name = paths[stem]
            symbol = 'k' + ''.join(part.title() for part in stem.split('_')) + 'Icon'
            match = re.search(r'\b' + symbol + r'\b', code)
            require(match, f'{symbol} missing in {call}')
            line = code.count('\n', 0, match.start()) + 1
            locations.append(f'{label}\t{name}\t{call}:{line}')
            require(name not in covered, f'Repeated resource {name}')
            covered.add(name)
            target = root / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(files[name], encoding='utf-8', newline='\n')
            geometry = ops['geometry'](target)
            if base is None:
                base = geometry
            require(geometry == base, f'Divergent variants for {label}')
            records[name] = target
        designs[group.split()[0]] = base
    require(set(files) == covered, 'Unexpected icon edits')
    require(len(set(designs.values())) == len(designs)-1 and
            designs['globe_old'] == designs['page_chrome_refresh_old'], 'Only the globe is shared')
    (d / 'calls.tsv').write_text('\n'.join(locations) + '\n', encoding='utf-8')
    return records


def render(old,color,dip):
    t=re.sub(r'//[^\n]*','',old)
    blocks=re.split(r'CANVAS_DIMENSIONS,\s*(\d+),',t)[1:]
    reps={int(k):v for k,v in zip(blocks[::2],blocks[1::2])}
    dim=min((n for n in reps if n>=dip),default=max(reps))
    data=reps[dim]
    parts=[f'<g transform="scale({20/dim})" fill="{color}">']
    path=''
    fill='evenodd'
    commands={'ARC_TO':'A','CUBIC_TO':'C','LINE_TO':'L','H_LINE_TO':'H','V_LINE_TO':'V','QUADRATIC_TO':'Q','QUADRATIC_TO_SHORTHAND':'T','CLOSE':'Z','MOVE_TO':'M'}
    for line in (data+'\nNEW_PATH').splitlines():
        if not line.strip():continue
        op,*args=line.strip().rstrip(',').split(',')
        args=[x.strip().rstrip('f') for x in args]
        if op=='FILL_RULE_NONZERO':
            fill='nonzero'
        elif op=='NEW_PATH':
            parts.append(f'<path d="{path}" fill-rule="{fill}"/>')
            path='';fill='evenodd'
        elif op=='CIRCLE':
            x,y,rad=map(float,args)
            path+=f'M{x+rad} {y}a{rad} {rad} 0 1 1 {-2*rad} 0a{rad} {rad} 0 1 1 {2*rad} 0Z'
        else:
            c=commands[op.removeprefix('R_')]
            if op.startswith('R_'):c=c.lower()
            path+=c+' '.join(args)
    return ''.join(parts+['</g>'])
def draw(records, sizes, schemes, rounded=False):
    blocks=[]
    half=(len(names)+1)//2
    cell=sum(x+20 for x in sizes)
    gw=146+cell*2*len(schemes)+40
    width=gw*2;height=58+half*(max(sizes)+19)
    for col in range(2):
        dx=gw*col
        for sc,(bg,fg,muted,edge) in enumerate(schemes):
            x0=dx+(146+sc*cell*2+10*sc if sc else 0)
            blocks.append(f'<rect x="{x0}" width="{dx+gw-x0}" height="{height}" fill="{bg}"/>')
            for b,title in enumerate(['Сейчас','Эскиз']):
                x=dx+146+sc*(cell*2+10)+b*cell
                blocks.append(f'<text x="{x+cell//2}" y="20" fill="{fg if b else muted}" text-anchor="middle" font-size="12">{title}</text>')
                for i in range(-1,half):
                    index=i+col*half
                    if index>=len(names):continue
                    y=36 if i<0 else 56+(max(sizes)+19)*i+max(sizes)//2
                    if b==0 and sc==0 and i>=0:
                        blocks.append(f'<text x="{dx+16}" y="{y+4}" fill="{fg}" font-size="12">{labels[index]}</text>')
                    tx=x
                    for sz in sizes:
                        if i<0:
                            blocks.append(f'<text x="{tx+10+sz//2}" y="39" text-anchor="middle" fill="{muted}" font-size="10">{sz}</text>')
                        else:
                            key=paths[names[index].split()[int(rounded)]]
                            sym=ops['render'](ops['geometry'](records[key]),fg) if b else render(before[key],fg,sz)
                            blocks.append(f'<g transform="translate({tx+10} {y-sz//2}) scale({sz/20})">{sym}</g>')
                        tx+=sz+20
                if b: blocks.append(f'<path d="M{x}.5 8 V{height-10}" stroke="{edge}"/>')
    svg=f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" font-family="Segoe UI, sans-serif">'+'\n'.join(blocks)+'</svg>'
    return svg,width,height

before, after = parse_patch()
paths = {Path(path).stem: path for path in after}
with tempfile.TemporaryDirectory(dir=d) as work:
    root = Path(work)
    records = verify_files(root, after)
    ops['aggregate'](s, root, records, args.clang)
    light = ('#f7f8fa', '#292c32', '#5f6570', '#e4e6ea')
    dark = ('#242429', '#f0f0f2', '#bdbec5', '#38383e')
    sheets = [('toolbar-details', [light, dark], [16, 20, 24]),
              ('rounded', [light, dark], [16, 20, 24]),
              ('detail', [light], [46])]
    for label, schemes, sizes in sheets:
        svg, width, height = draw(records, sizes, schemes, label == 'rounded')
        f = d / (label + '.svg')
        f.write_text(svg, encoding='utf-8')
        if args.browser:
            capture = ops['CAPTURE'].replace(
                "'--disable-background-networking',",
                "'--disable-background-networking','--no-proxy-server',"
                "'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',")
            subprocess.run(['node', '--input-type=module', '-e', capture,
                            str(args.browser.resolve()), str(root / ('profile-' + label)),
                            f.as_uri(), str(d / (label + '.png')), str(width), str(height)],
                           check=True, cwd=scripts)
print(f'PASS {len(records)} icon files across {len(CASES)} pairs. Proof sheets in {d}.')
