import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {spawn} from 'node:child_process';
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
  const page = await connect(
    (await get('list')).find((t) => t.type === 'page').webSocketDebuggerUrl,
  );
  await page.send('Page.bringToFront');
  await delay(900);
  // A focus gap is not a color measurement. Never record the desktop.
  const monitor = spawn(
    'python',
    [
      '-u',
      '-c',
      `
import sys,time,win32gui,win32process,ctypes
pid=int(sys.argv[1])
dc=win32gui.GetDC(0)
start=time.monotonic()
last=None
while time.monotonic()-start<95:
 w=win32gui.GetForegroundWindow()
 if win32process.GetWindowThreadProcessId(w)[1]!=pid or not ctypes.windll.user32.IsZoomed(w):
  if last!=None:print('focus lost')
  last=None
  time.sleep(.1)
  continue
 l,t,r,b=win32gui.GetWindowRect(w)
 x,y=l+round(.62*(r-l)),t+22
 if win32gui.GetAncestor(win32gui.WindowFromPoint((x,y)),2)!=w:
  time.sleep(.05)
  continue
 c=ctypes.windll.gdi32.GetPixel(dc,x,y)
 if c!=last:print(round(time.time()*1000),hex(c))
 last=c
 time.sleep(.003)
win32gui.ReleaseDC(0,dc)
`,
      String(proc.pid),
    ],
    {stdio: 'inherit'},
  );
  try {
    const {targetId} = await b.send('Target.createTarget', {url: 'about:blank'});
    const target = (await get('list')).find((t) => t.id === targetId);
    const link = await connect(target.webSocketDebuggerUrl);
    await link.send('Network.enable');
    await link.send('Network.setCacheDisabled', {cacheDisabled: true});
    await link.send('Page.enable');
    link.on('Page.loadEventFired', () => console.log(Date.now(), 'load'));
    await link.send('Page.navigate', {url: 'https://www.youtube.com/'});
    let last;
    for (let i = 0; i < 100; i++) {
      const state = await evaluate(
        link,
        `JSON.stringify([document.readyState,document.querySelector("meta[name=theme-color]")?.content,getComputedStyle(document.documentElement).backgroundColor, document.body && getComputedStyle(document.body).backgroundColor, document.elementFromPoint(10,10)?.localName])`,
      ).catch(() => null);
      if (state !== last) console.log(Date.now(), state);
      last = state;
      await delay(55);
    }
  } finally {
    monitor.kill();
  }
} finally {
  await b.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) await new Promise((r) => proc.once('exit', r));
  await rm(dir, {recursive: true, maxRetries: 5, retryDelay: 300});
}
