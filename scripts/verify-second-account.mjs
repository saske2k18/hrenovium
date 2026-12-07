import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, waitFor} from './chromium-test-cdp.mjs';
import {promisify} from 'node:util';

const executable = process.argv[2];
assert(executable, 'Usage: node verify-second-account.mjs EXTRACTED_CHROME_EXE');
const profileDir = await mkdtemp(join(tmpdir(), 'hrenovium-second-account-'));
const run = promisify(execFile);
const visits = [];
const reports = new Map();
const bounds = new Map();

const server = createServer(async (req, res) => {
  const request = new URL(req.url, 'http://localhost');
  res.setHeader('Cache-Control', 'no-store');
  const account = request.searchParams.get('account');
  if (request.pathname === '/login' && ['A', 'B'].includes(account)) {
    res.setHeader('Set-Cookie', 'user=' + account + '; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax');
    res.end();
    return;
  }
  if (request.pathname === '/report' || request.pathname === '/bounds') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const value = JSON.parse(Buffer.concat(chunks).toString());
    if (request.pathname === '/report') {
      reports.set(account, {...value, cookie: req.headers.cookie || ''});
    } else {
      bounds.set(account, value);
    }
    res.end();
    return;
  }
  if (!['/primary', '/'].includes(request.pathname)) {
    res.writeHead(404).end();
    return;
  }
  const role = request.pathname === '/primary' ? 'A' : 'B';
  visits.push({role, cookie: req.headers.cookie || '', path: req.url});
  // Report state before logging in, then send a separate request to prove the
  // server receives the account's own HttpOnly cookie.
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Account ${role}</title><main>Account ${role}</main><script>
    (async () => {
      const account = ${JSON.stringify(role)};
      const endpoint = name => '/' + name + '?account=' + account;
      const before = localStorage.getItem('user');
      if (before === null) {
        await fetch(endpoint('login'), {method: 'POST'});
        localStorage.setItem('user', account);
      }
      const post = (name, value) => fetch(endpoint(name), {method: 'POST', body: JSON.stringify(value)});
      await post('report', {before, after: localStorage.getItem('user')});
      const reportBounds = () => post('bounds', [screenX, screenY, outerWidth, outerHeight]);
      await reportBounds();
      addEventListener('resize', reportBounds);
      setInterval(reportBounds, 400);
    })();
  </script>`);
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const firstUrl = origin + '/primary?private=first-account-only#session';
const menuName = 'Открыть второй аккаунт рядом';

// Scope native input and all lookups to the disposable test browser.
const nativeMenuCommand = `import sys,time
from pywinauto import Desktop
pid, label = int(sys.argv[1]), sys.argv[2]
desktop = Desktop(backend="uia")
main = desktop.window(process=pid, title_re="Account A.*").wrapper_object()
main.set_focus()
menu = next(el for el in main.descendants(control_type="Button")
            if el.element_info.class_name == "BrowserAppMenuButton")
names = []
for attempt in range(3):
    main.set_focus()
    if attempt == 0:
        menu.click_input()
    else:
        main.type_keys("{ESC}", set_foreground=True)
        main.type_keys("%f", set_foreground=True)
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        items = [el for w in desktop.windows(process=pid)
                 for el in w.descendants(control_type="MenuItem")]
        names = [el.window_text() for el in items]
        found = [el for el in items if el.window_text() == label and el.is_enabled()]
        if found:
            found[0].invoke()
            sys.exit(0)
        time.sleep(.12)
raise RuntimeError("Account menu item unavailable: " + repr(names))

`;

async function runPass(pass) {
  visits.length = 0;
  reports.clear();
  bounds.clear();
  await rm(join(profileDir, 'DevToolsActivePort'), {force: true});
  const proc = spawn(resolve(executable), [
    '--user-data-dir=' + profileDir, '--profile-directory=Default', '--lang=ru',
    '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--force-renderer-accessibility', '--disable-background-networking',
    '--window-size=1024,720', firstUrl,
  ], {stdio: 'ignore'});
  const exited = once(proc, 'exit');
  let browser;
  try {
    const endpoint = await waitFor(async () => {
      const active = await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8');
      const [port, path] = active.trim().split(/\r?\n/);
      return path && {http: 'http://127.0.0.1:' + port, ws: 'ws://127.0.0.1:' + port + path};
    }, 'DevTools port');
    browser = await connect(endpoint.ws);
    const target = await waitFor(async () =>
      (await (await fetch(endpoint.http + '/json/list')).json()).find(t => t.url === firstUrl),
    'primary site target');
    async function openPair() {
      await browser.send('Target.activateTarget', {targetId: target.id});
      const page = await connect(target.webSocketDebuggerUrl);
      try {
        await page.send('Page.bringToFront');
      } finally {
        page.close();
      }
      await run('python', ['-X', 'utf8', '-c', nativeMenuCommand, String(proc.pid), menuName],
        {windowsHide: true, timeout: 24000});
    }
    await waitFor(() => reports.has('A'), 'primary account');
    await openPair();
    await waitFor(() => reports.has('B'), 'secondary account');
    for (const role of ['A', 'B']) {
      const visit = visits.find(v => v.role === role);
      assert.equal(visit.cookie, pass === 1 ? '' : 'user=' + role);
      assert.deepEqual(reports.get(role), {
        before: pass === 1 ? null : role,
        after: role,
        cookie: 'user=' + role,
      });
    }
    assert.equal(visits.find(v => v.role === 'B').path, '/');
    await waitFor(() => {
      if (!bounds.has('A') || !bounds.has('B')) return false;
      const [x, y, w, h] = bounds.get('A');
      const [x2, y2, w2, h2] = bounds.get('B');
      // Windows resize borders and fractional DPI can add a few pixels.
      return x < x2 && Math.abs(x + w - x2) <= 16 && Math.abs(w - w2) <= 16 &&
             Math.abs(y - y2) <= 8 && Math.abs(h - h2) <= 8;
    }, 'two adjacent native windows');
    if (pass === 1) {
      const count = visits.filter(v => v.role === 'B').length;
      await openPair();
      await delay(1200);
      assert.equal(visits.filter(v => v.role === 'B').length, count, 'existing second tab reused');
    }
    console.log(JSON.stringify({pass, visits, state: Object.fromEntries(reports),
      windows: Object.fromEntries(bounds)}));
  } finally {
    if (browser) {
      await browser.send('Browser.close').catch(() => {});
      browser.close();
    }
    await Promise.race([exited, delay(4000)]);
    if (proc.exitCode === null && proc.signalCode === null) proc.kill();
    await exited;
  }
}

try {
  await mkdir(join(profileDir, 'Default'));
  await writeFile(join(profileDir, 'Local State'), JSON.stringify({intl: {app_locale: 'ru'}}));
  await writeFile(join(profileDir, 'Default', 'Preferences'), JSON.stringify({
    personal_browser: {top_bar_pinned: true},
  }));
  await runPass(1);
  await runPass(2);
  const localState = JSON.parse(await readFile(join(profileDir, 'Local State'), 'utf8'));
  const paired = Object.entries(localState.profile.info_cache)
    .filter(([dir]) => dir.startsWith('Hrenovium Account '));
  assert.equal(paired.length, 1, 'one persistent paired profile');
  assert.match(paired[0][1].name, /^Второй аккаунт — /);
  console.log('PASS Two accounts, separate persistent HTTP cookies and localStorage, adjacent windows, same-site reuse');
} finally {
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  await rm(profileDir, {recursive: true, force: true, maxRetries: 8, retryDelay: 200});
}
