import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cp, mkdir, mkdtemp, readFile, readdir, unlink, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {connect, evaluate, waitFor} from './chromium-test-cdp.mjs';
import {closeNativeTestBrowser, removeNativeTestProfile} from './native-browser-uia.mjs';

const args = process.argv.slice(2);
function takeOption(name) {
  const index = args.indexOf(name);
  if (index < 0) return;
  const [, value] = args.splice(index, 2);
  assert(value && !value.startsWith('--'), name + ' requires a directory');
  return value;
}
const captureDirectory = takeOption('--capture');
const nativeDownloadDir = takeOption('--native-download-dir');
const [exe, extensionSource] = args;
assert(exe && args.length <= 2,
       'Usage: node verify-media-downloads.mjs CHROME_EXE [EXTENSION_SOURCE] [--capture DIR] [--native-download-dir DIR]');
assert(!(nativeDownloadDir && extensionSource), 'Native messaging requires the bundled extension identity');
const run = promisify(execFile);

// Two seconds of an original, solid-color, 160 × 90 VP8 video.
const video = Buffer.from(
    'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALZEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEyTbuMU6uEHFO7a1OsggLD7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAn0AAAAAAABZUrmvXrgEAAAAAAABO14EBc8WIFrTFS3jso1KcgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QO5rKA4JCwgaC6gVqagQJVsIRVuYEBVe6BAOwBAAAAAAAAAgAAElTDZ/pzc59jwIBnyJlFo4dFTkNPREVSRIeMTGF2ZjYzLjEuMTAyc3PVY8CLY8WIFrTFS3jso1JnyKBFo4dFTkNPREVSRIeTTGF2YzYzLjEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnVBDOeBAKPSgQAAgPAFAJ0BKqAAWgAARwiFhYiFhIgCAgJ1qgP4AgaaE+CGqpNdxDqqTXcQ6qk13EOqpNdxDqqTXcQYAP75k2//SbPE2eJs+SR/87BsS7XgAKOYgQD6ABECAAEQEAAYABhYL/QACICBAAAAo5iBAfQAEQIAARAQABgAGFgv9AAIgIEAAACjmIEC7gARAgABEBAAGAAYWC/0AAiAgQAAAKOYgQPoABECAAEQEAAYABhYL/QACICBAAAAo5iBBOIAEQIAARAQABgAGFgv9AAIgIEAAACjmIEF3AARAgABEBAAGAAYWC/0AAiAgQAAAKOXgQbWAPEBAAEQEBRgAGFgv9AAIgIEAAAcU7trkbuPs4EAt4r3gQHxggGx8IED',
    'base64');
const sampleRate = 8000;
const audio = Buffer.alloc(44 + 2 * sampleRate);
audio.write('RIFF', 0);
audio.writeUInt32LE(audio.length - 8, 4);
audio.write('WAVEfmt ', 8);
audio.writeUInt32LE(16, 16);
audio.writeUInt16LE(1, 20);
audio.writeUInt16LE(1, 22);
audio.writeUInt32LE(sampleRate, 24);
audio.writeUInt32LE(2 * sampleRate, 28);
audio.writeUInt16LE(2, 32);
audio.writeUInt16LE(16, 34);
audio.write('data', 36);
audio.writeUInt32LE(audio.length - 44, 40);
for (let sample = 0; sample < sampleRate; ++sample) {
  audio.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * 440 * sample / sampleRate)),
                    44 + 2 * sample);
}

const resources = new Map([
  ['/fixture.clip.webm', {type: 'video/webm', bytes: video}],
  ['/fixture.tone.wav', {type: 'audio/wav', bytes: audio}],
]);
const fixtures = new Map([
  ['/video', '<video id="media" controls controlsList="nodownload" muted loop width="480" height="270"><source src="/fixture.clip.webm?token=fixture" type="video/webm"></video>'],
  ['/audio', '<audio id="media" controls src="/fixture.tone.wav"></audio>'],
  ['/blob', '<video id="media" controls muted loop width="480" height="270"></video>' +
      '<script>fetch("/fixture.clip.webm").then(r => r.blob()).then(blob => {' +
      'document.querySelector("video").src = URL.createObjectURL(blob)' +
      '})</script>'],
  ['/eme', '<video id="media" controls muted loop width="480" height="270" src="/fixture.clip.webm"></video>'],
]);

const server = createServer((request, response) => {
  const {pathname} = new URL(request.url, 'http://127.0.0.1');
  const resource = resources.get(pathname);
  if (resource) {
    const {type, bytes} = resource;
    const headers = {'Content-Type': type, 'Accept-Ranges': 'bytes'};
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
    let body = bytes;
    let status = 200;
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      if (start > end) {
        response.writeHead(416, {'Content-Range': `bytes */${bytes.length}`}).end();
        return;
      }
      body = bytes.subarray(start, end + 1);
      headers['Content-Range'] = `bytes ${start}-${end}/${bytes.length}`;
      status = 206;
    }
    response.writeHead(status, {...headers, 'Content-Length': body.length});
    response.end(request.method === 'HEAD' ? undefined : body);
    return;
  }
  const fixture = fixtures.get(pathname);
  if (!fixture) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
  response.end('<!doctype html><meta charset="utf-8"><title>Local media fixture</title>' +
               '<style>body{margin:100px}audio{width:480px}</style>' + fixture);
});

const workDir = await mkdtemp(join(tmpdir(), 'hrenovium-media-test-'));
const downloadDir = join(workDir, 'downloads');
const profile = join(workDir, 'profile');
let browser, page, child;
let nativeOutput;
try {
  await mkdir(downloadDir);
  await mkdir(join(profile, 'Default'), {recursive: true});
  await writeFile(join(profile, 'Default', 'Preferences'), JSON.stringify({
    download: {default_directory: downloadDir, prompt_for_download: false},
  }));
  const extensionArgs = [];
  if (extensionSource) {
    const extensionDir = join(workDir, 'extension');
    await cp(resolve(extensionSource), extensionDir, {recursive: true});
    const manifestPath = join(extensionDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    // Let this unpacked copy coexist with the component in the test binary.
    delete manifest.key;
    await writeFile(manifestPath, JSON.stringify(manifest));
    extensionArgs.push('--load-extension=' + extensionDir);
  }

  const nativeTools = join(dirname(resolve(exe)), 'media-downloader');
  const nativeStem = 'hrenovium-test-' + randomUUID();
  if (nativeDownloadDir) {
    const videoPath = join(workDir, 'video.webm');
    const audioPath = join(workDir, 'audio.wav');
    const muxedPath = join(workDir, nativeStem + '.webm');
    await Promise.all([writeFile(videoPath, video), writeFile(audioPath, audio)]);
    await run(join(nativeTools, 'ffmpeg.exe'), [
      '-v', 'error', '-i', videoPath, '-i', audioPath, '-c:v', 'copy',
      '-c:a', 'libopus', '-shortest', muxedPath,
    ], {windowsHide: true});
    resources.set('/' + nativeStem + '.webm', {type: 'video/webm', bytes: await readFile(muxedPath)});
    fixtures.set('/native', `<video id="media" controls muted loop width="480" height="270" src="/${nativeStem}.webm"></video>`);
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  child = spawn(resolve(exe), [
    '--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--remote-debugging-port=0',
    '--autoplay-policy=no-user-gesture-required',
    '--window-size=1024,768', '--user-data-dir=' + profile,
    ...extensionArgs, 'about:blank',
  ], {stdio: 'ignore', windowsHide: true});
  const endpoint = await waitFor(async () => 'http://127.0.0.1:' +
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0], 'CDP port');
  const version = await (await fetch(endpoint + '/json/version')).json();
  browser = await connect(version.webSocketDebuggerUrl);
  const target = await waitFor(async () =>
    (await (await fetch(endpoint + '/json/list')).json()).find(tab =>
      tab.type === 'page' && tab.url === 'about:blank'), 'initial tab');
  page = await connect(target.webSocketDebuggerUrl);
  await page.send('DOM.enable');

  async function visit(path) {
    await page.send('Page.navigate', {url: baseUrl + path});
    await waitFor(() => evaluate(page,
        `location.pathname === ${JSON.stringify(path)} &&
          document.querySelector('#media')?.readyState >= HTMLMediaElement.HAVE_METADATA`),
        'media decodes at ' + path);
    await evaluate(page, 'document.querySelector("#media").play()');
    const point = await evaluate(page, `(() => {
      const {x, y, width, height} = document.querySelector('#media').getBoundingClientRect();
      return {x: x + width / 2, y: y + height / 2};
    })()`);
    await page.send('Input.dispatchMouseEvent', {...point, type: 'mouseMoved'});
  }

  async function control(selector) {
    const {root} = await page.send('DOM.getDocument', {depth: 1});
    const {nodeId} = await page.send('DOM.querySelector', {
      nodeId: root.nodeId, selector: '[data-hrenovium-media-download]',
    });
    if (!nodeId) return 0;
    const {node} = await page.send('DOM.describeNode', {nodeId, pierce: true});
    const shadow = node.shadowRoots.at(0);
    const {nodeIds} = await page.send('DOM.pushNodesByBackendIdsToFrontend', {
      backendNodeIds: [shadow.backendNodeId],
    });
    const result = await page.send('DOM.querySelector', {nodeId: nodeIds[0], selector});
    return result.nodeId;
  }

  async function controlPoint(selector) {
    const nodeId = await control(selector);
    if (!nodeId) return;
    const {quads} = await page.send('DOM.getContentQuads', {nodeId});
    if (!quads?.length) return;
    const [x0, y0, , , x1, y1] = quads[0];
    return {x: (x0 + x1) / 2, y: (y0 + y1) / 2, button: 'left', clickCount: 1};
  }

  async function click(selector) {
    const point = await waitFor(() => controlPoint(selector), 'visible control ' + selector);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', {...point, type});
    }
  }

  async function readControl(selector, functionDeclaration) {
    const nodeId = await control(selector);
    if (!nodeId) return;
    const {object} = await page.send('DOM.resolveNode', {nodeId});
    const {result} = await page.send('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration, returnByValue: true,
    });
    return result.value;
  }

  function status() {
    return readControl('#download-status', 'function() { return this.textContent; }');
  }

  async function checkMenuContrast(selector) {
    const contrast = await readControl(selector, `function() {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      function composite(color) {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
      }
      function luminance() {
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, channel => {
          const value = channel / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      composite('#456789');
      if (this.parentElement) composite(getComputedStyle(this.parentElement).backgroundColor);
      const style = getComputedStyle(this);
      composite(style.backgroundColor);
      const background = luminance();
      composite(style.color);
      const foreground = luminance();
      return (Math.max(foreground, background) + 0.05) /
             (Math.min(foreground, background) + 0.05);
    }`);
    assert(contrast >= 4.5, `contrast for ${selector} is ${contrast?.toFixed(2)}:1`);
  }

  async function checkDownload(category, filename, expectedPath, expectedBytes) {
    // MV3 service worker downloads lack a frame ID for CDP download events.
    // Use the browser profile's download directory and check the finalized file.
    const savedPath = join(downloadDir, category, filename);
    let saved;
    try {
      saved = await waitFor(() => readFile(savedPath), 'saved ' + filename);
    } catch (error) {
      throw new Error(filename + ' absent; menu status: ' + await status() +
                      '; files: ' + (await readdir(downloadDir)).join(', '), {cause: error});
    }
    assert.deepEqual(saved, expectedBytes, 'downloaded bytes for ' + filename);
    await waitFor(async () => {
      const candidates = (await (await fetch(endpoint + '/json/list')).json()).filter(
        tab => tab.type === 'service_worker' && /^chrome-extension:\/\/[^/]+\/worker\.js$/.test(tab.url));
      for (const candidate of candidates) {
        const worker = await connect(candidate.webSocketDebuggerUrl);
        try {
          if (await evaluate(worker, `(async () =>
            (await chrome.downloads?.search({url: ${JSON.stringify(baseUrl + expectedPath)}}))?.some(
              row => row.state === 'complete' && row.exists &&
                row.filename === ${JSON.stringify(savedPath)}))()`)) return true;
        } finally {
          worker.close();
        }
      }
      return false;
    }, 'completed entry in Chromium Downloads for ' + filename);
    console.log(`PASS ${category}/${filename} (${saved.length} bytes)`);
  }

  await visit('/video');
  assert.equal(await evaluate(page, 'document.querySelector("#media").controlsList.contains("nodownload")'), true);
  await click('#toggle');
  await waitFor(() => controlPoint('[data-kind="video"]'), 'open video download menu');
  if (captureDirectory) {
    await mkdir(captureDirectory, {recursive: true});
    const {data} = await page.send('Page.captureScreenshot', {format: 'png'});
    await writeFile(join(captureDirectory, 'media-download-menu.png'), Buffer.from(data, 'base64'));
  }
  await checkMenuContrast('#toggle');
  await checkMenuContrast('[data-kind="video"]');
  await checkMenuContrast('[data-kind="audio"]');
  console.log('PASS menu icon and labels meet 4.5:1 contrast on the video');
  await page.send('Emulation.setDeviceMetricsOverride',
      {width: 350, height: 190, deviceScaleFactor: 1, mobile: false});
  await waitFor(() => readControl('#details', `function() {
    const r = this.getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.top >= 0 &&
        r.right <= innerWidth && r.bottom <= innerHeight;
  }`), 'media menu fits a short viewport');
  await page.send('Emulation.clearDeviceMetricsOverride');
  await page.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  await page.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
  });
  await waitFor(() => readControl('#toggle', `function() {
    return this.ariaExpanded === 'false' && this.getRootNode().activeElement === this;
  }`), 'Escape closes menu and restores focus');
  await click('#toggle');
  console.log('PASS media menu containment and keyboard focus');
  await click('[data-kind="video"]');
  await checkDownload('Video', 'fixture.clip.webm', '/fixture.clip.webm?token=fixture', video);

  await visit('/audio');
  await click('#toggle[data-kind="audio"]');
  await checkDownload('Audio', 'fixture.tone.wav', '/fixture.tone.wav', audio);

  if (nativeDownloadDir) {
    await visit('/native');
    await click('#toggle');
    await click('[data-kind="audio"]');
    const filename = await waitFor(async () => (await readdir(nativeDownloadDir)).find(
      name => name.startsWith(nativeStem) && name.endsWith('.mp3')),
    'native MP3 extracted from the video', 60000);
    nativeOutput = join(nativeDownloadDir, filename);
    const {stdout} = await run(join(nativeTools, 'ffprobe.exe'), [
      '-v', 'error', '-show_entries', 'stream=codec_name,codec_type,duration',
      '-of', 'json', nativeOutput,
    ], {windowsHide: true});
    const {streams} = JSON.parse(stdout);
    assert.deepEqual(streams.map(({codec_name, codec_type}) => ({codec_name, codec_type})),
                     [{codec_name: 'mp3', codec_type: 'audio'}]);
    assert(Number(streams[0].duration) >= 0.9, 'extracted audio has the expected duration');
    console.log(`PASS native audio extraction → ${filename} (${streams[0].duration}s of MP3 audio)`);
  }

  await visit('/blob');
  assert.match(await evaluate(page, 'document.querySelector("#media").currentSrc'), /^blob:/);
  await delay(350);
  assert.equal(await controlPoint('#toggle'), undefined, 'generic Blob exposes a download action');
  await click('#translate-toggle');
  assert.equal(await controlPoint('#formats'),undefined,'generic Blob offers download formats');
  assert.equal(await controlPoint('[data-kind="video"]'),undefined,'generic Blob offers direct download');
  await click('#translate');
  assert(await controlPoint('#start-dub'),'safe independent translation on playable Blob');
  console.log('PASS no download action on a generic Blob video');

  await visit('/eme');
  await waitFor(() => controlPoint('#toggle'), 'visible control before EME');
  assert.equal(await evaluate(page, `(async () => {
    const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{
      initDataTypes: ['webm'],
      videoCapabilities: [{contentType: 'video/webm; codecs="vp8"'}],
    }]);
    const video = document.querySelector('#media');
    await video.setMediaKeys(await access.createMediaKeys());
    video.dispatchEvent(new MediaEncryptedEvent('encrypted', {initDataType: 'webm'}));
    return !!video.mediaKeys;
  })()`), true, 'Clear Key media keys were attached');
  await waitFor(async () => !await controlPoint('#toggle'), 'no download action after EME activation');
  console.log('PASS no download action after Clear Key media keys and an encrypted signal');
  const savedOutputs = await readdir(downloadDir, {recursive: true, withFileTypes: true});
  assert.equal(savedOutputs.filter(entry => entry.isFile()).length, 2, 'exactly two files were saved');
} finally {
  try {
    if (child) await closeNativeTestBrowser(child, browser, page ? [page] : []);
  } finally {
    server.close();
    if (nativeOutput) await unlink(nativeOutput);
    await removeNativeTestProfile(workDir);
  }
}
