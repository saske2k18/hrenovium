import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const chrome = process.argv[2];
const windowed = process.argv.includes('--windowed');
assert(chrome, 'Usage: node verify-remaining-features.mjs PATH_TO_CHROME_EXE [--windowed]');

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(fn, label, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await delay(stepMs);
  }
  throw new Error(`Timed out: ${label}${lastError ? ` (${lastError.message})` : ''}`);
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const events = [];
    ws.addEventListener('open', () => {
      resolve({
        events,
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            if (ws.readyState !== WebSocket.OPEN) {
              rej(new Error(method + ': CDP connection closed'));
              return;
            }
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(method + ': CDP response timed out'));
            }, 20000);
            pending.set(id, {res, rej, method, timer});
            ws.send(JSON.stringify({id, method, params}));
          });
        },
        close() {
          ws.close();
        },
      });
    });
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.rej(new Error(`${entry.method}: ${msg.error.message}`));
        } else {
          entry.res(msg.result);
        }
      } else {
        events.push(msg);
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.rej(new Error(entry.method + ': CDP connection closed'));
      }
      pending.clear();
    });
    ws.addEventListener('error', reject);
  });
}

async function evaluate(conn, expression) {
  const result = await conn.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    throw new Error(
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        'Evaluate failed');
  }
  return result.result.value;
}

async function createHelperExtension(dir) {
  const extDir = path.join(dir, 'test-helper-ext');
  await mkdir(extDir, {recursive: true});
  await writeFile(path.join(extDir, 'manifest.json'), JSON.stringify({
    manifest_version: 3,
    name: 'hrenovium-test-helper',
    version: '1.0',
    permissions: ['tabs', 'bookmarks', 'tabGroups', 'history'],
    host_permissions: ['http://*/*', 'https://*/*'],
    background: {service_worker: 'bg.js'},
  }));
  await writeFile(path.join(extDir, 'bg.js'), 'self.__helperReady = true;');
  return extDir;
}

async function launchChrome(profileDir, helperDir, extraArgs = []) {
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  const proc = spawn(chrome, [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--load-extension=${helperDir}`,
    '--window-size=1280,760',
    '--window-position=80,60',
    ...(windowed ? [] : ['--headless=new']),
    ...extraArgs,
    'chrome://newtab/',
  ], {stdio: 'ignore', windowsHide: !windowed});
  const session = {proc, cdpEndpoint: null, page: null, helper: null, profileDir};
  sessions.push(session);

  const cdpEndpoint = await waitFor(async () => {
    const fs = await import('node:fs/promises');
    const raw = await fs.readFile(portFile, 'utf8');
    const [portStr] = raw.trim().split(/\r?\n/);
    const port = Number(portStr);
    if (!port) return null;
    const base = `http://127.0.0.1:${port}`;
    const list = await (await fetch(`${base}/json/list`)).json();
    return Array.isArray(list) ? base : null;
  }, 'Chrome DevTools endpoint', 25000);
  session.cdpEndpoint = cdpEndpoint;

  const ntpTarget = await waitFor(async () => {
    const list = await (await fetch(`${cdpEndpoint}/json/list`)).json();
    return list.find(target => target.type === 'page' &&
        /^chrome:\/\/(?:newtab|new-tab-page-third-party)\//.test(target.url) &&
        target.webSocketDebuggerUrl);
  }, 'initial NTP target');
  const page = await connectCdp(ntpTarget.webSocketDebuggerUrl);
  session.page = page;
  await page.send('Runtime.enable');
  await page.send('Page.enable');

  const bgTarget = await waitFor(async () => {
    const items = await (await fetch(`${cdpEndpoint}/json/list`)).json();
    return items.find(t => t.type === 'service_worker' && t.url?.endsWith('/bg.js'));
  }, 'test helper service worker', 15000);
  const helper = await connectCdp(bgTarget.webSocketDebuggerUrl);
  session.helper = helper;
  await helper.send('Runtime.enable');
  await waitFor(() => evaluate(helper, 'self.__helperReady === true && typeof globalThis.chrome?.tabs?.create === "function"'), 'isolated helper activation');

  return session;
}

async function openSiteEditor(page) {
  await evaluate(page, `(() => {
    document.querySelector('nav [data-collection="bookmarks"]').click();
    const manage = document.querySelector('#manage-shortcuts');
    if (!manage?.getClientRects().length || manage.getAttribute('aria-pressed') !== 'false') {
      throw new Error('Missing shortcut editor entry');
    }
    manage.click();
  })()`);
  await waitFor(() => evaluate(page, `!!document.querySelector(
      'nav [data-collection="bookmarks"][aria-pressed="true"]') &&
      document.querySelector('#manage-shortcuts').getAttribute('aria-pressed') === 'true' &&
      document.querySelector('#grid').offsetWidth > 0 &&
      document.querySelectorAll('#grid > li').length ===
          (document.querySelector('#grid').classList.contains('compact-grid') ? 18 : 12) &&
      !document.querySelector('#home-three-cols').getClientRects().length`),
  'visible bookmark editor at the selected density');
}

async function shutdownChrome(session) {
  try { session?.page?.close(); } catch {}
  try { session?.helper?.close(); } catch {}
  if (session?.proc && session.proc.exitCode === null && session.proc.signalCode === null) {
    session.proc.kill();
    await waitFor(() => session.proc.exitCode !== null || session.proc.signalCode !== null,
                  'Chrome process exit', 10000).catch(() => {});
  }
}

async function openTabConn(session, url) {
  const listTargets = async () => (await fetch(`${session.cdpEndpoint}/json/list`)).json();
  const previous = new Set((await listTargets()).map(item => item.id));
  const destination = new URL(url);
  const tab = await evaluate(session.helper, `(async () => {
    const t = await chrome.tabs.create({url: ${JSON.stringify(url)}, active: true});
    return t.id;
  })()`);
  const target = await waitFor(async () => {
    return (await listTargets()).find(target => {
      if (target.type !== 'page' || previous.has(target.id) || !target.webSocketDebuggerUrl) {
        return false;
      }
      const current = new URL(target.url);
      return current.protocol === destination.protocol && current.host === destination.host &&
          (current.pathname || '/') === (destination.pathname || '/');
    });
  }, `tab target for ${url}`);
  const conn = await connectCdp(target.webSocketDebuggerUrl);
  await conn.send('Runtime.enable');
  await conn.send('Page.enable');
  return {tabId: tab, conn};
}

function startUiaHelper() {
  const psScript = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinInput {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  public const uint LEFTDOWN = 0x0002;
  public const uint LEFTUP = 0x0004;
  public const uint MIDDLEDOWN = 0x0020;
  public const uint MIDDLEUP = 0x0040;
  public const uint WHEEL = 0x0800;
  public const uint KEYUP = 0x0002;
}
"@
function Vk([string]$k) {
  switch ($k.ToUpper()) {
    'CTRL' { return 0x11 } 'ALT' { return 0x12 } 'SHIFT' { return 0x10 }
    'ESC' { return 0x1B } 'ENTER' { return 0x0D }
    'LEFT' { return 0x25 } 'RIGHT' { return 0x27 }
    default { return [byte][char]$k.ToUpper()[0] }
  }
}
function FindBrowserWin([int]$pidVal) {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $pidVal)
  $wins = [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)
  foreach ($w in $wins) {
    if ($w.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window -and $w.Current.Name.Length -gt 0) {
      return $w
    }
  }
  return $null
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $cmd = $line | ConvertFrom-Json
  $out = @{ ok = $false }
  try {
    if ($cmd.cmd -eq 'winRect') {
      $w = FindBrowserWin $cmd.pid
      if ($w) {
        $hwnd = [IntPtr]$w.Current.NativeWindowHandle
        $r = New-Object WinInput+RECT
        [void][WinInput]::GetWindowRect($hwnd, [ref]$r)
        $out = @{ ok = $true; left = $r.Left; top = $r.Top; right = $r.Right; bottom = $r.Bottom; zoomed = [WinInput]::IsZoomed($hwnd) }
      }
    } elseif ($cmd.cmd -eq 'focusWin') {
      $w = FindBrowserWin $cmd.pid
      if ($w) { [void][WinInput]::SetForegroundWindow([IntPtr]$w.Current.NativeWindowHandle); $out = @{ ok = $true } }
    } elseif ($cmd.cmd -eq 'moveMouse') {
      [void][WinInput]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
      $out = @{ ok = $true }
    } elseif ($cmd.cmd -eq 'click') {
      [void][WinInput]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
      Start-Sleep -Milliseconds 30
      [WinInput]::mouse_event([WinInput]::LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
      [WinInput]::mouse_event([WinInput]::LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
      $out = @{ ok = $true }
    } elseif ($cmd.cmd -eq 'doubleMiddleClick') {
      [void][WinInput]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
      Start-Sleep -Milliseconds 30
      [WinInput]::mouse_event([WinInput]::MIDDLEDOWN, 0, 0, 0, [UIntPtr]::Zero)
      [WinInput]::mouse_event([WinInput]::MIDDLEUP, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 60
      [WinInput]::mouse_event([WinInput]::MIDDLEDOWN, 0, 0, 0, [UIntPtr]::Zero)
      [WinInput]::mouse_event([WinInput]::MIDDLEUP, 0, 0, 0, [UIntPtr]::Zero)
      $out = @{ ok = $true }
    } elseif ($cmd.cmd -eq 'wheel') {
      [void][WinInput]::SetCursorPos([int]$cmd.x, [int]$cmd.y)
      [WinInput]::mouse_event([WinInput]::WHEEL, 0, 0, [uint32]$cmd.delta, [UIntPtr]::Zero)
      $out = @{ ok = $true }
    } elseif ($cmd.cmd -eq 'keys') {
      $vks = @(); foreach ($k in $cmd.keys) { $vks += (Vk $k) }
      foreach ($vk in $vks) { [WinInput]::keybd_event($vk, 0, 0, [UIntPtr]::Zero) }
      Start-Sleep -Milliseconds 35
      for ($i = $vks.Count - 1; $i -ge 0; $i--) { [WinInput]::keybd_event($vks[$i], 0, [WinInput]::KEYUP, [UIntPtr]::Zero) }
      $out = @{ ok = $true }
    } elseif ($cmd.cmd -eq 'findAll') {
      $w = FindBrowserWin $cmd.pid
      $items = @()
      if ($w) {
        $all = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $all) {
          $c = $el.Current
          if ($cmd.onlyVisible -and $c.IsOffscreen) { continue }
          if ($cmd.name -and $c.Name -ne $cmd.name) { continue }
          if ($cmd.nameContains -and ($null -eq $c.Name -or -not $c.Name.Contains($cmd.nameContains))) { continue }
          if ($cmd.controlType -and $c.ControlType.ProgrammaticName -ne $cmd.controlType) { continue }
          $rc = $c.BoundingRectangle
          $items += @{ name = $c.Name; controlType = $c.ControlType.ProgrammaticName; offscreen = $c.IsOffscreen; rect = @{ left = $rc.Left; top = $rc.Top; right = $rc.Right; bottom = $rc.Bottom } }
        }
      }
      $out = @{ ok = $true; items = $items }
    }
  } catch { $out = @{ ok = $false; error = $_.Exception.Message } }
  [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 6))
}
`;
  const ps = spawn('powershell.exe', ['-NoProfile', '-Command', psScript], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buffer = '';
  const waiters = [];
  ps.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line && waiters.length) waiters.shift()(JSON.parse(line));
    }
  });
  return {
    send(obj) {
      return new Promise(res => {
        waiters.push(res);
        ps.stdin.write(JSON.stringify(obj) + '\n');
      });
    },
    close() { try { ps.kill(); } catch {} },
  };
}

// Create SQLite Firefox fixture using Python's built-in sqlite3 module
function createFirefoxPlacesSqlite(dbPath) {
  return new Promise((resolve, reject) => {
    const py = `
import sqlite3, pathlib
p = pathlib.Path(r'${dbPath.replace(/\\/g, '\\\\')}')
p.parent.mkdir(parents=True, exist_ok=True)
con = sqlite3.connect(str(p))
con.execute('CREATE TABLE moz_places (id INTEGER PRIMARY KEY, url TEXT, title TEXT)')
con.execute('CREATE TABLE moz_bookmarks (id INTEGER PRIMARY KEY, type INTEGER, fk INTEGER, parent INTEGER, position INTEGER, title TEXT, guid TEXT)')
con.execute("INSERT INTO moz_bookmarks VALUES (1, 2, NULL, 0, 0, '', 'root________')")
con.execute("INSERT INTO moz_bookmarks VALUES (2, 2, NULL, 1, 0, 'Toolbar', 'toolbar_____')")
con.execute("INSERT INTO moz_bookmarks VALUES (3, 2, NULL, 2, 0, 'WorkFF', 'folder______')")
con.execute("INSERT INTO moz_places VALUES (10, 'https://example.org/ff-news', 'FF News')")
con.execute("INSERT INTO moz_places VALUES (11, 'https://example.org/ff-docs', 'FF Docs')")
con.execute("INSERT INTO moz_bookmarks VALUES (4, 1, 10, 2, 1, 'FF News', 'bm1_________')")
con.execute("INSERT INTO moz_bookmarks VALUES (5, 1, 11, 3, 0, 'FF Docs', 'bm2_________')")
con.commit()
con.close()
`;
    const child = spawn((process.env.HRENOVIUM_VENV_PYTHON || 'python'), ['-c', py], {stdio: 'inherit'});
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`python sqlite exit ${code}`)));
  });
}

let lazyHits = 0;
let siteHits = 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/lazy-tab') {
    lazyHits++;
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end('<!doctype html><title>Lazy Tab</title><h1>Lazy Content</h1>');
    return;
  }
  if (url.pathname === '/site-test') {
    siteHits++;
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
    res.end(`<!doctype html><html lang="ru"><title>Тест приватности и видео</title><body>
      <div id="onetrust-banner-sdk"><button id="onetrust-reject-all-handler" onclick="++window.__clicks">Отклонить все</button></div>
      <article><h2>Тестовая статья</h2><p>${'Текст для режима чтения hrenovium. '.repeat(25)}</p></article>
      <input id="text-input" type="text">
      <video id="vid" width="320" height="180" muted loop autoplay playsinline
        src="data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAs1tZGF0"></video>
      <script>
        window.__clicks = 0;
      </script></body></html>`);
    return;
  }
  res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
  res.end(`<!doctype html><title>Page ${url.pathname}</title><h1>${url.pathname}</h1>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const workDir = await mkdtemp(path.join(os.tmpdir(), 'hrenovium-rem-'));
const helperDir = await createHelperExtension(workDir);
const profileA = path.join(workDir, 'profile-a');
const profileB = path.join(workDir, 'profile-b');
const profileUpd = path.join(workDir, 'profile-upd');
const backupFile = path.join(workDir, 'test-profile.hrenbak');

// Build multi-browser fake import tree
const importRoot = path.join(workDir, 'import-browsers');
const writeJson = async (p, obj) => {
  await mkdir(path.dirname(p), {recursive: true});
  await writeFile(p, JSON.stringify(obj), 'utf8');
};
await writeJson(path.join(importRoot, 'Yandex/YandexBrowser/User Data/Default/Preferences'), {
  profile: {name: 'Основной Яндекс'},
  browser: {show_home_button: true},
});
await writeJson(path.join(importRoot, 'Yandex/YandexBrowser/User Data/Default/Bookmarks'), {
  version: 1,
  roots: {
    bookmark_bar: {
      type: 'folder',
      name: 'Bookmark Bar',
      children: [
        {type: 'url', name: 'Yandex Docs', url: 'https://example.org/ya-docs'},
        {type: 'folder', name: 'Dev', children: [{type: 'url', name: 'Yandex API', url: 'https://example.org/ya-api'}]},
      ],
    },
    other: {type: 'folder', name: 'Other', children: []},
    synced: {type: 'folder', name: 'Phone Yandex', children: [
      {type: 'url', name: 'Yandex Mobile', url: 'https://example.org/ya-mobile'},
    ]},
  },
});
await writeJson(path.join(importRoot, 'Chrome/User Data/Default/Preferences'), {profile: {name: 'Work Chrome'}});
await writeJson(path.join(importRoot, 'Chrome/User Data/Default/Bookmarks'), {
  version: 1,
  roots: {bookmark_bar: {type: 'folder', name: 'Bookmarks', children: [{type: 'url', name: 'Chrome Link', url: 'https://example.org/ch'}]}},
});
await writeJson(path.join(importRoot, 'Chrome/User Data/Default/AccountBookmarks'), {
  version: 1,
  roots: {other: {type: 'folder', name: 'Chrome Account Folder', children: [
    {type: 'url', name: 'Chrome Account Link', url: 'https://example.org/ch-account'},
  ]}},
});
await writeJson(path.join(importRoot, 'Edge/User Data/Work/AccountBookmarks'), {
  version: 1,
  roots: {bookmark_bar: {type: 'folder', name: 'Edge Favorites', children: [
    {type: 'url', name: 'Edge Link', url: 'https://example.org/ed'},
  ]}},
});
await createFirefoxPlacesSqlite(path.join(importRoot, 'Firefox/Profiles/test.default-release/places.sqlite'));

// Build pre-seeded import_root pref for profileA
await mkdir(path.join(profileA, 'Default'), {recursive: true});
await writeJson(path.join(profileA, 'Default/Preferences'), {
  personal_browser: {import: {test_root: importRoot}},
});

let uia = null;
const sessions = [];

try {
  // === PASS 1: Colors, Carousel, Import Wizard, Adblock, Strict Cookies, Backup Creation ===
  const sA = await launchChrome(profileA, helperDir);

  // Open site-test for consent banner + strict cookies + S/D speed
  const site = await openTabConn(sA, `${baseUrl}/site-test`);
  const consentStart = Date.now();
  await waitFor(() => evaluate(site.conn,
    'document.readyState === "complete" && window.__clicks > 0'),
    'recognized banner rejected after document load', 5000, 60);
  console.log('Consent rejection observed within ms', Date.now() - consentStart);
  await delay(200);
  assert.equal(await evaluate(site.conn, 'window.__clicks'), 1,
    'Consent reject button must auto-click exactly once on recognized CMP banner');

  // Test S/D video speed step 0.05x, R reset 1.00x, and input ignoring
  const rates = await (async () => {
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyDown', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyUp', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await delay(100);
    const up = await evaluate(site.conn, 'document.querySelector("#vid").playbackRate');
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyDown', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyUp', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await delay(100);
    const up2 = await evaluate(site.conn, 'document.querySelector("#vid").playbackRate');
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyDown', code: 'KeyR', key: 'r', windowsVirtualKeyCode: 82});
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyUp', code: 'KeyR', key: 'r', windowsVirtualKeyCode: 82});
    await delay(100);
    const resetRate = await evaluate(site.conn, 'document.querySelector("#vid").playbackRate');
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyDown', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyUp', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await delay(100);
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyDown', code: 'KeyS', key: 's', windowsVirtualKeyCode: 83});
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyUp', code: 'KeyS', key: 's', windowsVirtualKeyCode: 83});
    await delay(100);
    const down = await evaluate(site.conn, 'document.querySelector("#vid").playbackRate');
    await evaluate(site.conn, 'document.querySelector("#text-input").focus()');
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyDown', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await site.conn.send('Input.dispatchKeyEvent', {type: 'keyUp', code: 'KeyD', key: 'd', windowsVirtualKeyCode: 68});
    await delay(50);
    const afterInput = await evaluate(site.conn, 'document.querySelector("#vid").playbackRate');
    return {up, up2, resetRate, down, afterInput};
  })();
  assert(Math.abs(rates.up - 1.05) < 0.001, `Expected 1.05x on D, got ${rates.up}`);
  assert(Math.abs(rates.up2 - 1.10) < 0.001, `Expected 1.10x on 2nd D, got ${rates.up2}`);
  assert(Math.abs(rates.resetRate - 1.00) < 0.001, `Expected 1.00x on R, got ${rates.resetRate}`);
  assert(Math.abs(rates.down - 1.00) < 0.001, `Expected 1.00x on S, got ${rates.down}`);
  assert(Math.abs(rates.afterInput - 1.00) < 0.001, 'S/D inside text input must be ignored');
  console.log('PASS: consent auto-reject and video S/D/R 0.05x speed verified');

  // Check built-in hrenovium_sites adblocker, custom filter lists, tracking-param DNR rule & popup
  const extOpts = await openTabConn(sA, 'chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/options.html');
  await waitFor(() => evaluate(extOpts.conn, '!!document.querySelector("#adExceptSites") && !!document.querySelector("#customFilterRules")'), 'options.html loaded');
  const ruleIdsBefore = await evaluate(extOpts.conn, '(async () => (await chrome.declarativeNetRequest.getDynamicRules()).map(r => r.id))()');
  assert(ruleIdsBefore.includes(1), 'Adblocker dynamic block rule 1 must be active by default');
  assert(ruleIdsBefore.includes(3), 'Tracking parameter strip rule 3 must be active by default');
  await evaluate(extOpts.conn, `(() => {
    document.querySelector('#adExceptSites').value = 'example.com';
    document.querySelector('#customFilterRules').value = '||custom-ad.example^\\n0.0.0.0 custom-hosts.example';
    document.querySelector('button[type="submit"]').click();
  })()`);
  await delay(400);
  const rulesAfter = await evaluate(extOpts.conn, '(async () => await chrome.declarativeNetRequest.getDynamicRules())()');
  assert(rulesAfter.some(r => r.id === 2 && r.condition?.initiatorDomains?.includes('example.com')), 'Per-site adblock allow rule 2 must activate for example.com');
  assert(rulesAfter.some(r => r.id === 100 && r.condition?.requestDomains?.includes('custom-ad.example') && r.condition?.requestDomains?.includes('custom-hosts.example')), 'Custom filter list rule 100 must parse EasyList and hosts syntax');

  // Verify DNR rule 3 strips utm_source and fbclid on navigation
  const cleanNav = await openTabConn(sA, `${baseUrl}/track?utm_source=test&fbclid=abc&keep=1`);
  await delay(300);
  const navSearch = await evaluate(cleanNav.conn, 'location.search');
  assert.equal(navSearch, '?keep=1', `Tracking query parameters must be stripped on navigation, got ${navSearch}`);

  // Check popup.html toggles (ads, dark mode) and live soft dark + reader mode on site-test
  const extPopup = await openTabConn(sA, `chrome-extension://ndhjhjmpgogamhnpmmbofookpjppfdln/popup.html?host=127.0.0.1&origin=${encodeURIComponent(baseUrl)}`);
  await waitFor(() => evaluate(extPopup.conn, 'document.querySelector("#site-host")?.textContent === "127.0.0.1"'), 'popup.html host resolved');
  await evaluate(extPopup.conn, 'document.querySelector("#site-ads").click(); document.querySelector("#site-dark").click();');
  await delay(300);
  const storedPopup = await evaluate(extPopup.conn, '(async () => await chrome.storage.local.get(["adExceptSites", "darkModeSites"]))()');
  assert(storedPopup.adExceptSites.includes('127.0.0.1'), 'Popup toggle must add host to adExceptSites');
  assert(storedPopup.darkModeSites.includes('127.0.0.1'), 'Popup dark toggle must add host to darkModeSites');
  const darkInjected = await waitFor(() => evaluate(site.conn, '!!document.querySelector("#hrenovium-soft-dark")'), 'soft dark stylesheet applied live');
  assert(darkInjected, 'Soft dark mode CSS must apply dynamically');
  await evaluate(extPopup.conn, 'document.querySelector("#site-dark").click()');
  const readerOpen = await evaluate(extPopup.conn, `(async () => (await chrome.tabs.sendMessage(${site.tabId}, {type: "toggleReader", force: true})).open)()`);
  assert.equal(readerOpen, true, 'Reader mode overlay must open');
  assert(await evaluate(site.conn, '!!document.querySelector("#hrenovium-reader-overlay")'), 'Reader mode DOM overlay must exist');
  await evaluate(extPopup.conn, `(async () => await chrome.tabs.sendMessage(${site.tabId}, {type: "toggleReader", force: false}))()`);
  console.log('PASS: adblocker DNR rules, custom filters, tracking-strip, dark filter & reader mode verified');

  // Pin a shortcut on NTP (slot 4) & add a saved tab group + open tabs for backup test
  await sA.page.send('Page.bringToFront');
  await waitFor(() => evaluate(sA.page, 'document.querySelectorAll("#grid li").length === 12'), 'NTP grid');
  await evaluate(sA.page, `(() => {
    localStorage.setItem('personal-new-tab.shortcuts.v1', JSON.stringify([null,null,null,null,{name:'Бэкап Сайт',url:${JSON.stringify(baseUrl)} + '/b1'},null,null,null,null,null,null,null]));
    localStorage.setItem('personal-new-tab.compact-grid.v1', 'true');
    localStorage.setItem('personal-new-tab.hidden-home.v1',
        JSON.stringify([${JSON.stringify(baseUrl)} + '/hidden-before-backup']));
    window.dispatchEvent(new StorageEvent('storage', {key: null}));
  })()`);
  await sA.page.send('Page.reload');
  const savedNtp = `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    return (await mod.browserProxyFactory.getInstance().handler.getPersonalNtpState()).state;
  })()`;
  await waitFor(async () => (await evaluate(sA.page, savedNtp)).gridJson.includes('Бэкап Сайт'),
                'source profile saved the test grid');
  await waitFor(async () => {
    const state = await evaluate(sA.page, savedNtp);
    const presentation = JSON.parse(state.presentationJson || '{}');
    return presentation.compactGrid &&
        presentation.hiddenHomeUrls.includes(baseUrl + '/hidden-before-backup');
  }, 'source profile saved compact density and hidden home entries');
  await evaluate(sA.page, 'document.querySelector("#welcome[open] #welcome-skip-btn")?.click()');
  await openSiteEditor(sA.page);
  await evaluate(sA.page, `(() => {
    const sw = document.querySelector('#show-groups');
    if (sw.getAttribute('aria-checked') !== 'false') sw.click();
  })()`);
  await waitFor(async () => !(await evaluate(sA.page, savedNtp)).showGroups,
                'source profile saved the hidden groups setting');

  // Create a saved tab group in sA
  await evaluate(sA.helper, `(async () => {
    const t = await chrome.tabs.create({url: ${JSON.stringify(baseUrl)} + '/grp-backup', active: false});
    const gid = await chrome.tabs.group({tabIds: [t.id]});
    await chrome.tabGroups.update(gid, {title: 'BackupGroup', color: 'cyan'});
  })()`);
  await delay(400);

  // Configure chrome://personal-settings: Colors, Carousel bg, Strict cookies, Import Wizard, Backup!
  const setA = await openTabConn(sA, 'chrome://personal-settings');
  await waitFor(() => evaluate(setA.conn, '!!document.querySelector("#pref-strict-cookies") && !!document.querySelector("#detect-profiles-btn")'), 'personal-settings controls ready');

  // Detect 4 browsers (Chrome, Edge, Яндекс Браузер, Firefox)
  const detectedCount = await waitFor(() => evaluate(setA.conn, 'document.querySelector("#import-profile-select").options.length >= 4 ? document.querySelector("#import-profile-select").options.length : 0'), 'auto-detected 4 external browser profiles');
  assert.equal(detectedCount, 4, `Expected 4 detected browser profiles, got ${detectedCount}`);

  const detectedLabels = await evaluate(setA.conn, 'Array.from(document.querySelector("#import-profile-select").options).map(o => o.text)');
  const expectedImportCounts = [
    ['Яндекс Браузер', 3],
    ['Firefox', 2],
    ['Chrome', 2],
    ['Edge', 1],
  ];
  for (const [browser, count] of expectedImportCounts) {
    assert(detectedLabels.some(label =>
      label.startsWith(browser + ' · ') && label.includes('(закладок: ' + count + ')')),
      'Expected the detected profile to report ' + count + ' bookmarks for ' + browser);
    await evaluate(setA.conn, `(() => {
      const select = document.querySelector('#import-profile-select');
      const option = Array.from(select.options).find(item => item.text.startsWith(${JSON.stringify(browser + ' · ')}));
      select.value = option.value;
      document.querySelector('#run-import-btn').click();
    })()`);
    await waitFor(() => evaluate(setA.conn, `document.querySelector("#import-status").textContent.includes("Перенесено закладок: ${count},")`),
                  `import finished for ${browser}`);
  }
  const bookmarks = await evaluate(sA.helper, 'chrome.bookmarks.getTree()');
  const barNode = bookmarks[0]?.children?.find(node => node.id === '1') || bookmarks[0]?.children?.[0];
  const flatImportedLinks = [
    'Yandex API',
    'Yandex Mobile',
    'FF Docs',
    'Chrome Account Link',
    'Edge Link',
    'Chrome Link',
  ];
  for (const link of flatImportedLinks) {
    assert(barNode?.children?.some(node => node.title === link),
           `Expected flat imported bookmark ${link} on bookmarks bar`);
  }
  const ntpImport = await openTabConn(sA, 'chrome://new-tab-page-third-party/');
  await waitFor(() => evaluate(ntpImport.conn,
    '!!document.querySelector(\'[data-collection="imported"]\') && document.querySelectorAll("#home-three-cols h2").length === 3'),
    'NTP modules and imported collection button ready');
  await evaluate(ntpImport.conn, 'document.querySelector(\'[data-collection="imported"]\').click()');
  await waitFor(() => evaluate(ntpImport.conn,
    'document.querySelectorAll("#collection-list a.site-card-link").length >= 6'),
    'NTP imported collection renders flat imported bookmarks');
  await evaluate(ntpImport.conn, 'window.close()').catch(() => {});
  console.log('PASS: counts, mobile roots, flat bar import, account files and NTP Импорт collection from four synthetic profiles');

  // Custom colors + Carousel background + Strict cookies
  await evaluate(setA.conn, `(() => {
    document.querySelector('#pref-carousel-background').value = 'gradient';
    document.querySelector('#pref-carousel-background').dispatchEvent(new Event('change'));
    document.querySelector('#color-top-bar').value = '#1b3a4b';
    document.querySelector('#color-top-bar').dispatchEvent(new Event('change'));
    document.querySelector('#color-tab-active').value = '#0f766e';
    document.querySelector('#color-tab-active').dispatchEvent(new Event('change'));
    document.querySelector('#color-tab-inactive').value = '#312e81';
    document.querySelector('#color-tab-inactive').dispatchEvent(new Event('change'));
    if (!document.querySelector('#pref-strict-cookies').checked) {
      document.querySelector('#pref-strict-cookies').click();
    }
  })()`);
  await delay(500);

  // Verify strict cookie blocks site-test cookie BEFORE adding exception, then allows AFTER adding 127.0.0.1
  await evaluate(site.conn, 'document.cookie = "strictTest=yes; path=/"');
  assert.equal(await evaluate(site.conn, 'document.cookie'), '', 'Strict cookie mode must block cookies for untrusted domain');

  await evaluate(setA.conn, `(() => {
    document.querySelector('#cookie-domain-input').value = '127.0.0.1';
    document.querySelector('#add-cookie-domain-btn').click();
  })()`);
  await waitFor(() => evaluate(setA.conn, 'document.querySelector("#trusted-cookie-list").textContent.includes("127.0.0.1")'), '127.0.0.1 added to trusted domains');
  await evaluate(site.conn, 'document.cookie = "strictTest=yes; path=/"');
  assert((await evaluate(site.conn, 'document.cookie')).includes('strictTest=yes'), 'Trusted cookie domain must allow cookies under strict mode');

  // A standalone extension URL, even with a matching origin in the
  // query, has no authority to remove a site's data. The positive path
  // opens the native shield in verify-article.mjs --clear.
  assert(await evaluate(extPopup.conn, 'document.getElementById("clear-site-data").disabled'),'standalone cleanup unavailable');
  await evaluate(extPopup.conn, 'document.getElementById("clear-site-data").dispatchEvent(new MouseEvent("click"))');
  assert.equal(await evaluate(extPopup.conn, 'document.getElementById("clear-dialog").open'),false,'standalone confirmation unavailable');
  assert.equal(await evaluate(site.conn, 'document.cookie'), 'strictTest=yes', 'Untrusted popup must preserve cookies');

  // Verify Stage 8 Memory Saver settings, sleep background tabs, quiet permissions & close guard
  await evaluate(setA.conn, `(() => {
    document.querySelector('#discard-domain-input').value = 'example.org';
    document.querySelector('#add-discard-domain-btn').click();
    if (!document.querySelector('#pref-quiet-permissions').checked) document.querySelector('#pref-quiet-permissions').click();
    if (!document.querySelector('#pref-confirm-window-close').checked) document.querySelector('#pref-confirm-window-close').click();
  })()`);
  await waitFor(() => evaluate(setA.conn, 'document.querySelector("#discard-exceptions-list").textContent.includes("example.org")'), 'example.org added to discard exceptions');
  await evaluate(setA.conn, 'document.querySelector("#sleep-tabs-btn").click()');
  await waitFor(() => evaluate(setA.conn, '/(?:Спит \\(выгружено\\)|Без загрузки): [0-9]+/.test(document.querySelector("#memory-stats")?.textContent)'), 'sleep background tabs stats updated');
  console.log('PASS: custom colors, strict cookie mode, clear site data, memory saver & quiet permissions verified');

  // Test CreateEncryptedBackup directly via Mojo proxy loaded in settings page
  const bakCreateRes = await evaluate(setA.conn, `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    const h = mod.browserProxyFactory.getInstance().handler;
    return await h.createEncryptedBackup('MySecretPass2026!', true, ${JSON.stringify(backupFile)});
  })()`);
  assert.equal(bakCreateRes.result.ok, true, `Encrypted backup failed: ${bakCreateRes.result.message}`);
  assert(bakCreateRes.result.bookmarksCount >= 4, 'Backup must include bookmarks');
  assert(bakCreateRes.result.groupsCount >= 1, 'Backup must include tab groups');
  assert(bakCreateRes.result.tabsCount >= 1, 'Backup must include open tabs');
  assert(bakCreateRes.result.historyCount >= 1, 'Backup must include history');
  console.log('PASS: encrypted local backup (.hrenbak) created cleanly');

  if (windowed) {
    // Windowed UIA tests: Top-bar hover across 1/4/8/10px & Double middle-click + Wheel + Shortcut on Carousel!
    uia = startUiaHelper();
    await uia.send({cmd: 'focusWin', pid: sA.proc.pid});
    const winRect = await uia.send({cmd: 'winRect', pid: sA.proc.pid});
    assert(winRect.ok && !winRect.zoomed, 'Expected restored non-maximized browser window');
    await evaluate(setA.conn, `(() => {
      if (document.querySelector('#pref-top-bar-pinned').checked) document.querySelector('#pref-top-bar-pinned').click();
    })()`);
    await delay(300);

    const midY = Math.round((winRect.top + winRect.bottom) / 2);
    for (const dy of [1, 4, 8, 10]) {
      for (const frac of [0.25, 0.5, 0.75]) {
        const px = Math.round(winRect.left + (winRect.right - winRect.left) * frac);
        await uia.send({cmd: 'moveMouse', x: px, y: midY});
        await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sA.proc.pid, name: 'Закрепить верхнюю панель', onlyVisible: true})).items.length === 0, 'top bar auto-hides in center');
        await uia.send({cmd: 'moveMouse', x: px, y: winRect.top + dy});
        await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sA.proc.pid, name: 'Закрепить верхнюю панель', onlyVisible: true})).items.length >= 1, `top bar reveals on y+${dy} frac=${frac}`);
      }
    }
    console.log('PASS: restored-window top-bar hover revealed reliably at 1/4/8/10px across left/center/right');

    // Open carousel via double middle-click, navigate with wheel/keys, Escape closes
    const hitsBeforeCarousel = lazyHits;
    await uia.send({cmd: 'doubleMiddleClick', x: Math.round((winRect.left + winRect.right) / 2), y: midY});
    await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sA.proc.pid, name: 'Карусель вкладок', onlyVisible: true})).items.length === 1, 'carousel opens on double middle-click');
    await uia.send({cmd: 'wheel', x: Math.round((winRect.left + winRect.right) / 2), y: midY, delta: -120});
    await delay(150);
    await uia.send({cmd: 'keys', keys: ['ESC']});
    await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sA.proc.pid, name: 'Карусель вкладок', onlyVisible: true})).items.length === 0, 'Esc closes carousel');
    assert.equal(lazyHits, hitsBeforeCarousel, 'Carousel must never reload unloaded/lazy tabs');
    console.log('PASS: native carousel double middle-click, wheel navigation, and Esc verified');

    // Open Command Palette via Ctrl+Shift+K and dismiss via Esc
    await uia.send({cmd: 'keys', keys: ['CTRL', 'SHIFT', 'K']});
    await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sA.proc.pid, name: 'Палитра команд hrenovium', onlyVisible: true})).items.length === 1, 'Command Palette opens on Ctrl+Shift+K');
    await uia.send({cmd: 'keys', keys: ['ESC']});
    await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sA.proc.pid, name: 'Палитра команд hrenovium', onlyVisible: true})).items.length === 0, 'Esc closes Command Palette');
    console.log('PASS: native Command Palette Ctrl+Shift+K and Esc verified');
  }

  await shutdownChrome(sA);

  // === PASS 2: Restore .hrenbak into fresh clean profileB (Wrong password rejected, right password restores!) ===
  const sB = await launchChrome(profileB, helperDir);
  const setB = await openTabConn(sB, 'chrome://personal-settings');
  await waitFor(() => evaluate(setB.conn, '!!document.querySelector("#restore-backup-btn")'), 'profile B settings ready');

  const wrongRes = await evaluate(setB.conn, `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    return await mod.browserProxyFactory.getInstance().handler.restoreEncryptedBackup('WrongPass!', true, ${JSON.stringify(backupFile)});
  })()`);
  assert.equal(wrongRes.result.ok, false, 'Wrong password must reject decryption');
  assert(wrongRes.result.message.includes('Неверный пароль'), `Expected Russian wrong password message, got: ${wrongRes.result.message}`);

  const okRes = await evaluate(setB.conn, `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    return await mod.browserProxyFactory.getInstance().handler.restoreEncryptedBackup('MySecretPass2026!', true, ${JSON.stringify(backupFile)});
  })()`);
  assert.equal(okRes.result.ok, true, `Valid restore failed: ${okRes.result.message}`);

  // Verify restored settings, colors, strict cookies, bookmarks, saved groups, and NTP sync!
  const restoredSettings = await evaluate(setB.conn, `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    return (await mod.browserProxyFactory.getInstance().handler.getPersonalSettings()).state;
  })()`);
  assert.equal(restoredSettings.carouselBackground, 'gradient');
  assert.equal(restoredSettings.topBarColor, '#1b3a4b');
  assert.equal(restoredSettings.tabActiveColor, '#0f766e');
  assert.equal(restoredSettings.tabInactiveColor, '#312e81');
  assert.equal(restoredSettings.strictCookies, true);
  assert.equal(restoredSettings.confirmWindowClose, true);
  assert.equal(restoredSettings.quietPermissions, true);
  assert.equal(restoredSettings.shortcuts.commandPalette, 'Ctrl+Shift+K');
  assert(restoredSettings.trustedCookieDomains.includes('127.0.0.1'));

  const restoredBm = await evaluate(sB.helper, '(async () => JSON.stringify(await chrome.bookmarks.getTree()))()');
  assert(restoredBm.includes('Yandex API') && restoredBm.includes('FF Docs'), 'Restored bookmarks missing');

  await sB.page.send('Page.bringToFront');
  await waitFor(() => evaluate(sB.page, 'localStorage.getItem("personal-new-tab.shortcuts.v1")?.includes("Бэкап Сайт")'), 'NTP grid restored cleanly from synced prefs');
  await evaluate(sB.page, 'document.querySelector("#welcome[open] #welcome-skip-btn")?.click()');
  await openSiteEditor(sB.page);
  await waitFor(() => evaluate(sB.page, `(() => {
    const hidden = JSON.parse(localStorage.getItem('personal-new-tab.hidden-home.v1') || '[]');
    return document.querySelector('#grid').classList.contains('compact-grid') &&
        hidden.includes(${JSON.stringify(baseUrl)} + '/hidden-before-backup');
  })()`), 'NTP compact density and hidden home entries restored in the open tab');
  await waitFor(() => evaluate(sB.page,
      'document.querySelector("#show-groups")?.getAttribute("aria-checked") === "false"'),
  'NTP group visibility switch restored');
  console.log('PASS: encrypted backup restoration verified (wrong-pass rejection + full state recovery)');
  await shutdownChrome(sB);

  // === PASS 3: Local Update Detection, SHA-256 Check, Explicit Confirmation & Clean Exit ===
  const feedDir = path.join(workDir, 'mock-updates');
  const verDir = path.join(feedDir, '158.0.8127.88-1.2');
  await mkdir(verDir, {recursive: true});
  const dummyInstaller = Buffer.from('MZ-HRENOVIUM-DRY-RUN-INSTALLER-PAYLOAD-V1.2');
  const installerSha = crypto.createHash('sha256').update(dummyInstaller).digest('hex');
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
  const publicHex = publicKey.export({format: 'der', type: 'spki'}).subarray(-32).toString('hex');
  const updateArgs = ['--lang=ru', `--personal-update-feed=${feedDir}`, '--personal-update-dry-run',
    `--personal-update-test-pubkey=${publicHex}`];
  const manifestTag = '158.0.8127.88-1.2';
  const buildRevision = 999;
  const installerName = 'hrenovium_setup_1.2.exe';
  const writeManifest = sha256 => writeJson(path.join(verDir, 'release-manifest.json'), {
    tag: manifestTag,
    build_revision: buildRevision,
    product: 'hrenovium',
    verified: true,
    launch_test_passed: true,
    installed: false,
    artifacts: {installer_exe: {file: installerName, sha256}},
    signature_ed25519: crypto.sign(null, Buffer.from([
      'hrenovium', manifestTag, buildRevision, installerName, sha256, '',
    ].join('\n')), privateKey).toString('hex'),
  });
  await writeFile(path.join(verDir, 'hrenovium_setup_1.2.exe'), dummyInstaller);
  await writeFile(path.join(verDir, 'SHA256SUMS.txt'), `${installerSha} *hrenovium_setup_1.2.exe\n`);

  // First: corrupted manifest hash must be rejected
  await writeManifest('0'.repeat(64));
  const sUpdBad = await launchChrome(profileUpd, helperDir, updateArgs);
  const setBad = await openTabConn(sUpdBad, 'chrome://personal-settings');
  const badStatus = await waitFor(() => evaluate(setBad.conn, 'document.querySelector("#update-summary")?.textContent.includes("не совпала")'), 'corrupted update rejected by SHA-256');
  assert(badStatus, 'Corrupted installer checksum must fail verification');
  await shutdownChrome(sUpdBad);

  // Second: valid SHA-256 -> notification, disabled until confirmed, install & clean exit
  await writeManifest(installerSha);
  const sUpdOk = await launchChrome(profileUpd, helperDir, updateArgs);
  const setOk = await openTabConn(sUpdOk, 'chrome://personal-settings');
  const summary = await waitFor(() => evaluate(setOk.conn,
      'document.querySelector("#confirm-local-update")?.disabled === false && document.querySelector("#update-summary").textContent'),
  'verified local update shown');
  const build = await evaluate(setOk.conn, 'document.querySelector("#build-link")?.textContent.trim()');
  const modern = /^HrenOvium (Stable|Preview) 1\.\d+$/.test(build);
  const target = modern ? 'HrenOvium Stable 1.' + buildRevision : manifestTag;
  if (modern) {
    assert.equal(summary, 'Текущая: ' + build + '. Доступно обновление до ' + target + '.');
  } else {
    assert(summary.includes(manifestTag), summary);
  }
  assert.equal(await evaluate(setOk.conn, 'document.querySelector("#install-update-btn").disabled'), true, 'Install button MUST stay disabled until user confirmation checkbox');
  await evaluate(setOk.conn, 'document.querySelector("#confirm-local-update").click()');
  assert.equal(await evaluate(setOk.conn, 'document.querySelector("#install-update-btn").disabled'), false, 'Confirm checkbox unlocks install button');
  if (uia) {
    await waitFor(async () => (await uia.send({cmd: 'findAll', pid: sUpdOk.proc.pid, nameContains: 'Обновление ' + target, onlyVisible: true})).items.length >= 1, 'toolbar update notification pill visible');
  }
  void evaluate(setOk.conn, 'document.querySelector("#install-update-btn").click()')
      .catch(() => {});  // A successful restart can close CDP before the reply.
  await waitFor(() => sUpdOk.proc.exitCode !== null, 'confirmed update triggers clean browser exit', 15000);
  assert.equal(sUpdOk.proc.exitCode, 0, 'Confirmed update must exit normally');
  console.log('PASS: verified local update UI, SHA-256 check, explicit confirmation, and clean exit verified');

  // === PASS 4: Themes, Start-Tile Resizing, Overview Columns, Custom Wallpaper, Deep Import & CSV ===
  const profileP4 = path.join(workDir, 'profile-p4');
  const sP4 = await launchChrome(profileP4, helperDir, ['--no-first-run']);
  await sP4.page.send('Page.navigate', {url: 'chrome://newtab/?firstRun=1'});
  const ntp4 = {conn: sP4.page};
  const firstRunOpen = await waitFor(() => evaluate(ntp4.conn, 'document.querySelector("#welcome")?.open === true'), 'firstRun=1 opens welcome wizard');
  assert.equal(firstRunOpen, true);
  await evaluate(ntp4.conn, 'document.querySelector("#welcome-skip-btn").click()');

  // Test Start-style tile density + size toggling + Overview columns + DefaultBrowserState
  await evaluate(ntp4.conn, `(() => {
    localStorage.setItem('personal-new-tab.shortcuts.v1', JSON.stringify([{name:'TestSite',url:'https://example.org',size:'2x1'}]));
  })()`);
  await ntp4.conn.send('Page.reload');
  await waitFor(() => evaluate(ntp4.conn, 'document.querySelector("#grid .slot[data-tile-size=\\"2x1\\"]") !== null'), '2x1 tile size rendered');
  await openSiteEditor(ntp4.conn);
  await evaluate(ntp4.conn, 'document.querySelector("#grid-density").click()');
  assert.equal(await evaluate(ntp4.conn, 'document.querySelector("#grid").classList.contains("compact-grid")'), true);
  await evaluate(ntp4.conn, 'document.querySelector("[data-collection=\\"overview\\"]").click()');
  await waitFor(() => evaluate(ntp4.conn, 'document.querySelectorAll("#overview-columns .overview-col").length >= 3'), 'overview columns rendered');

  const apiCheck = await evaluate(ntp4.conn, `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    const h = mod.browserProxyFactory.getInstance().handler;
    const def = await h.getDefaultBrowserState();
    // 1x1 valid PNG base64
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const wpOk = await h.setPersonalWallpaper(png1x1, '#2b5876', '#4e4376', 24, 4, true);
    const wpImgOk = await new Promise(resolve => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth === 1);
      img.onerror = () => resolve(false);
      img.src = 'personal-wallpaper.png?v=1';
    });
    const wpClear = await h.clearPersonalWallpaper();
    return {supported: def.state.supported, wpOk: wpOk.ok, wpImgOk, wpClear: wpClear.ok};
  })()`);
  assert.equal(apiCheck.supported, true);
  assert.equal(apiCheck.wpOk, true);
  assert.equal(apiCheck.wpImgOk, true);
  assert.equal(apiCheck.wpClear, true);

  // Test CSV passwords import using temp CSV
  const csvPath = path.join(workDir, 'test-passwords.csv');
  await writeFile(csvPath, 'name,url,username,password,note\nExample,https://example.org/login,user1,Pass123!,test\n');
  const csvRes = await evaluate(ntp4.conn, `(async () => {
    const mod = await import('./new_tab_page_third_party.mojom-webui.js');
    return await mod.browserProxyFactory.getInstance().handler.importPasswordsFromCsv(${JSON.stringify(csvPath)});
  })()`);
  assert.equal(csvRes.result.ok, true);
  assert.equal(csvRes.result.passwordsImported, 1);
  const passwords = await openTabConn(sP4, 'chrome://password-manager/passwords');
  try {
    await waitFor(() => evaluate(passwords.conn, `(async () => {
      const entries = await chrome.passwordsPrivate.getSavedPasswordList();
      return entries.some(entry =>
          entry.username === 'user1' &&
          entry.affiliatedDomains.some(domain =>
              domain.signonRealm.startsWith('https://example.org/')));
    })()`), 'test CSV record appears in the native password store');
  } finally {
    passwords.conn.close();
  }
  console.log('PASS: first-run wizard, Start tiles, compact grid, overview, wallpaper & CSV import verified');
  await shutdownChrome(sP4);
} finally {
  uia?.close();
  for (const s of sessions) {
    await shutdownChrome(s);
  }
  server.closeAllConnections?.();
  server.close();
  await rm(workDir, {recursive: true, force: true, maxRetries: 10, retryDelay: 200}).catch(err => {
    console.warn('cleanup warning:', err.message);
  });
}
