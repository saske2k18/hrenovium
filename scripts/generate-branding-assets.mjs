import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const chromePath = process.argv[2];
const svgPath = process.argv[3] || resolve(import.meta.dirname, '..', 'branding', 'hrenovium.svg');
const outDir = process.argv[4] || resolve(import.meta.dirname, '..', 'branding', 'generated');
assert(
    chromePath && svgPath && outDir,
    'Usage: node generate-branding-assets.mjs PATH_TO_CHROME_EXE [SVG_PATH] [OUT_DIR]',
);

const svgText = await readFile(svgPath, 'utf8');
assert(svgText.includes('<svg') && svgText.includes('hrenovium'), 'Invalid hrenovium.svg');
const svgDataUrl = 'data:image/svg+xml;base64,' + Buffer.from(svgText, 'utf8').toString('base64');

const workDir = await mkdtemp(join(tmpdir(), 'hrenovium-icons-'));
const profileDir = join(workDir, 'profile');

async function waitFor(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < end) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await delay(100);
  }
  throw new Error('Timed out: ' + label, {cause: lastErr});
}

async function connectCdp(wsUrl) {
  const socket = new WebSocket(wsUrl);
  const pending = new Map();
  let nextId = 0;
  const opened = Promise.withResolvers();
  socket.addEventListener('open', opened.resolve, {once: true});
  socket.addEventListener('error', opened.reject, {once: true});
  socket.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (!msg.id) return;
    const t = pending.get(msg.id);
    if (t) {
      pending.delete(msg.id);
      msg.error ? t.reject(new Error(msg.error.message)) : t.resolve(msg.result);
    }
  });
  await opened.promise;
  return {
    send(method, params = {}) {
      const id = ++nextId;
      const t = Promise.withResolvers();
      pending.set(id, t);
      socket.send(JSON.stringify({id, method, params}));
      return t.promise;
    },
    close() { socket.close(); },
  };
}

let proc;
let browser;
let page;
try {
  proc = spawn(resolve(chromePath), [
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0',
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--window-size=800,800',
    'about:blank',
  ], {stdio: 'ignore', windowsHide: true});

  const cdpEndpoint = await waitFor(async () => {
    const lines = (await readFile(join(profileDir, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    return lines[1] && 'http://127.0.0.1:' + lines[0];
  }, 'DevToolsActivePort');

  const ver = await (await fetch(cdpEndpoint + '/json/version')).json();
  browser = await connectCdp(ver.webSocketDebuggerUrl);
  const target = await waitFor(async () => {
    const list = await (await fetch(cdpEndpoint + '/json/list')).json();
    return list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
  }, 'page target');
  page = await connectCdp(target.webSocketDebuggerUrl);

  await page.send('Emulation.setDefaultBackgroundColorOverride', {
    color: {r: 0, g: 0, b: 0, a: 0},
  });

  async function renderPng(canvasSize, drawSize, outFile) {
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: canvasSize,
      height: canvasSize,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const html = `<!doctype html>
<style>html,body{margin:0;padding:0;width:${canvasSize}px;height:${canvasSize}px;background:transparent!important;overflow:hidden;display:flex;align-items:center;justify-content:center}</style>
<img id="logo" src="${svgDataUrl}" width="${drawSize}" height="${drawSize}" style="display:block">`;
    await page.send('Page.setDocumentContent', {
      frameId: target.id,
      html,
    });
    await page.send('Runtime.evaluate', {
      expression: `new Promise(res => {
        const img = document.getElementById('logo');
        if (img.complete && img.naturalWidth > 0) return requestAnimationFrame(() => requestAnimationFrame(res));
        img.onload = () => requestAnimationFrame(() => requestAnimationFrame(res));
      })`,
      awaitPromise: true,
    });
    const shot = await page.send('Page.captureScreenshot', {
      format: 'png',
      omitBackground: true,
      clip: {x: 0, y: 0, width: canvasSize, height: canvasSize, scale: 1},
    });
    await writeFile(outFile, Buffer.from(shot.data, 'base64'));
  }

  const pyPacker = String.raw`
import io, json, struct, sys
from pathlib import Path
from PIL import Image

out_dir = Path(sys.argv[1])
sizes_cfg = json.loads(sys.argv[2])

def build_bmp_dib_32(im: Image.Image) -> bytes:
    rgba = im.convert("RGBA")
    w, h = rgba.size
    px = rgba.tobytes()
    # Bottom-up BGRA XOR bitmap + 1bpp AND mask (DWORD aligned)
    xor_rows = bytearray()
    and_stride = ((w + 31) // 32) * 4
    and_rows = bytearray()
    for y in range(h - 1, -1, -1):
        row_start = y * w * 4
        mask_row = bytearray(and_stride)
        for x in range(w):
            i = row_start + x * 4
            r, g, b, a = px[i], px[i + 1], px[i + 2], px[i + 3]
            xor_rows.extend((b, g, r, a))
            if a < 128:
                mask_row[x // 8] |= 1 << (7 - (x % 8))
        and_rows.extend(mask_row)
    bi_header = struct.pack(
        "<IiiHHIIiiII",
        40, w, h * 2, 1, 32, 0, len(xor_rows) + len(and_rows), 0, 0, 0, 0
    )
    return bi_header + bytes(xor_rows) + bytes(and_rows)

def write_ico(frame_paths: list[tuple[int, Path]], dest: Path) -> None:
    entries = []
    for sz, p in frame_paths:
        im = Image.open(p).convert("RGBA")
        assert im.size == (sz, sz), f"Unexpected {im.size} != {(sz, sz)}"
        if sz >= 128:
            buf = io.BytesIO()
            im.save(buf, format="PNG")
            payload = buf.getvalue()
        else:
            payload = build_bmp_dib_32(im)
        entries.append((sz, payload))
    header = struct.pack("<HHH", 0, 1, len(entries))
    offset = 6 + 16 * len(entries)
    dir_bytes = bytearray()
    blob_bytes = bytearray()
    for sz, payload in entries:
        w_byte = 0 if sz >= 256 else sz
        h_byte = 0 if sz >= 256 else sz
        dir_bytes.extend(struct.pack("<BBBBHHII", w_byte, h_byte, 0, 0, 1, 32, len(payload), offset))
        blob_bytes.extend(payload)
        offset += len(payload)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(header + bytes(dir_bytes) + bytes(blob_bytes))

# Standard Windows ICO frames: 16, 24, 32, 48, 64, 128, 256
ico_frames = [(s, out_dir / f"raw_{s}.png") for s in [16, 24, 32, 48, 64, 128, 256]]
for name in ["chromium.ico", "app_list.ico", "omnibox_everywhere.ico", "mini_installer.ico", "setup.ico"]:
    write_ico(ico_frames, out_dir / name)

# Verify transparency & padded margins on every generated PNG and ICO
report = []
for s in [16, 24, 32, 48, 64, 128, 256]:
    im = Image.open(out_dir / f"raw_{s}.png").convert("RGBA")
    corners = [im.getpixel((0, 0))[3], im.getpixel((s - 1, 0))[3], im.getpixel((0, s - 1))[3], im.getpixel((s - 1, s - 1))[3]]
    assert all(a == 0 for a in corners), f"Corners not transparent at {s}: {corners}"
    bbox = im.getbbox()
    assert bbox and bbox[0] > 0 and bbox[1] > 0 and bbox[2] < s and bbox[3] < s, f"Missing padding at {s}: {bbox}"
    report.append(f"{s}:{bbox}")

for tile_name in ["Logo.png", "SmallLogo.png"]:
    im = Image.open(out_dir / tile_name).convert("RGBA")
    w, h = im.size
    bbox = im.getbbox()
    assert im.getpixel((0, 0))[3] == 0 and bbox and bbox[0] > 10 and bbox[2] < w - 10, f"Tile padding bad for {tile_name}: {bbox}"
    report.append(f"{tile_name}:{im.size}:{bbox}")

print("BRANDING_ASSETS_OK", " ".join(report))
`;

  const targets = [
    {size: 16, draw: 16, name: 'raw_16.png'},
    {size: 24, draw: 24, name: 'raw_24.png'},
    {size: 32, draw: 32, name: 'raw_32.png'},
    {size: 48, draw: 48, name: 'raw_48.png'},
    {size: 64, draw: 64, name: 'raw_64.png'},
    {size: 128, draw: 128, name: 'raw_128.png'},
    {size: 256, draw: 256, name: 'raw_256.png'},
    {size: 600, draw: 260, name: 'Logo.png'},
    {size: 176, draw: 124, name: 'SmallLogo.png'},
  ];

  const {mkdir} = await import('node:fs/promises');
  await mkdir(outDir, {recursive: true});
  for (const t of targets) {
    await renderPng(t.size, t.draw, join(outDir, t.name));
  }

  await browser.send('Browser.close').catch(() => {});
  const exited = once(proc, 'exit');
  await Promise.race([exited, delay(5000)]);
  if (proc.exitCode === null) proc.kill();

  const pyRes = spawnSync('python', ['-c', pyPacker, outDir, JSON.stringify(targets)], {
    encoding: 'utf8',
  });
  if (pyRes.status !== 0) {
    throw new Error('ICO packing failed:\n' + pyRes.stdout + '\n' + pyRes.stderr);
  }
  console.log(pyRes.stdout.trim());
} finally {
  page?.close();
  browser?.close();
  if (proc && proc.exitCode === null) proc.kill();
  await rm(workDir, {recursive: true, force: true, maxRetries: 5});
}
