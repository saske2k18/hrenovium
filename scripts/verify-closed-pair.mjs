import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {promisify} from 'node:util';
import {connect, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser} from './native-browser-uia.mjs';

const exe = process.argv[2];
const onlyAction = process.argv[3];
assert(exe && process.platform === 'win32',
       'Usage: node verify-closed-pair.mjs EXTRACTED_CHROME_EXE [shortcut|recent|undo]');
assert(!onlyAction || ['shortcut', 'recent', 'undo'].includes(onlyAction));
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-closed-pair-'));
const server = createServer((request, response) => {
  const title = {'/left': 'Pair left', '/right': 'Pair right', '/keep': 'Keep open'}[request.url] || '';
  response.setHeader('Content-Type', 'text/html; charset=utf-8');
  response.end('<!doctype html><title>' + title + '</title><h1>' + title + '</h1>' +
      (request.url === '/left' ? '<a href="/right">Open right page</a>' : ''));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const proc = spawn(resolve(exe), ['--user-data-dir=' + profile, '--remote-debugging-port=0',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--lang=ru', '--force-renderer-accessibility', '--window-size=1150,760', origin + '/keep'],
  {stdio: 'ignore'});
const run = promisify(execFile);
let browser;

const native = String.raw`
import sys,time
import win32api,win32con,win32gui,win32process
from pywinauto import Desktop
pid=int(sys.argv[1]); action=sys.argv[2]; side=sys.argv[3]
desktop=Desktop(backend='uia')
def controls(kind):
    return [c for w in desktop.windows(process=pid) for c in w.descendants(control_type=kind) if c.is_visible()]
def obtain(kind,predicate):
    end=time.monotonic()+9
    while time.monotonic()<end:
        items=controls(kind)
        result=next((x for x in items if predicate(x.window_text())),None)
        if result:return result
        time.sleep(.08)
    raise RuntimeError(f'{action}, {kind}: {[x.window_text() for x in items]}')
def chord(*keys):
    assert win32process.GetWindowThreadProcessId(win32gui.GetForegroundWindow())[1]==pid
    for key in keys:
        win32api.keybd_event(key,0,0,0)
    for key in reversed(keys):
        win32api.keybd_event(key,0,win32con.KEYEVENTF_KEYUP,0)
if action=='pair':
    link=obtain('Hyperlink',lambda n:n=='Open right page')
    link.top_level_parent().set_focus()
    link.click_input(button='right')
    obtain('MenuItem',lambda n:n=='Предпросмотр ссылки рядом').click_input()
    obtain('Button',lambda n:n=='Оставить в разделённом виде').click_input()
elif action in ('close','close-and-undo'):
    tab=obtain('TabItem',lambda n:'Pair '+side in n)
    tab.top_level_parent().set_focus()
    assert tab.top_level_parent().window_text().startswith('Pair '+side),tab.top_level_parent().window_text()
    tab.click_input(button='right')
    obtain('MenuItem',lambda n:n.startswith('Закрыть') and 'Ctrl+W' in n).click_input()
if action=='close-and-undo':
    # ToastView exposes its action as an accessibility alert on Windows.
    # Match the user's visible label across UIA roles.
    end=time.monotonic()+8
    while time.monotonic()<end:
        buttons=[c for w in desktop.windows(process=pid)
                 for c in w.descendants(title='Вернуть обе страницы') if c.is_visible()]
        if buttons:
            tabs=controls('TabItem')
            assert len(tabs)==1 and 'Keep open' in tabs[0].window_text(),[t.window_text() for t in tabs]
            print('Toast action:',buttons[0].element_info.control_type,buttons[0].window_text())
            buttons[0].click_input()
            break
        time.sleep(.1)
    else:
        names=[(w.window_text(),[(c.element_info.control_type,c.window_text()) for c in w.descendants()
                 if c.is_visible() and c.window_text() and
                 ('страниц' in c.window_text().lower() or 'закрыт' in c.window_text().lower())])
               for w in desktop.windows(process=pid)]
        raise RuntimeError(f'No visible toast action to restore both pages. Native windows: {names}')
elif action=='shortcut':
    window=obtain('TabItem',lambda n:'Keep open' in n).top_level_parent()
    window.set_focus()
    chord(win32con.VK_CONTROL,win32con.VK_SHIFT,ord('T'))
elif action=='recent':
    obtain('TabItem',lambda n:'Keep open' in n).top_level_parent().set_focus()
    chord(win32con.VK_MENU,ord('F'))
    history=obtain('MenuItem',lambda n:n.startswith('История'))
    history.click_input()
    entry=obtain('MenuItem',lambda n:'параллельн' in n.lower() or 'разделённ' in n.lower() or 'разделенн' in n.lower())
    rect=entry.rectangle()
    entry.click_input(coords=(max(8,int(rect.width()*.22)),rect.height()//2))
elif action=='verify':
    left=obtain('Document',lambda n:n=='Pair left')
    right=obtain('Document',lambda n:n=='Pair right')
    a,b=left.rectangle(),right.rectangle()
    assert a.width()>150 and b.width()>150 and a.right<=b.left and abs(a.top-b.top)<5,(a,b)
    title=left.top_level_parent().window_text()
    assert title.startswith('Pair '+side),f'Expected {side} active. Window title: {title}'
    print(title,a,b)
`;
async function ui(action, side='') {
  try {
    const {stdout} = await run('python', ['-c', native, String(proc.pid), action, side],
        {windowsHide: true, timeout: 35000, env: {...process.env, PYTHONIOENCODING: 'utf-8'}});
    return stdout.trim();
  } catch (error) {
    throw new Error('Native ' + action + ': ' + (error.stderr?.trim() || error.code));
  }
}

try {
  const port = await waitFor(async () =>
    (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'browser');
  const endpoint = 'http://127.0.0.1:' + port;
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  console.log('Connected to isolated test browser', proc.pid);
  const pages = async () => (await (await fetch(endpoint + '/json/list')).json()).filter(t=>t.type==='page');
  await browser.send('Target.createTarget', {url: origin + '/left'});
  await ui('pair');
  for (const [action, side] of [['shortcut','right'],['recent','left'],['undo','right']]) {
    if (onlyAction && onlyAction !== action) continue;
    const activeURL = origin + '/' + side;
    const targets = await pages();
    await browser.send('Target.activateTarget', {targetId: targets.find(t => t.url === activeURL).id});
    console.log('Closing pair for', action, 'with', side, 'active');
    if (action === 'undo') {
      try {
        console.log(await ui('close-and-undo',side));
      } catch (error) {
        console.error('Native toast metrics', JSON.stringify(await browser.send('Browser.getHistograms',
            {query: 'Toast.'})));
        throw error;
      }
    } else {
      await ui('close',side);
      await waitFor(async () => (await pages()).length === 1, 'closed both pages');
      await ui(action);
    }
    try {
      await waitFor(async () => (await pages()).some(t => t.url === activeURL), 'restored active page URL');
    } catch (error) {
      console.error('Remaining page targets', (await pages()).map(t=>[t.title,t.url]));
      throw error;
    }
    assert.deepEqual((await pages()).map(t=>t.url).sort(), ['/keep','/left','/right'].map(path=>origin+path));
    console.log('PASS', action, await ui('verify',side));
  }
} catch (error) {
  console.error(error.message);
  throw error;
} finally {
  await closeNativeTestBrowser(proc, browser, []);
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  await rm(profile,{recursive:true,force:true,maxRetries:8,retryDelay:200});
}
