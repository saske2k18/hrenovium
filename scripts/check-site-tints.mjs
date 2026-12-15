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
    const tabs = [];
    const hosts = [
      'example.com',
      'ru.wikipedia.org',
      'github.com',
      'www.youtube.com',
      'ya.ru',
      'habr.com',
    ];
    const readState = async (page) =>
      console.log(
        await evaluate(
          page,
          '[location.hostname,document.readyState,!!document.querySelector("#main-frame-error"),document.querySelector("meta[name=theme-color]")?.content]',
        ),
      );
    for (const host of hosts) {
      console.log(Date.now(), host);
      const {targetId} = await b.send('Target.createTarget', {url: 'https://' + host + '/'});
      tabs.push(targetId);
      await delay(3500);
      const target = (await get('list')).find((t) => t.id === targetId);
      const link = await connect(target.webSocketDebuggerUrl);
      await readState(link);
    }
    for (const targetId of tabs.slice().reverse()) {
      console.log(Date.now(), 'activate', tabs.indexOf(targetId));
      await b.send('Target.activateTarget', {targetId});
      await delay(900);
    }
    await page.send('Page.bringToFront');
    for (const host of hosts) {
      console.log(Date.now(), 'same tab', host);
      await page.send('Page.navigate', {url: 'https://' + host + '/'});
      await delay(3200);
      await readState(page);
    }
  } finally {
    monitor.kill();
  }
} finally {
  await b.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) await new Promise((r) => proc.once('exit', r));
  await rm(dir, {recursive: true, maxRetries: 5, retryDelay: 300});
}
