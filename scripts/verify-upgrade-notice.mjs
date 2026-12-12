// Usage: node scripts/verify-upgrade-notice.mjs OLD_EXE NEW_EXE OUT_DIR [OLD_REV NEW_REV]
// All test traffic goes to an ephemeral loopback server. No installer is served.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {once} from 'node:events';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';

const [oldPath, newPath, outPath, oldHint, newHint] = process.argv.slice(2);
assert(outPath, 'Expected OLD_EXE NEW_EXE OUT_DIR [OLD_REV NEW_REV]');
const oldExe = resolve(oldPath), newExe = resolve(newPath), out = resolve(outPath);
assert.notEqual(oldExe.toLowerCase(), newExe.toLowerCase(), 'Use two distinct builds');
await mkdir(out, {recursive: true});
const {privateKey, publicKey} = generateKeyPairSync('ed25519');
const publicHex = publicKey.export({format: 'der', type: 'spki'}).subarray(-32).toString('hex');
const tag = '158.0.8127.88-1.1';
let packageVariant = '';
let slow = false, revision = 1, offline = false, checks = 0, downloads = 0;
const server = createServer(async (req, res) => {
  if (req.url === '/fixture.exe') {
    downloads++;
    res.writeHead(410).end();
    return;
  }
  if (req.url !== '/manifest') return res.writeHead(404).end();
  checks++;
  const disconnect=offline;
  if (slow) await delay(550);
  if (disconnect) return req.socket.destroy();
  const url = origin + '/fixture.exe';
  const digest = createHash('sha256').update('not an executable ' + revision + packageVariant).digest('hex');
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify({
    product: 'hrenovium', tag, build_revision: revision,
    verified: true, launch_test_passed: true, installed: false,
    artifacts: {installer_exe: {file: 'fixture.exe', sha256: digest, url}},
    signature_ed25519: sign(null, Buffer.from([
      'hrenovium', tag, revision, 'fixture.exe', digest, url,
    ].join('\n')), privateKey).toString('hex'),
  }));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const report = {tests: []};
async function fresh(operation) {
  const profile = await mkdtemp(join(tmpdir(), 'hr-upgrade-notice-'));
  try {return await operation(profile);}
  finally {await rm(profile, {recursive:true, force:true, maxRetries:8, retryDelay:200});}
}
async function run(exe, profile, operation) {
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force:true});
  const child = spawn(exe, [
    '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--lang=ru', '--window-size=1280,800', '--force-device-scale-factor=1',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--personal-update-dry-run', '--personal-update-feed=' + origin + '/manifest',
    '--personal-update-test-pubkey=' + publicHex, 'about:blank',
  ], {stdio: 'ignore', windowsHide:true});
  const exited = once(child, 'exit');
  const pages = [];
  let browser;
  try {
    const port = await waitFor(async () =>
        (await readFile(portFile,'utf8')).split('\n')[0].trim(), 'browser debug port');
    const endpoint = 'http://127.0.0.1:' + port;
    const version = await (await fetch(endpoint + '/json/version')).json();
    browser = await connect(version.webSocketDebuggerUrl);
    const open = async (url, init) => {
      const {targetId} = await browser.send('Target.createTarget', {url:'about:blank'});
      const tab = await waitFor(async () => (await (await fetch(endpoint+'/json/list')).json())
          .find(x => x.id === targetId && x.webSocketDebuggerUrl), 'new target');
      const p = await connect(tab.webSocketDebuggerUrl);
      pages.push({p,targetId});
      await p.send('Page.enable');
      if (init) await p.send('Page.addScriptToEvaluateOnNewDocument', {source:init});
      await p.send('Page.bringToFront');
      await p.send('Page.navigate', {url});
      return p;
    };
    const close = async page => {
      const index = pages.findIndex(item => item.p === page);
      assert(index >= 0);
      const [{targetId}] = pages.splice(index, 1);
      await browser.send('Target.closeTarget', {targetId});
      await waitFor(async () => !(await (await fetch(endpoint+'/json/list')).json())
          .some(item => item.id === targetId), 'original new tab closed');
      page.close();
    };
    return await operation(open, close);
  } finally {
    for (const {p,targetId} of pages.reverse()) {
      await browser.send('Target.closeTarget', {targetId}).catch(()=>{});
      p.close();
    }
    if (browser) void browser.send('Browser.close').catch(()=>{});
    if (child.exitCode === null) {
      await Promise.race([exited, delay(5500, false, {ref:false})]);
      if (child.exitCode === null) { child.kill(); await exited; }
    }
    browser?.close();
  }
}
async function settings(open) {
  const p = await open('chrome://personal-settings/');
  const summary = await waitFor(() => evaluate(p, `
    document.readyState==='complete' && document.querySelector('#check-update-btn')?.disabled===false
      && document.querySelector('#update-summary')?.textContent.trim()`), 'version in settings');
  return {p, summary};
}
async function detect(exe, hint) {
  return fresh(profile=>run(exe,profile,async open=>{
    const {summary}=await settings(open);
    const match=summary.match(/(?:HrenOvium\s+(?:(?:Stable|Preview)\s+1\.|r)|сборка\s+|build\s+)(\d+)\b/i);
    console.log('Version probe:', summary);
    if (hint && match) assert.equal(Number(match[1]), Number(hint));
    const rev = Number(match?.[1] || hint);
    assert(Number.isSafeInteger(rev) && rev>0, 'Pass explicit revisions for legacy builds');
    return rev;
  }));
}
// The observer is installed before parsing the NTP. Keep the tap read-only:
// storage permission and cache contents are taken from the profile itself.
function observeNotice() {
  const available = 'personal-new-tab.available-update';
  const notice = '#update-notice', button = '#update-notice-install';
  const early = document.readyState === 'loading';
  let flashes = 0, unhidden = 0;
  let previous = false;
  function sample() {
    const n = document.querySelector(notice), b = document.querySelector(button);
    const shown = !!n && !n.hidden && !!b && !b.hidden && b.getClientRects().length > 0;
    if (shown && !previous) flashes++;
    previous = shown;
    return {
      early, flashes, unhidden, shown, exists:!!n && !!b,
      hidden:!!n?.hidden, busy:!!b?.disabled,
      cached:!!localStorage.getItem(available),
      marker:localStorage.getItem('qa-upgrade-profile') === 'same-profile',
    };
  }
  new MutationObserver(records => {
    // Replay visibility changes backwards, distinguishing a hide/show/hide
    // cycle within one microtask from repeated assignment of hidden=true.
    const hidden = new Map();
    for (const {target,attributeName,oldValue} of records.reverse()) {
      if (attributeName !== 'hidden' || target.id !== 'update-notice') continue;
      const after = hidden.get(target) ?? target.hasAttribute('hidden');
      if (oldValue !== null && !after) unhidden++;
      hidden.set(target, oldValue !== null);
    }
    sample();
  }).observe(document, {subtree:true, childList:true,
                         attributes:true, attributeOldValue:true,
                         attributeFilter:['hidden','style','class','disabled']});
  globalThis.__qaNotice = sample;
  function frame() {sample(); requestAnimationFrame(frame);}
  requestAnimationFrame(frame);
}
async function ntp(open) {
  const p = await open('chrome://new-tab-page-third-party/?skipWelcome=1', '(' + observeNotice.toString() + ')()');
  await waitFor(()=>evaluate(p, `document.readyState === 'complete' &&
    globalThis.__qaNotice?.().exists && !document.hidden`), 'NTP observer running');
  return p;
}
async function click(p, selector) {
  await p.send('Page.bringToFront');
  const box = await waitFor(()=>evaluate(p,`(()=>{
    const button=document.querySelector('${selector}');
    if(!button || button.disabled || document.hidden) return;
    button.scrollIntoView({block:'center',behavior:'instant'});
    const r=button.getBoundingClientRect();
    const x=r.left+r.width/2, y=r.top+r.height/2;
    if(!button.contains(document.elementFromPoint(x,y))) return;
    return {x,y};
  })()`), 'unobscured ' + selector);
  for (const type of ['mousePressed','mouseReleased']) {
    await p.send('Input.dispatchMouseEvent',{type,...box,button:'left',clickCount:1});
  }
}
const state = p=>evaluate(p, '__qaNotice()');
const offered = p=>waitFor(async()=>{
  const snap = await state(p);
  return snap.shown && !snap.busy && snap.cached && snap.early && snap.flashes>0;
}, 'signed update cached and visible');
const clear = s=>s.exists && s.hidden && !s.shown && !s.cached;
async function upgrade(due, disconnected) {
  return fresh(async profile=>{
    revision = report.newRevision;
    offline = false;
    await run(oldExe, profile, async open=>{
      const p=await ntp(open);
      await offered(p);
      await evaluate(p, "localStorage.setItem('qa-upgrade-profile','same-profile'); true");
      if (due) {
        // Expire only throttle timestamps. Do not synthesise the cached update.
        await evaluate(p, `for (const suffix of ['last-update-check','last-update-attempt']) {
          localStorage.removeItem('personal-new-tab.'+suffix);
        } true`);
      }
    });
    offline = disconnected;
    slow = true;
    return run(newExe,profile,async open=>{
      const before=checks;
      const p=await ntp(open);
      const initial=await state(p);
      await delay(1800);
      const final=await state(p);
      return {due,disconnected,checks:checks-before,initial,final,
        passed:final.marker && final.early && clear(final) && final.flashes===0 &&
            final.unhidden===0 && (!due || checks>before)};
    });
  });
}
async function proof(p,theme) {
  await p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
  await waitFor(()=>evaluate(p,`matchMedia('(prefers-color-scheme: ${theme})').matches`), theme);
  await delay(300);
  const clip=await evaluate(p,`(()=>{
    const r=document.querySelector('#update-notice').getBoundingClientRect();
    const x=Math.max(0,Math.floor(r.x)-24), y=Math.max(0,Math.floor(r.y)-24);
    return {x,y,width:Math.min(innerWidth,Math.ceil(r.right)+24)-x,
                   height:Math.min(innerHeight,Math.ceil(r.bottom)+24)-y,scale:1};
  })()`);
  assert(clip.width>100 && clip.height>50,'Notice not in view');
  const {data}=await p.send('Page.captureScreenshot',{format:'png',clip});
  await writeFile(join(out,'offer-'+theme+'.png'),Buffer.from(data,'base64'));
}
async function refresh(viaSettings) {
  offline=false;
  slow=false;
  revision=Math.max(16,report.newRevision+1);
  return fresh(profile=>run(newExe,profile,async open=>{
    const first=await ntp(open);
    await offered(first);
    if(viaSettings) {
      await proof(first,'light');
      await proof(first,'dark');
    }
    const second=await ntp(open);
    await offered(second);
    const manual=viaSettings ? await settings(open) : null;
    if(manual) {
      assert(await evaluate(manual.p,`!document.querySelector('#confirm-local-update').disabled`),
             'Settings did not recognise the future version');
    }
    const before=checks;
    const installerRequests=downloads;
    revision=report.newRevision;
    if(manual) {
      await click(manual.p,'#check-update-btn');
      await waitFor(async()=>checks>before && evaluate(manual.p,`
        !document.querySelector('#check-update-btn').disabled &&
        document.querySelector('#confirm-local-update').disabled &&
        document.querySelector('#install-update-btn').disabled &&
        /актуальн|обновлений нет|уже установлен|up to date/i.test(
            document.querySelector('#update-summary').textContent)`),'signed channel current in settings');
    } else {
      await second.send('Page.bringToFront');
      await offered(second);
      await click(second,'#update-notice-install');
      await waitFor(async()=>checks>before && !(await state(second)).busy,
                    'install rechecked signed channel without downloading');
    }
    // Hidden tabs must also clear their state. Check both before reactivation.
    const read=()=>Promise.all([state(first),state(second)]);
    await waitFor(async()=>(await read()).every(clear),'both stale notices cleared',2400)
        .catch(()=>false);
    const background=await read();
    for(const p of [first,second]) {
      await p.send('Page.bringToFront');
      await delay(300);
    }
    const activated=await read();
    return {checks:checks-before,background,activated,
            passed:background.every(clear) && activated.every(clear) &&
                downloads===installerRequests};
  }));
}
async function missedCheck() {
  revision = report.newRevision + 1;
  return fresh(profile=>run(newExe,profile,async (open,close)=>{
    const first = await ntp(open);
    await offered(first);
    const manual = await settings(open);
    assert(await evaluate(manual.p, '!document.querySelector("#confirm-local-update").disabled'));
    await close(first);
    // No new tab is subscribed while the settings page withdraws this offer.
    const before = checks;
    revision = report.newRevision;
    await click(manual.p,'#check-update-btn');
    await waitFor(async()=>checks>before && evaluate(manual.p, `
      !document.querySelector('#check-update-btn').disabled &&
      document.querySelector('#confirm-local-update').disabled &&
      /актуальн|обновлений нет|уже установлен|up to date/i.test(
          document.querySelector('#update-summary').textContent)`), 'withdrawn offer');
    const beforeOpen = checks;
    const reopened = await ntp(open);
    await delay(800);
    const final = await state(reopened);
    return {checksOnReopen:checks-beforeOpen,final,
            passed:final.early && clear(final) && final.flashes===0 && final.unhidden===0};
  }));
}

async function changedPackage(viaSettings, sameRevision) {
  revision = report.newRevision + 1;
  return fresh(profile=>run(newExe,profile,async open=>{
    const p = await ntp(open);
    await offered(p);
    const manual = viaSettings ? await settings(open) : null;
    const sha = () => evaluate(p, 'localStorage.getItem("personal-new-tab.available-update")');
    const beforeSha = await sha();
    assert.equal(beforeSha?.length,64);
    if (manual) {
      await evaluate(manual.p,'document.querySelector("#confirm-local-update").click()');
      assert(await evaluate(manual.p,'!document.querySelector("#install-update-btn").disabled'));
    }
    const before = checks, downloaded = downloads;
    if (sameRevision) packageVariant = ' reissue';
    else ++revision;
    if (manual) await click(manual.p,'#install-update-btn');
    else await click(p,'#update-notice-install');
    await waitFor(async()=>checks>before && (manual ?
        evaluate(manual.p,'!document.querySelector("#check-update-btn").disabled') :
        !(await state(p)).busy), 'confirmation rechecked the manifest');
    await delay(300);
    const replaced = (await sha()) === createHash('sha256')
        .update('not an executable ' + revision + packageVariant).digest('hex');
    const reset = manual ? await evaluate(manual.p, `
        !document.querySelector('#confirm-local-update').checked &&
        !document.querySelector('#confirm-local-update').disabled &&
        document.querySelector('#install-update-btn').disabled`) :
        (await state(p)).shown;
    return {checks:checks-before,downloads:downloads-downloaded,replaced,reset,
            passed:replaced && reset && downloads===downloaded};
  }));
}

async function test(name, fn) {
  let result;
  try {result=await fn();}
  catch(e) {result={passed:false,error:e.message};}
  finally {offline=false;slow=false;packageVariant='';}
  console.log(result.passed?'PASS':'FAIL',name,result.error||'');
  report.tests.push({name,...result});
}
try {
  report.oldRevision=await detect(oldExe, oldHint);
  report.newRevision=await detect(newExe, newHint);
  assert(report.oldRevision<report.newRevision,'Expected an upgrade');
  for(const due of [false,true]) {
    for(const offline of [false,true]) {
      await test('upgrade-'+(due?'expired':'fresh')+'-'+(offline?'offline':'current'),
          ()=>upgrade(due,offline));
    }
  }
  await test('manual-settings',()=>refresh(true));
  await test('notice-click',()=>refresh(false));
  await test('settings-without-new-tabs',missedCheck);
  for (const settings of [false,true]) {
    for (const same of [false,true]) {
      await test((settings?'settings':'notice') + (same?'-reissued':'-superseded'),
          ()=>changedPackage(settings,same));
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise(done=>server.close(done));
  report.downloads=downloads;
  await writeFile(join(out,'upgrade-notice.json'), JSON.stringify(report,null,2)+'\n');
}
assert.equal(downloads,0,'Unexpected installer request');
assert(report.tests.every(t=>t.passed),'See upgrade-notice.json for regressions');
