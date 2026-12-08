import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {rm} from 'node:fs/promises';
import {basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';


export function startUiaHelper() {
  const scriptPath = fileURLToPath(new URL('./native-browser-uia.ps1', import.meta.url));
  const child = spawn(
      'pwsh.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      {stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true});
  const rl = createInterface({input: child.stdout});
  const queue = [];
  child.on('exit', () => {
    for (const task of queue.splice(0)) task.reject(new Error('UI Automation helper exited'));
  });
  rl.on('line', line => {
    const next = queue.shift();
    if (next) {
      try {
        next.resolve(JSON.parse(line));
      } catch (err) {
        next.reject(new Error('Invalid UIA JSON: ' + line, {cause: err}));
      }
    }
  });
  return {
    send(payload) {
      if (child.exitCode !== null) return Promise.reject(new Error('UI Automation helper exited'));
      return new Promise((resolvePromise, rejectPromise) => {
        queue.push({resolve: resolvePromise, reject: rejectPromise});
        child.stdin.write(JSON.stringify(payload) + '\n');
      });
    },
    async close() {
      child.stdin.end();
      const exited = once(child, 'exit');
      await Promise.race([exited, delay(2000)]);
      if (child.exitCode === null) child.kill();
    },
  };
}

// Windows can report an exit code before the process handle signals libuv.
// Release UIA and renderer connections before waiting on browser shutdown.
export async function closeNativeTestBrowser(proc, browser, pages, uia) {
  await uia?.close();
  for (const page of pages) page.close();
  if (browser) {
    await Promise.race([browser.send('Browser.close').catch(() => {}), delay(1000)]);
    browser.close();
  }
  function running() {
    if (proc.exitCode !== null || proc.signalCode !== null) return false;
    try {
      process.kill(proc.pid, 0);
      return true;
    } catch (error) {
      if (error.code === 'ESRCH') return false;
      throw error;
    }
  }
  async function waitForExit(timeout) {
    const deadline = Date.now() + timeout;
    while (running() && Date.now() < deadline) await delay(150);
    return !running();
  }
  if (!await waitForExit(15000)) {
    const stop = spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'],
      {windowsHide: true, stdio: 'ignore'});
    stop.unref();
    if (!await waitForExit(8000)) throw new Error('Test browser is still running, PID ' + proc.pid);
  }
  proc.unref();
}

export async function removeNativeTestProfile(profile) {
  try {
    await rm(profile, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  } catch (error) {
    // A terminating process can retain the profile lock past GetExitCodeProcess.
    // This profile is unique to this run and will never be opened by another test.
    if (error.code !== 'EBUSY' || basename(error.path ?? '') !== 'lockfile') throw error;
    console.warn('Windows still holds the temporary profile lock: ' + profile);
  }
}

