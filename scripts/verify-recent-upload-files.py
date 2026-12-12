"""Exercise the Windows upload picker in an isolated profile.

Run on an interactive Windows desktop with aiohttp, psutil and pywinauto.
Pass the chrome.exe extracted from the release ZIP.
"""

import argparse
import asyncio
import json
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import urlopen

import aiohttp
import psutil
import win32gui
import win32process
from pywinauto import Desktop
from pywinauto.uia_defines import NoPatternInterfaceError


FIXTURES = {"hr-recent.txt": b"recent upload fixture", "hr-other.csv": b"a,b"}
PAGE = b"""<!doctype html><meta charset="utf-8"><title>Recent upload test</title>
<button onclick="download('hr-recent.txt')">Download text fixture</button>
<button onclick="download('hr-other.csv')">Download CSV fixture</button>
<button onclick="file.accept='.txt'; file.click()">Attach text fixture</button>
<button onclick="file.accept='.svg'; file.click()">Attach image fixture</button>
<button onclick="file.accept=''; file.multiple=true; file.click()">Attach any fixture</button>
<input hidden type=file id=file accept=".txt">
<script>
function download(name) {
  const a = document.createElement('a');
  a.href = '/' + name;
  a.download = name;
  a.click();
}
file.onchange = async () => {
  const f = file.files[0];
  await fetch('/result', {method: 'POST', body: JSON.stringify([f.name, await f.text()])});
};
</script>"""


def wait_for(check, description, timeout=20):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.15)
    raise AssertionError(f"Timed out waiting for {description}")


class FixtureHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        name = self.path.lstrip("/")
        if name and name not in FIXTURES:
            self.send_error(404)
            return
        data = FIXTURES.get(name, PAGE)
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream" if name else "text/html")
        self.send_header("Content-Length", str(len(data)))
        if name:
            self.send_header("Content-Disposition", f'attachment; filename="{name}"')
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path != "/result":
            self.send_error(404)
            return
        data = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.results.append(json.loads(data))
        self.send_response(204)
        self.end_headers()

    def log_message(self, fmt, *args):
        pass


async def cdp(target, method, params):
    async with aiohttp.ClientSession(trust_env=False) as client:
        async with client.ws_connect(target) as socket:
            await socket.send_json({"id": 1, "method": method, "params": params})
            async for message in socket:
                reply = json.loads(message.data)
                if reply.get("id") == 1:
                    assert "error" not in reply, reply
                    return reply["result"]
            raise RuntimeError(f"CDP disconnected during {method}")


def exercise(browser, profile, fixture_dir, server):
    desktop = Desktop(backend="uia")
    root = psutil.Process(browser.pid)

    def native_windows(class_name):
        ids = {browser.pid, *(p.pid for p in root.children(recursive=True))}
        handles = []

        def find(hwnd, _):
            if (win32gui.IsWindowVisible(hwnd) and win32gui.GetClassName(hwnd) == class_name
                    and win32process.GetWindowThreadProcessId(hwnd)[1] in ids):
                handles.append(hwnd)
            return True

        win32gui.EnumWindows(find, None)
        return [desktop.window(handle=hwnd).wrapper_object() for hwnd in handles]

    def dialog():
        return next(iter(native_windows("#32770")), None)

    def control(window, *, name=None, automation_id=None):
        return next((c for c in window.descendants()
                     if (name is None or c.window_text() == name)
                     and (automation_id is None or c.automation_id() == automation_id)), None)

    def confirm_open(picker):
        primary = control(picker, automation_id="1")
        # Native split buttons expose Invoke as the drop-down action on some
        # Windows versions. Activate their default command with Enter instead.
        primary.set_focus()
        primary.type_keys("{ENTER}", set_foreground=True)

    port_file = profile / "DevToolsActivePort"
    wait_for(lambda: port_file.is_file() and len(port_file.read_text().splitlines()) >= 2,
             "DevTools port")
    port, browser_path = port_file.read_text().splitlines()[:2]
    asyncio.run(cdp(f"ws://127.0.0.1:{port}{browser_path}", "Browser.setDownloadBehavior",
                    {"behavior": "allow", "downloadPath": str(fixture_dir)}))

    def page_target():
        with urlopen(f"http://127.0.0.1:{port}/json/list", timeout=5) as response:
            return next((t["webSocketDebuggerUrl"] for t in json.load(response)
                         if t["url"] == f"http://127.0.0.1:{server.server_port}/"), None)

    target = wait_for(page_target, "test page")

    def press_page_button(name):
        main = desktop.window(process=browser.pid, title_re="Recent upload test.*")
        main.set_focus()
        asyncio.run(cdp(target, "Page.bringToFront", {}))
        expression = f"[...document.querySelectorAll('button')].find(b => b.textContent === {json.dumps(name)}).click()"
        result = asyncio.run(cdp(target, "Runtime.evaluate", {"expression": expression, "userGesture": True}))
        assert "exceptionDetails" not in result, result

    def request_picker(name):
        for attempt in range(3):
            main = desktop.window(process=browser.pid, title_re="Recent upload test.*")
            main.type_keys("{ESC}", set_foreground=True)
            press_page_button(name)
            try:
                return wait_for(dialog, name, timeout=5)
            except AssertionError:
                if attempt == 2:
                    raise

    for label, name in [("Download text fixture", "hr-recent.txt"),
                        ("Download CSV fixture", "hr-other.csv")]:
        press_page_button(label)
        wait_for(lambda: any(p.is_file() and p.read_bytes() == FIXTURES[name]
                             for p in fixture_dir.rglob(name)), name)

    def recent_menu(window):
        return next((c for c in window.descendants(control_type="MenuItem")
                     if c.window_text().replace("&", "") in
                     ("Recent downloads", "Недавние загрузки")), None)

    ordinary = fixture_dir / "ordinary.svg"
    ordinary.write_text('<svg xmlns="http://www.w3.org/2000/svg"/>', encoding="utf-8")
    picker = request_picker("Attach image fixture")
    assert not recent_menu(picker), "an unrelated download was offered"
    # Win32's common item dialog exposes the filename combo using ID 1148.
    filename = wait_for(lambda: control(picker, automation_id="1148"), "filename field")
    edit = filename if filename.element_info.control_type == "Edit" else filename.descendants(control_type="Edit")[0]
    edit.set_edit_text(str(ordinary))
    # Chromium's native safe-accept handler rejects Open in the first 500 ms.
    time.sleep(0.65)
    confirm_open(picker)
    wait_for(lambda: server.results, "ordinary file received in the page")
    assert server.results.pop() == [ordinary.name, ordinary.read_text(encoding="utf-8")]

    picker = request_picker("Attach text fixture")
    menu = wait_for(lambda: recent_menu(picker), "Recent downloads menu")
    assert not server.results, "opening the picker delivered a file"
    menu.invoke()

    def popup_items():
        for w in [*native_windows("#32768"), picker]:
            matches = [c for c in w.descendants(control_type="MenuItem")
                       if c.window_text().partition("·")[0].strip() in FIXTURES]
            if matches:
                return matches
        return None

    items = wait_for(popup_items, "download choices")
    assert len(items) == 1, "accept filter mismatch"
    name, size, modified = (part.strip() for part in items[0].window_text().split("·"))
    assert name == "hr-recent.txt" and str(len(FIXTURES[name])) in size and ":" in modified
    items[0].invoke()

    def filename_filled():
        for edit in picker.descendants(control_type="Edit"):
            try:
                if "hr-recent.txt" in (edit.get_value() or ""):
                    return True
            except NoPatternInterfaceError:
                continue
        return False

    wait_for(filename_filled, "filename filled by the recent download action")
    assert not server.results, "selecting the suggestion committed it prematurely"
    confirm_open(picker)
    wait_for(lambda: server.results, "file received in the page")
    assert server.results == [["hr-recent.txt", FIXTURES["hr-recent.txt"].decode()]]

    assert len(server.results) == 1

    text_download, = fixture_dir.rglob("hr-recent.txt")
    text_download.unlink()
    picker = request_picker("Attach text fixture")
    assert not recent_menu(picker), "deleted download was offered"
    control(picker, automation_id="2").invoke()
    wait_for(lambda: dialog() is None, "cancellation after deletion")

    picker = request_picker("Attach any fixture")
    wait_for(lambda: recent_menu(picker), "recent downloads in unrestricted multi-select picker")
    control(picker, automation_id="2").invoke()
    wait_for(lambda: dialog() is None, "unrestricted picker cancellation")
    print("PASS: ordinary file selection, native suggestion with size and time, filters, missing file, multi-select, "
          "empty accept, explicit Open, exact bytes and cancellation")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("browser", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="hrenovium-recent-upload-", ignore_cleanup_errors=True) as work:
        profile = Path(work) / "profile"
        fixture_dir = Path(work) / "downloads"
        fixture_dir.mkdir()
        (profile / "Default").mkdir(parents=True)
        (profile / "Default" / "Preferences").write_text(json.dumps({
            "download": {"default_directory": str(fixture_dir), "prompt_for_download": False},
        }), encoding="utf-8")
        with ThreadingHTTPServer(("127.0.0.1", 0), FixtureHandler) as server:
            server.results = []
            threading.Thread(target=server.serve_forever, daemon=True).start()
            browser = subprocess.Popen([str(args.browser.resolve()), f"--user-data-dir={profile}",
                "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
                "--disable-search-engine-choice-screen", "--remote-debugging-port=0",
                f"http://127.0.0.1:{server.server_port}/"])
            try:
                exercise(browser, profile, fixture_dir, server)
            finally:
                server.shutdown()
                if browser.poll() is None:
                    root = psutil.Process(browser.pid)
                    children = root.children(recursive=True)
                    root.terminate()
                    for child in children:
                        try:
                            child.terminate()
                        except psutil.NoSuchProcess:
                            pass
                    browser.wait(timeout=10)


if __name__ == "__main__":
    main()
