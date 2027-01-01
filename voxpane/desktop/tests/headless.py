"""Connects the real app, records two questions, plays audio and video, and installs an update. Run through headless.sh."""
import gzip
import hashlib
import json
import math
import os
import signal
import ssl
import struct
import subprocess
import threading
import time
from compression import zstd
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from PIL import Image

home = Path.home()
install = home / ".local/share/Voxpane-Test"
session, model = "ses_test", "test/audio"
GREEN, BLUE = (23, 184, 144), (33, 133, 239)
PLAYING = (222, 111, 12)
parts, turns, calls = {}, [], []
clips = {}


def conversation(request):
    status = dict(id=session, title="Demo", model=model, busy=False, lastAnswerId=f"msg_a{len(turns) - 1}" if turns else "", question=None)
    answers = [dict(id=f"msg_a{i}", text=text, model=model, seconds=1, manifest=dict(directory="/objects", encoding="zstd", files=files))
               for i, (text, files) in enumerate(turns) if i >= int(request["after"] or 0)]
    return dict(status, state=str(len(turns)), after=str(len(turns)), answers=answers)


class API(BaseHTTPRequestHandler):
    def reply(self, **data):
        body = json.dumps(data).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        if self.path.startswith("/api/rpc/"):
            body = gzip.compress(body)
            self.send_header("Content-Encoding", "gzip")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/auth/connect/test":
            self.reply(token="fixture")
        elif self.path == "/api/requests?state=waiting":
            self.reply(requests=[])
        elif self.path.startswith("/api/fs/read/"):
            body = zstd.compress(clips[urlparse(self.path).path.split("/")[-1]])
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            calls.append("clip")
        elif self.path == "/api/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            time.sleep(120)
        else:
            self.send_error(404)

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        url = urlparse(self.path)
        if url.path == "/api/experimental/fs/write":
            path, = parse_qs(url.query)["path"]
            parts[path.rsplit("/", 1)[1]] = body
            return self.reply(data={"path": path})
        if url.path == f"/api/session/{session}/model":
            assert json.loads(body)["model"] == dict(providerID="test", id="audio", variant="high")
            calls.append("model")
            return self.reply()
        data = json.loads(body or "{}").get("input", {})
        op = url.path.split("/")[-1]
        calls.append(op)
        if url.path == "/api/login/code":
            self.reply(token="login", management=False)
        elif url.path == "/api/connect":
            self.reply(url=f"https://{self.headers['Host']}", code="test", expires_in=300)
        elif op == "version":
            self.reply(output={"version": os.environ["VOXPANE_VERSION"]})
        elif op == "models":
            self.reply(output={"models": [{"id": model, "name": "Test", "variants": ["high"], "audio": True}], "recent": [model], "uploads": "/uploads"})
        elif op == "create_session":
            self.reply(output={"sessionId": session})
        elif op == "voice_send":
            assert data["sessionId"] == session
            ogg = b"".join(parts[h] for h in data["ogg"])
            assert ogg.startswith(b"OggS") and b"OpusHead" in ogg
            clip = Path("colors.webm").read_bytes() if turns else ogg
            name = "colors.webm" if turns else "clip.ogg"
            digest = hashlib.sha256(clip).hexdigest()
            clips[digest] = clip
            files = [dict(path=name, hash=digest, size=len(clip))]
            if not turns:
                # Echo the recording back as an ordinary answer file. Only actual playback changes the marker.
                player = (f'<style>audio:playing+div{{background:rgb{PLAYING}!important}}</style>'
                          '<audio controls loop src="clip.ogg"></audio>')
            else:
                player = '<video controls loop width="320"><source src="colors.webm" type="video/webm"></video>'
            turns.append((f'<view title="Demo">{player}<div style="background:rgb{BLUE if turns else GREEN};height:90px"></div></view>', files))
            self.reply(output={"messageId": data["id"], "attachments": []})
        elif op == "voice_update":
            end = time.monotonic() + 50
            while True:
                items = [conversation(r) for r in data["sessions"]]
                if data.get("wait"):
                    items = [i for i, r in zip(items, data["sessions"]) if i["state"] != r.get("state") or i["after"] != r["after"]]
                if items or not data.get("wait") or time.monotonic() > end:
                    break
                time.sleep(.05)
            try:
                self.reply(output={"sessions": items})
            except ConnectionError:
                pass
        else:
            self.send_error(404)


def run(*args):
    return subprocess.check_output(args, text=True).strip()

def eventually(check, seconds=15):
    end = time.monotonic() + seconds
    while not (result := check()):
        assert time.monotonic() < end, calls
        time.sleep(.1)
    return result

def shows(color):
    def check():
        run("import", "-window", "root", str(home / "screen.png"))
        with Image.open(home / "screen.png") as image:
            pixels = image.convert("RGB").get_flattened_data()
            if pixels.count(color) > 5000:
                y, x = divmod(pixels.index(color), image.width)
                return x, y
    return eventually(check)

def record():
    run("xdotool", "keydown", "ctrl+shift+k")
    eventually(lambda: subprocess.run(["xdotool", "search", "--onlyvisible", "--name", "^Recording"], capture_output=True).stdout)
    time.sleep(.5)
    run("xdotool", "keyup", "ctrl+shift+k")


def check_picker(window):
    def size():
        geometry = run("xdotool", "getwindowgeometry", "--shell", window)
        return {key: int(value) for key, value in (line.split("=") for line in geometry.splitlines())}

    original = size()
    for cancel in (True, False):
        run("xdotool", "mousemove", "--window", window, "54", str(original["HEIGHT"] - 24), "click", "1")
        # The same window grows and the picker covers the native answer view.
        eventually(lambda: size()["HEIGHT"] > original["HEIGHT"])
        x, y = shows((28, 34, 45))  # Reasoning column
        run("xdotool", "mousemove", str(x + 54), str(y + 88), "click", "1")  # High
        assert "model" not in calls
        if cancel:
            run("xdotool", "key", "Escape")
        else:
            picker = size()
            run("xdotool", "mousemove", "--window", window, str(picker["WIDTH"] - 60), str(picker["HEIGHT"] - 31), "click", "1")
            eventually(lambda: "model" in calls)
        eventually(lambda: size() == original)
        shows(GREEN)
    assert calls.count("model") == 1


def launch(build):
    child = subprocess.Popen(["./voxpane"], start_new_session=True, env=dict(os.environ, VOXPANE_TEST_BUILD=str(build)))
    launchers.append(child)
    assert child.wait(timeout=20) == 0
    assert (install / "current/build").read_text().endswith(f"+{build}")


server = ThreadingHTTPServer(("127.0.0.1", 0), API)
key, cert = str(home / "key.pem"), str(home / "cert.pem")
run("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-addext", "basicConstraints=critical,CA:FALSE")
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
server.socket = context.wrap_socket(server.socket, server_side=True)
os.environ["SSL_CERT_FILE"] = cert
threading.Thread(target=server.serve_forever, daemon=True).start()
children, launchers = [], []
try:
    children += [subprocess.Popen(["openbox"]), subprocess.Popen(["stalonetray"])]
    run("pulseaudio", "--start", "--exit-idle-time=-1")
    run("pactl", "load-module", "module-null-sink", "sink_name=test")
    run("pactl", "load-module", "module-remap-source", "master=test.monitor", "source_name=mic")
    run("pactl", "set-default-source", "mic")
    tone = b"".join(struct.pack("<h", int(3000 * math.sin(i * math.pi / 20))) for i in range(40))
    (home / "input.raw").write_bytes(tone * 80000)
    children.append(subprocess.Popen(["pacat", "--device=test", "--latency-msec=50", "--channels=1", "--rate=16000", str(home / "input.raw")]))
    run("xset", "r", "off")
    launch(1)
    # The first launch asks for a link from Gatepane.
    run("xdotool", "search", "--sync", "--onlyvisible", "--name", "Settings$", "windowactivate", "--sync")
    time.sleep(2)
    run("xdotool", "type", f"https://localhost:{server.server_port}/app#test")
    run("xdotool", "key", "Return")
    eventually(lambda: "models" in calls)
    time.sleep(1)
    record()
    eventually(lambda: "clip" in calls)
    shows(GREEN)
    window = run("xdotool", "search", "--onlyvisible", "--name", "^Demo$").split()[0]
    run("xdotool", "windowactivate", "--sync", window)
    check_picker(window)
    x, y = shows(GREEN)
    # WebKit's play button sits just above the marker.
    run("xdotool", "mousemove", str(x + 20), str(y - 24), "click", "1")
    shows(PLAYING)
    run("xdotool", "click", "1")
    shows(GREEN)
    record()
    eventually(lambda: calls.count("clip") == 2)
    x, y = shows(BLUE)
    run("xdotool", "mousemove", str(x + 160), str(y - 96), "click", "1")
    # The VP8 test clip switches from blue to red after 600 ms.
    def red_frame():
        run("import", "-window", "root", str(home / "screen.png"))
        with Image.open(home / "screen.png") as screen:
            r, g, b = screen.convert("RGB").getpixel((x + 60, y - 120))
            return r > 200 and g < 40 and b < 40
    eventually(red_frame)
    assert (calls.count("create_session"), calls.count("voice_send")) == (1, 2), calls
    launch(2)
    print("PASS")
finally:
    for launcher in launchers:
        try:
            os.killpg(launcher.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    for child in reversed(children):
        child.terminate()
    subprocess.call(["pulseaudio", "-k"])
    server.shutdown()
