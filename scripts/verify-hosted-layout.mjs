// Run only on a temporary profile. Never trigger a sign-in, export or OS settings action.
import {spawn} from 'node:child_process';
import {mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const [exe, out] = process.argv.slice(2);
if (!exe || !out) throw Error('Usage: node scripts/verify-hosted-layout.mjs CHROME_EXE OUT_DIR');
await mkdir(out, {recursive: true});
const profile = await mkdtemp(join(tmpdir(), 'hrenovium-hosted-'));
const child = spawn(resolve(exe), [
  '--headless=new', '--mute-audio', '--no-default-browser-check', '--no-first-run',
  '--disable-background-networking', '--lang=ru', '--user-data-dir=' + profile,
  '--remote-debugging-port=0', 'about:blank',
], {stdio: 'ignore', windowsHide: true});
let browser;
const pages = [];
const checks = [];

function measure() {
  const edges = [], overflow = [], controls = [];
  const visible = el => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
  let cards = 0;
  function scan(root) {
    for (const el of root.querySelectorAll('*')) {
      if (el.matches('cr-lottie, cr-toast:not([open])') || getComputedStyle(el).visibility === 'hidden') continue;
      if (el.shadowRoot) scan(el.shadowRoot);
      if (!visible(el) || !el.matches('html, body, main, header, section, div, p, h1, h2, cr-button, cr-input, cr-textarea, select, [role=main], [slot=view], [id], sign-in-promo-refresh')) continue;
      if (el.matches('img, cr-lottie, svg, path, cr-icon, style, script, link, cr-ripple')) continue;
      const name = el.id || el.localName;
      const {left, right} = el.getBoundingClientRect();
      if (name !== 'product-logo-container' && el.clientWidth && el.scrollWidth > el.clientWidth + 2 && !el.matches('input, textarea'))
        overflow.push([name, el.scrollWidth - el.clientWidth]);
      if (left < -2 || right > innerWidth + 2) edges.push(name);
      if (el.matches('.benefit-card')) ++cards;
      if (el.matches('cr-button') && el.id) controls.push(el.id);
    }
  }
  scan(document);
  const host = document.querySelector('sign-in-promo-refresh');
  const clipped = host && host.shadowRoot?.querySelector('#product-logo-container')?.getBoundingClientRect().top < -1;
  let contrast = null;
  if (host?.shadowRoot?.querySelector('#benefitCardsContainer .benefit-card')) {
    const row = host.shadowRoot.querySelector('#benefitCardsContainer');
    const light = value => value.match(/[0-9.]+/g).slice(0, 3).map(Number)
        .map(n => n / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
        .reduce((sum, component, index) => sum + component * [.2126, .7152, .0722][index], 0);
    const cardColor = getComputedStyle(row.querySelector('.benefit-card')).backgroundColor;
    const bg = light(cardColor === 'rgba(0, 0, 0, 0)' ? getComputedStyle(row).backgroundColor : cardColor);
    contrast = Math.min(...[...row.querySelectorAll('h2, p')].map(el => {
      const fg = light(getComputedStyle(el).color);
      return (Math.max(bg, fg) + .05) / (Math.min(bg, fg) + .05);
    }));
  }
  return {cards, controls, contrast, clipped: !!clipped, overflow, edges};
}

try {
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  browser = await connect((await (await fetch(endpoint + '/json/version')).json()).webSocketDebuggerUrl);
  const targets = await (await fetch(endpoint + '/json/list')).json();
  const page = await connect(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  pages.push(page);
  for (const name of ['intro', 'browser-switch', 'default-browser', 'default-browser-modal', 'sync-confirmation', 'profile-picker', 'support-tool', 'cross-device-signin-qr-bubble']) {
    const url = 'chrome://' + name + '/';
    await page.send('Page.navigate', {url});
    await waitFor(() => evaluate(page, 'location.href === ' + JSON.stringify(url) +
        ' && document.readyState === "complete"'), name);
    await delay(350);
    const host = await waitFor(() => evaluate(page, 'Array.from(document.body.children).find(el=>el.shadowRoot)?.localName || document.getElementById("container")?.id || ""'), 'host of ' + name);
    for (const [width, height, scheme] of [[390,740,'dark'], [320,480,'light'], [1200,760,'light'], [680,490,'dark'], [820,520,'dark']]) {
      await page.send('Emulation.setDeviceMetricsOverride', {width, height, mobile: false, deviceScaleFactor: 1});
      await page.send('Emulation.setEmulatedMedia', {features: [
        {name: 'prefers-color-scheme', value: scheme},
        {name: 'prefers-reduced-motion', value: 'reduce'},
      ]});
      await delay(150);
      const state = await evaluate(page, '(' + measure.toString() + ')()');
      // Verify that the two sign-in choices can receive keyboard focus and
      // scroll into view. Never activate either choice.
      if (name === 'intro') {
        state.focus = await evaluate(page, `(() => {
          const host = document.querySelector('sign-in-promo-refresh');
          if (!host) return false;
          const root = host.shadowRoot;
          const initial = host.scrollTop;
          const ok = ['acceptSignInButton', 'declineSignInButton'].every(id => {
            const button = root.getElementById(id);
            if (!button || button.disabled) return false;
            button.focus();
            const r = button.getBoundingClientRect();
            return root.activeElement === button && r.top >= 0 &&
                r.bottom <= innerHeight && r.width >= 32 && r.height >= 32;
          });
          root.activeElement?.blur();
          host.scrollTop = initial;
          return ok;
        })()`);
      }
      const issue = state.overflow.length || state.edges.length || state.clipped ||
          (name === 'intro' && (!state.focus || state.cards !== 3 || state.contrast < 4.5 ||
              !['acceptSignInButton', 'declineSignInButton'].every(id => state.controls.includes(id))));
      checks.push({name, width, height, scheme, host, issue: !!issue, ...state});
      console.log(issue ? 'FAIL' : 'OK', name, width, host, issue ? JSON.stringify(state) : '');
      if (!['profile-picker', 'cross-device-signin-qr-bubble'].includes(name)) {
        const {data} = await page.send('Page.captureScreenshot', {format:'png'});
        await writeFile(join(out, name + '-' + width + '.png'), Buffer.from(data, 'base64'));
      }
    }
  }
  await writeFile(join(out, 'hosted.json'), JSON.stringify(checks, null, 2));
  if (checks.some(c => c.issue)) process.exitCode = 1;
} finally {
  await closeNativeTestBrowser(child, browser, pages);
  await removeNativeTestProfile(profile);
}
