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
    '--headless=new',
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
  // Fail even if the wrong wallpaper was requested and immediately replaced.
  const resources = new Set();
  p.on('Network.requestWillBeSent', ({request}) => {
    const name = request.url.split('/').pop();
    if (name.startsWith('wallpaper-')) resources.add(name);
  });
  await p.send('Network.enable');
  await p.send('Network.setCacheDisabled', {cacheDisabled: true});
  for (let i = 0; i < 10; i++) {
    await p.send('Page.navigate', {url: 'about:blank'});
    await waitFor(() => evaluate(p, 'location.href==="about:blank"'), 'blank');
    await p.send('Page.navigate', {url: 'chrome://newtab/'});
    await waitFor(
      () =>
        evaluate(
          p,
          'document.readyState==="complete" && !!document.querySelector("#wallpaper-backdrop")',
        ),
      'new tab',
    );
    const actual = await evaluate(
      p,
      'getComputedStyle(document.querySelector("#wallpaper-backdrop")).backgroundImage',
    );
    if (!actual.includes('wallpaper-' + theme + '.webp')) throw Error(actual);
    await delay(110);
  }
  console.log(theme, Array.from(resources));
  if (resources.size !== 1 || !resources.has('wallpaper-' + theme + '.webp'))
    throw Error('Unexpected artwork');
  console.log('PASS 10 cold new tabs');
} finally {
  await b.send('Browser.close').catch(() => {});
  if (proc.exitCode === null) await new Promise((r) => proc.once('exit', r));
  await rm(dir, {recursive: true, maxRetries: 5, retryDelay: 300});
}
