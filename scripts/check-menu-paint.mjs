import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {spawn, execFileSync} from 'node:child_process';
import {rm, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
// Use a disposable profile only. LIGHT=1 selects the light browser palette.
const [, , exe, out, theme = 'graphite'] = process.argv;
if (!exe || !out || !/^[a-z-]+$/.test(theme))
  throw Error(
    'Usage: node ' + process.argv[1] + ' chrome.exe output-directory [theme] [browser flags]',
  );
const dir = await mkdtemp(join(tmpdir(), 'hr-menu-'));
await mkdir(out, {recursive: true});
await mkdir(join(dir, 'Default'));
await writeFile(
  join(dir, 'Local State'),
  JSON.stringify({hrenovium: {glass_mode: 1, glass_blur: 25}}),
);
await writeFile(
  join(dir, 'Default', 'Preferences'),
  JSON.stringify({
    browser: {theme: {color_scheme2: process.env.LIGHT ? 1 : 2}},
    personal_browser: {top_bar_pinned: true, colors: {theme}},
  }),
);
const proc = spawn(
  exe,
  [
    '--user-data-dir=' + dir,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--force-renderer-accessibility',
    '--start-maximized',
    '--lang=ru',
    ...process.argv.slice(5),
    'chrome://newtab/',
  ],
  {stdio: 'ignore'},
);
const port = await waitFor(
  async () => (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).split(/\s/)[0],
  'port',
);
const get = async (path) => (await fetch('http://127.0.0.1:' + port + '/json/' + path)).json();
const b = await connect((await get('version')).webSocketDebuggerUrl);
try {
  const t = await waitFor(
    async () =>
      (await get('list')).find((t) => t.type === 'page' && t.url.startsWith('chrome://new')),
    'new tab',
    30000,
  );
  const p = await connect(t.webSocketDebuggerUrl);
  await waitFor(() => evaluate(p, 'document.documentElement.dataset.personalTheme'), 'theme');
  const art = 'getComputedStyle(document.querySelector("#wallpaper-backdrop")).backgroundImage';
  const ready = await evaluate(p, art);
  console.log('ready', ready);
  await p.send('Emulation.setScriptExecutionDisabled', {value: true});
  await p.send('Page.reload', {ignoreCache: true});
  await delay(1100);
  const early = await evaluate(p, art);
  console.log('before script', early);
  await writeFile(
    join(out, 'early.png'),
    Buffer.from((await p.send('Page.captureScreenshot')).data, 'base64'),
  );
  await p.send('Emulation.setScriptExecutionDisabled', {value: false});
  await p.send('Page.reload', {ignoreCache: true});
  await delay(1500);
  await p.send('Page.bringToFront');
  // MENU_ONLY skips the transient metadata probe. BASELINE permits the old first frame.
  if (!process.env.MENU_ONLY) {
    const {createServer} = await import('node:http');
    const server = createServer((req, res) => {
      if (req.url === '/slow') return setTimeout(() => res.end(''), 1600);
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<body style="background:#087048">test<script>setTimeout(()=>{let m=document.createElement("meta");m.name="theme-color";m.content="#e07018";document.head.append(m);setTimeout(()=>m.remove(),55)},700)</script><img src="/slow"></body>',
      );
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      await p.send('Page.navigate', {url: 'http://127.0.0.1:' + server.address().port + '/'});
      execFileSync(
        'python',
        [
          '-c',
          `
import sys,time,win32gui,win32process,ctypes
w=win32gui.GetForegroundWindow()
assert win32process.GetWindowThreadProcessId(w)[1]==int(sys.argv[1])
dc=win32gui.GetDC(0)
start=time.monotonic()
last=None
l,t,r,b=win32gui.GetWindowRect(w)
x,y=l+round(.62*(r-l)),t+22
samples=[]
while time.monotonic()-start<2.5:
 assert win32gui.GetForegroundWindow()==w
 assert win32gui.GetAncestor(win32gui.WindowFromPoint((x,y)),2)==w
 c=ctypes.windll.gdi32.GetPixel(dc,x,y)
 if time.monotonic()-start>.45:samples.append(c)
 if c!=last: print(round(time.monotonic()-start,3),hex(c))
 last=c
 time.sleep(.003)
win32gui.ReleaseDC(0,dc)
if not __import__('os').environ.get('BASELINE'):
 assert samples and all(abs(((c>>shift)&255)-v)<18 for c in samples for shift,v in ((0,8),(8,112),(16,72))),"Unstable toolbar"
`,
          String(proc.pid),
        ],
        {stdio: 'inherit'},
      );
      await p.send('Page.navigate', {url: 'chrome://newtab/'});
      await delay(1000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  execFileSync(
    'python',
    [
      '-c',
      `
from pywinauto import Desktop
import sys,time,win32gui
pid=int(sys.argv[1])
d=Desktop(backend="uia")
w=next(x for x in d.windows(process=pid) if x.element_info.class_name=="Chrome_WidgetWin_1" and x.rectangle().width()>900)
import win32api,win32process
assert win32process.GetWindowThreadProcessId(w.handle)[1]==pid
last=win32api.GetLastInputInfo()
if win32gui.GetForegroundWindow()!=w.handle:
 # Do not compete for focus if the desktop is being used.
 assert ((win32api.GetTickCount()-last)&0xffffffff)>12000,'Active desktop, no menu invocation'
 # A direct UIA SetFocus can itself update the Windows last-input timestamp.
 # Sample again only after confirming the isolated foreground window.
 assert win32api.GetLastInputInfo()==last
 w.element_info.element.SetFocus()
 assert win32gui.GetForegroundWindow()==w.handle
 assert win32process.GetWindowThreadProcessId(w.handle)[1]==pid
 last=win32api.GetLastInputInfo()
time.sleep(.85)
buttons=[i for i in w.descendants(control_type='Button') if i.element_info.class_name=='BrowserAppMenuButton']
assert len(buttons)==1
button=buttons[0]
assert button.element_info.process_id==pid and button.is_enabled()
assert win32gui.GetForegroundWindow()==w.handle
print(button.rectangle(),w.rectangle())
assert win32gui.GetAncestor(win32gui.WindowFromPoint((button.rectangle().mid_point().x,button.rectangle().mid_point().y)),2)==w.handle
# Invoke the owned UIA element directly. No global pointer input or key fallback.
from pywinauto.uia_defines import NoPatternInterfaceError
try:
 action=button.iface_expand_collapse.Expand
except NoPatternInterfaceError:
 action=button.iface_invoke.Invoke
assert win32gui.GetForegroundWindow()==w.handle and win32api.GetLastInputInfo()==last
action()
time.sleep(.7)
captured=False
for m in d.windows(process=pid):
 items=m.descendants(control_type='MenuItem')
 if len(items)>6:
  print(m.rectangle(),len(items),[i.rectangle().height() for i in items])
  if  win32gui.GetForegroundWindow() in (w.handle,m.handle):
   from PIL import ImageGrab
   rects=[i.rectangle() for i in items if i.rectangle().width()>0]
   box=(min(r.left for r in rects),min(r.top for r in rects),max(r.right for r in rects),max(r.bottom for r in rects))
   print(box)
   import win32process
   visible=[]
   def see(h,_):
    if win32gui.IsWindowVisible(h) and win32process.GetWindowThreadProcessId(h)[1]==pid:
     x,y,r,b=win32gui.GetWindowRect(h)
     if 200<r-x<800 and b-y>350:visible.append((x,y,r,b))
   win32gui.EnumWindows(see,None)
   print(visible)
   assert len(visible)==1
   assert box[2]-box[0]<800 and box[3]-box[1]<1400
   assert win32process.GetWindowThreadProcessId(win32gui.WindowFromPoint((box[0]+45,box[1]+45)))[1]==pid
   assert win32gui.GetForegroundWindow() in (w.handle,m.handle)
   # Check all window bounds, not only the top-left entry of this menu.
   for x in range(box[0]+3,box[2]-2,24):
    for y in range(box[1]+3,box[3]-2,24):
     assert win32process.GetWindowThreadProcessId(win32gui.WindowFromPoint((x,y)))[1]==pid
   assert win32gui.GetForegroundWindow() in (w.handle,m.handle)
   ImageGrab.grab(box,all_screens=True).save(sys.argv[2])
   captured=True
assert captured
`,
      String(proc.pid),
      join(out, 'menu.png'),
    ],
    {stdio: 'inherit', timeout: 17000},
  );
  if (!process.env.BASELINE && ready !== early) throw Error('First paint mismatch');
} finally {
  await b.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) await new Promise((r) => proc.once('exit', r));
  await rm(dir, {recursive: true, maxRetries: 5, retryDelay: 300});
}
