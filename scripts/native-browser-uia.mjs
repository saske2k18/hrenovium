import {spawn} from 'node:child_process';
import {once} from 'node:events';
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

