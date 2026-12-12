// Run from the repository root. Without --source and --host, tests the installed
// editor and its registered native host. No OS clipboard, user files, or windows.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {createHash, generateKeyPairSync} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
const scripts = resolve('scripts');
const {connect, evaluate, waitFor} = await import(pathToFileURL(join(scripts, 'chromium-test-cdp.mjs')));
const {closeNativeTestBrowser, removeNativeTestProfile} = await import(pathToFileURL(join(scripts, 'native-browser-uia.mjs')));
const [exe, ...options] = process.argv.slice(2);
const opt = name => options.find(x => x.startsWith('--' + name + '='))?.slice(name.length + 3);
const source = opt('source');
const host = opt('host');
const out = opt('capture');
assert(exe && (!source || host),
    'Usage: node scripts/verify-ocr.mjs CHROME [--source=DIR --host=EXE] [--pdf=TEST_PDF] [--capture=DIR]');
if (out) await mkdir(out, {recursive: true});
const profile = await mkdtemp(join(tmpdir(), 'hr-ocr-'));
const extensionId = 'ndhjhjmpgogamhnpmmbofookpjppfdln';
const origin = 'chrome-extension://' + extensionId + '/';
const tabs = [];
let proc;
let browser;
try {
  let id = extensionId;
  const args = ['--headless=new', '--no-first-run', '--no-default-browser-check',
    '--disable-renderer-backgrounding', '--disable-background-networking',
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--lang=ru', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  if (source) {
    const ext = join(profile, 'fixture');
    await mkdir(ext);
    for (const file of ['shot.js', 'shot.css', 'shot.html']) {
      await copyFile(join(resolve(source), file), join(ext, file));
    }
    const key = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey
        .export({format: 'der', type: 'spki'});
    id = [...createHash('sha256').update(key).digest('hex').slice(0, 32)]
        .map(n => String.fromCharCode(97 + parseInt(n, 16))).join('');
    await writeFile(join(ext, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Local OCR fixture', version: '1.0', key: key.toString('base64'),
    }));
    args.push('--load-extension=' + ext);
  }
  proc = spawn(resolve(exe), [...args, 'about:blank'], {windowsHide: true, stdio: 'ignore'});
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const get = async name => (await fetch(endpoint + '/json/' + name)).json();
  browser = await connect((await get('version')).webSocketDebuggerUrl);
  const url = 'chrome-extension://' + id + '/shot.html#ocr';
  const {targetId} = await browser.send('Target.createTarget', {url});
  const target = await waitFor(async () => (await get('list')).find(t => t.id === targetId), 'OCR tab');
  let page = await connect(target.webSocketDebuggerUrl);
  tabs.push(page);
  const run = script => evaluate(page, script);
  const ready = (script, message) => waitFor(() => run(script), message, 25000);
  const errors = [];
  page.on('Runtime.exceptionThrown', ({exceptionDetails: e}) =>
    errors.push(e.exception?.description ?? e.text));
  await page.send('Runtime.enable');
  await ready("document.querySelector('#open')?.hidden === false", 'standalone mode');
  await run("window.$ = id => document.getElementById(id); void 0");
  async function bridge() {
    if (!host) return;
    // Bridge only synthetic requests directly to the real host over stdio.
    // No browser registry keys or installer state change.
    await run('(' + function() {
      window.sent = [];
      window.disconnected = 0;
      chrome.runtime.connectNative = name => {
        if (name !== 'org.hrenovium.ocr') throw new Error('Bad host name');
        let listener;
        let disconnect;
        return {
          onMessage: {addListener: f => { listener = f; }},
          onDisconnect: {addListener: f => { disconnect = f; }},
          disconnect: () => { window.disconnected++; },
          postMessage: m => { window.sent.push(m); window.reply = listener; window.lost = disconnect; },
        };
      };
    } + ')()');
  }
  await bridge();
  await run('(' + function() {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async s => { window.copied = s; },
    });
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 840;
    const c = canvas.getContext('2d');
    c.fillStyle = '#fff';
    c.fillRect(0, 0, canvas.width, canvas.height);
    c.fillStyle = '#152c42';
    c.font = '600 43px Segoe UI';
    c.fillText('Доставка готова', 84, 121);
    c.font = '37px Segoe UI';
    c.fillText('Номер заказа 48271', 84, 208);
    c.fillText('Москва     Казань     Самара', 84, 278);
    c.fillStyle = '#bfc6cd';
    c.fillRect(84, 329, 1032, 2);
    c.fillStyle = '#344b60';
    c.font = '600 41px Segoe UI';
    c.fillText('Delivery ready', 84, 423);
    c.font = '37px Segoe UI';
    c.fillText('Order number 75310', 84, 507);
    c.fillText('London     Denver     Sydney', 84, 577);
    c.fillStyle = '#bfc6cd';
    c.fillRect(84, 640, 1032, 2);
    c.fillStyle = '#152c42';
    c.fillText('DO NOT INCLUDE 96485', 84, 742);
    window.png = canvas.toDataURL('image/png').split(',')[1];
    window.jpeg = canvas.toDataURL('image/jpeg').split(',')[1];
    window.paste = data => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([data], 'test.png', {type: 'image/png'}));
      document.dispatchEvent(new ClipboardEvent('paste', {clipboardData: transfer}));
    };
  } + ')()');
  async function size(width, height, theme) {
    await page.send('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false});
    await page.send('Emulation.setEmulatedMedia', {features: [{name: 'prefers-color-scheme', value: theme}]});
    await run('document.fonts.ready.then(() => new Promise(ok => requestAnimationFrame(() => ok(true))))');
    const layout = await run('(' + function() {
      const bad = [...document.querySelectorAll('button,textarea,select')].filter(el => {
        const r = el.getBoundingClientRect();
        return r.width && (r.left < 0 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1);
      }).map(el => el.id || el.dataset.tool);
      return {overflow: document.documentElement.scrollWidth - innerWidth, bad};
    } + ')()');
    assert(layout.overflow <= 1 && !layout.bad.length, width + ' ' + JSON.stringify(layout));
  }
  async function shot(name) {
    if (!out) return;
    const {data} = await page.send('Page.captureScreenshot');
    await writeFile(join(out, name + '.png'), Buffer.from(data, 'base64'));
  }
  const input = (type, x, y) => page.send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  });
  async function drag(from, to) {
    const rect = await run("$('image').getBoundingClientRect().toJSON()");
    const p = ([x, y]) => [rect.left + x * rect.width, rect.top + y * rect.height];
    await input('mousePressed', ...p(from));
    await input('mouseMoved', ...p(to));
    await input('mouseReleased', ...p(to));
  }
  const click = id => run("$('" + id + "').click()");
  const tool = x => run("document.querySelector('[data-tool=" + x + "]').click()");
  async function reply(op, inspect) {
    if (host) {
      const message = await ready('sent.shift()', op + ' request');
      assert.equal(message[0], op);
      if (op === 'read') {
        assert.equal(message.length, 5);
        assert.equal(message[2] * message[3], Buffer.from(message[4], 'base64').length);
      }
      inspect?.(message);
      const content = Buffer.from(JSON.stringify(message));
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32LE(content.length);
      const result = spawnSync(resolve(host), [origin, '--parent-window=0'], {
        windowsHide: true, input: Buffer.concat([prefix, content]), timeout: 27000,
      });
      assert.equal(result.status, 0);
      assert.equal(result.stdout.readUInt32LE(), result.stdout.length - 4);
      const value = JSON.parse(result.stdout.subarray(4));
      assert(value.ok, JSON.stringify(value));
      await run('reply(' + JSON.stringify(value) + ')');
    }
    await ready("$('read').textContent !== 'Отменить'", 'response ' + op);
  }
  await size(1280, 820, 'light');
  await shot('import-light');
  assert(await run("$('scan-mark').getBoundingClientRect().height >= 36"));
  await size(390, 740, 'dark');
  await shot('import-dark');
  await size(1280, 820, 'light');
  await run("paste(new Uint8Array(32))");
  await ready("$('file-error').textContent.includes('прочитать')", 'refuse malformed file');
  await run("(()=>{const data=Uint8Array.fromBase64(png); data.fill(255,16,24); paste(data)})()");
  await ready("$('file-error').textContent.includes('большой')", 'size before decode');
  await run("paste(Uint8Array.fromBase64(png))");
  await ready("!$('recognition').hidden", 'clipboard image');
  await reply('languages');
  const tags = await run("[...$('language').options].map(option => option.value)");
  if (!tags.length) throw new Error(await run("$('ocr-status').textContent"));
  console.log('PASS image import limits, synthetic paste, languages', tags);
  const ru = tags.find(t => t.split('-')[0] === 'ru');
  const en = tags.find(t => t.split('-')[0] === 'en');
  assert(ru || en, 'A Russian or English Windows OCR language is needed for this fixture');
  const lang = ru || en;
  const select = tag => run("$('language').value = " + JSON.stringify(tag));
  await select(lang);
  await drag([.935, ru ? .38 : .74], [.04, ru ? .05 : .42]);
  await click('read');
  await reply('read', ([,,w,h]) => { assert(w <= 1800 && h < 650); });
  const result = await run("$('ocr-text').value");
  console.log('Recognized synthetic selection:', JSON.stringify(result));
  assert(result.includes(ru ? '48271' : '75310') && !result.includes('96485'));
  assert(result.toLowerCase().includes(ru ? 'доставка' : 'delivery'));
  await run("$('ocr-text').setSelectionRange(0, 8)");
  await size(1280, 820, 'light');
  await shot('editor-light');
  await size(1440, 900, 'dark');
  await shot('editor-dark');
  await size(760, 720, 'light');
  await size(390, 740, 'dark');
  await shot('editor-compact');
  await size(320, 680, 'light');
  await size(1280, 820, 'dark');
  await click('copy-text');
  assert.equal(await run('copied'), result.slice(0, 8));
  await run("$('ocr-text').focus(); $('ocr-text').select()");
  await page.send('Input.insertText', {text: 'Правка 1234'});
  assert.equal(await run("$('ocr-text').value"), 'Правка 1234');
  await click('read');
  await ready("$('confirm').open", 'preserve edits');
  await click('keep');
  assert.equal(await run("$('ocr-text').value"), 'Правка 1234');
  await click('copy-text');
  assert.equal(await run('copied'), 'Правка 1234');
  if (host) {
    await click('read');
    await click('replace');
    await ready('sent.length', 'cancellation request');
    await run('sent.shift(); void 0');
    await click('read');
    await run("reply({ok:true, text:'late', boxes:[]});");
    assert.equal(await run("$('ocr-text').value"), 'Правка 1234');
    assert(await run("$('ocr-status').textContent.includes('отменен')"));
  }
  console.log('PASS reverse selection, real host, selected text, manual correction, cancellation');
  await tool('hide');
  await drag([.04,.79], [.86,.944]);
  await tool('ocr');
  assert.equal(await run("$('ocr-text').value"), '');
  await select(en || ru);
  await click('read');
  await reply('read', ([,,w,h,pixels]) => {
    const bytes = Buffer.from(pixels, 'base64');
    const hidden = Math.round(.87 * h) * w + Math.round(.23 * w);
    assert(bytes[hidden] < 30 && bytes[0] > 240);
  });
  const redacted = await run("$('ocr-text').value");
  assert(redacted.includes(en ? '75310' : '48271') && !redacted.includes('96485'));
  await click('open-next');
  await click('replace');
  await ready("!$('open').hidden", 'return to import');
  const jpegFile = join(profile, 'sample.jpg');
  await writeFile(jpegFile, Buffer.from(await run('jpeg'), 'base64'));
  const {root} = await page.send('DOM.getDocument');
  const {nodeId} = await page.send('DOM.querySelector', {nodeId: root.nodeId, selector: '#file'});
  await page.send('DOM.setFileInputFiles', {nodeId, files: [jpegFile]});
  await ready("!$('recognition').hidden && $('image').width === 1200", 'JPEG picker');
  assert.equal(await run("$('ocr-text').value"), '');
  if (host) {
    await click('read');
    await ready('sent.length', 'disconnect request');
    await run('sent.shift(); lost();');
    await ready("$('ocr-status').textContent.includes('недоступен')", 'missing host message');
    await run("window.savedTimer = setTimeout; window.setTimeout = (fn, ms, ...args) => savedTimer(fn, ms === 21000 ? 5 : ms, ...args); void 0");
    await click('read');
    await ready("$('ocr-status').textContent.includes('слишком много времени')", 'native timeout');
    await run("window.setTimeout = savedTimer; sent.shift(); void 0");
    await click('read');
    await run("sent.shift(); reply({ok:false, error:'language'})");
    assert.equal(await run("$('language').value"), '');
    await click('read');
    await run("sent.shift(); reply({ok:true, languages:[]})");
    assert(await run("$('ocr-status').textContent.includes('пакеты OCR') && $('read').textContent === 'Проверить'"));
    await click('read');
    await reply('languages');
    await select(lang);
    await click('read');
    await reply('read');
    assert((await run("$('ocr-text').value")).includes(ru ? '48271' : '75310'));
    console.log('PASS missing host, timeout, language unavailable, retry and real JPEG recognition');
  }
  async function pdfReply(number) {
    if (host) {
      // Preserve the request/acknowledgment order over the real host pipes.
      const child = spawn(resolve(host), [origin, '--parent-window=0'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
      });
      const closed = new Promise(resolve => child.once('close', resolve));
      const send = m => {
        const data = Buffer.from(JSON.stringify(m));
        assert(data.length < 768 * 1024);
        const size = Buffer.alloc(4);
        size.writeUInt32LE(data.length);
        child.stdin.write(Buffer.concat([size, data]));
      };
      const request = await ready('sent.shift()', 'PDF request');
      assert.deepEqual(request, ['pdf', number, pdfFixture.length]);
      let buf = Buffer.alloc(0);
      let offset = 0;
      let frames = 0;
      let ended = false;
      try {
        send(request);
        for await (const chunk of child.stdout) {
          buf = Buffer.concat([buf, chunk]);
          while (buf.length >= 4) {
            const size = buf.readUInt32LE();
            assert(size > 0 && size < 768 * 1024);
            if (buf.length < size + 4) break;
            const msg = JSON.parse(buf.subarray(4, size + 4));
            buf = buf.subarray(4 + size);
            assert(msg.ok, msg.error);
            await run('reply(' + JSON.stringify(msg) + ')');
            if ('next' in msg) {
              const part = await run('sent.shift()');
              assert(part[0] === 'part' && part[1] === msg.next && part.length === 3);
              const bytes = Buffer.from(part[2], 'base64');
              assert(bytes.length <= 384 * 1024);
              assert(bytes.equals(pdfFixture.subarray(offset, offset + bytes.length)));
              offset += bytes.length;
              send(part);
            } else if ('part' in msg) {
              assert(msg.index === frames++);
            } else {
              assert.equal(msg.page, number);
              assert.equal(msg.pages, 2);
              assert.equal(msg.width * msg.height, 2100 * 2625);
              ended = true;
            }
          }
        }
        assert(ended && frames > 0 && !buf.length && offset === pdfFixture.length);
        assert.equal(await closed, 0);
        console.log('PASS page', number, frames, 'PNG frames, PDF bytes', offset);
      } finally {
        child.stdin.end();
        if (child.exitCode === null) child.kill();
      }
    }
    await ready("!$('pages').hidden && !$('page').disabled && $('page').value === '" + number + "'",
        'page ' + number);
    assert(await run("$('image').width === 2100 && $('image').height === 2625"));
  }
  const pdfPath = opt('pdf');
  const pdfFixture = pdfPath && await readFile(resolve(pdfPath));
  if (pdfFixture) {
    assert(!pdfFixture.includes('/Font') && !pdfFixture.includes('48271') && !pdfFixture.includes('75310'),
        'Use the raster-only fixture from verify-ocr-host.py');
    await click('open-next');
    await click('replace');
    await ready("!$('open').hidden", 'PDF import');
    await run("$('file').onchange({target:{files:[{type:'application/pdf',size:33554433}]}})");
    await ready("$('file-error').textContent.includes('32 МБ')", 'refuse PDF before allocation');
    await run("$('file').onchange({target:{files:[new File([new Uint8Array(128)],'not-valid.pdf')]}})");
    await ready("$('file-error').textContent.includes('открыть PDF')", 'malformed PDF');
    await page.send('DOM.setFileInputFiles', {nodeId, files: [resolve(pdfPath)]});
    await pdfReply(1);
    assert(await run("$('previous').disabled && !$('next').disabled"));
    await size(1280, 820, 'light');
    if (ru) {
      await select(ru);
      await drag([.05, .095], [.95, .35]);
      await click('read');
      await reply('read');
      const value = await run("$('ocr-text').value");
      assert(value.includes('48271') && !value.includes('75310'));
    }
    await shot('pdf-first');
    await click('next');
    await pdfReply(2);
    assert(await run("!$('previous').disabled && $('next').disabled && !$('ocr-text').value"));
    if (en) {
      await select(en);
      await drag([.05, .095], [.95, .35]);
      await click('read');
      await reply('read');
      const value = await run("$('ocr-text').value");
      assert(value.includes('75310') && !value.includes('48271'));
    }
    await size(1440, 900, 'dark');
    await shot('pdf-second');
    await size(390, 740, 'dark');
    await shot('pdf-compact');
    await size(320, 680, 'light');
    await size(1280, 820, 'light');
    await run("$('ocr-text').value = 'Правка'");
    await click('previous');
    await ready("$('confirm').open", 'preserve PDF edits on page change');
    await click('keep');
    assert(await run("$('page').value === '2' && $('ocr-text').value === 'Правка'"));
    await run("$('page').value = '1'; $('page').dispatchEvent(new Event('change'))");
    await ready("$('confirm').open", 'page selector');
    await click('replace');
    await pdfReply(1);
    assert.equal(await run("$('ocr-text').value"), '');
    console.log('PASS PDF limit, two raster pages, OCR, navigation, edit guard');
  }
  // Simulate only the sender, keeping the production one-use editor handshake.
  // Never run a real capture, and never acquire OS clipboard contents.
  await run('(' + function() {
    chrome.runtime.onMessage.addListener((message, sender, respond) => {
      if (message?.type !== 'hr-shot-read' || sender.url !== chrome.runtime.getURL('shot.html')) return;
      if (message.offset === 0) respond({part: window.png, last: true});
      if (message.offset === window.png.length) respond({done: true});
    });
  } + ')()');
  const second = await browser.send('Target.createTarget', {url: url.split('#')[0]});
  const tab = await waitFor(async () => (await get('list')).find(t => t.id === second.targetId), 'editor tab');
  page = await connect(tab.webSocketDebuggerUrl);
  tabs.push(page);
  page.on('Runtime.exceptionThrown', ({exceptionDetails: e}) =>
    errors.push(e.exception?.description ?? e.text));
  await page.send('Runtime.enable');
  await ready("!document.getElementById('editor')?.hidden && document.querySelector('canvas')?.width === 1200",
      'image from editor handshake');
  await run("window.$ = id => document.getElementById(id); void 0");
  await bridge();
  await size(1160, 810, 'light');
  await drag([.02, .02], [.97, .77]);
  await tool('ocr');
  await reply('languages');
  await select(lang);
  assert(await run("$('open-next').hidden && $('image').width < 1200"));
  await drag([.02, ru ? .03 : .53], [.97, ru ? .48 : .99]);
  await click('read');
  await reply('read');
  const fromShot = await run("$('ocr-text').value");
  assert(fromShot.includes(ru ? '48271' : '75310') && !fromShot.includes('96485'));
  await shot('from-shot');
  await click('whole');
  await run("$('image').focus()");
  const key = async (value, code = value) => {
    await page.send('Input.dispatchKeyEvent', {type: 'keyDown', key: value, code});
    await page.send('Input.dispatchKeyEvent', {type: 'keyUp', key: value, code});
  };
  await key('Enter');
  await key('ArrowRight');
  await key('ArrowDown');
  await key('Enter');
  assert(await run("!$('whole').hidden"));
  await click('read');
  await ready("$('ocr-status').textContent.includes('побольше')", 'minimum selected area');
  await key('Escape');
  assert(await run("$('whole').hidden"));
  console.log('PASS plain shot handshake, crop then OCR, keyboard area, minimum size and Esc');
  assert.deepEqual(errors, []);
  console.log('PASS gray pixels after redaction, second language if present, reset, JPEG and host errors');
} finally {
  if (proc) await closeNativeTestBrowser(proc, browser, tabs);
  await removeNativeTestProfile(profile);
}