"""Starts Gatepane for the tests and talks to it like a program would.

Everything here uses Gatepane only from the outside, so the tests also fit another implementation.
`GATEPANE_BIN` names the program, which gets the path of its configuration and a folder with `packages` and `web`.
"""

import http.client
import json
import os
import pathlib
import shutil
import socket
import ssl
import subprocess
import time

from fake_key import FakeKey, encode

ROOT = pathlib.Path(__file__).resolve().parent.parent
BIN = os.environ.get("GATEPANE_BIN", str(ROOT / "bin" / "gatepane"))
AGENT_HOST = "gatepane.internal"
COOKIES = {False: "__Host-gatepane", True: "__Host-gatepane-management"}


def make_authority(folder: pathlib.Path, *more: str) -> dict[str, str]:
    """Creates a certificate authority like dev/run.sh, and gives its part of the configuration."""
    subprocess.run(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-noenc", "-days", "3650", "-subj", "/CN=Gatepane CA",
                    *(more or ("-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign")), "-keyout", str(folder / "ca.key"), "-out", str(folder / "ca.pem")], check=True, capture_output=True)
    return {"certificate": "ca.pem", "key": "ca.key"}


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def write_package(folder: pathlib.Path, package: dict):
    """Writes `service` and `actions` to their files. JSON is also YAML.

    As a shortcut, routes are a map here, and can contain a schema, which gets its own file."""
    files, count = {}, 0
    for name, action in package["actions"].items():
        if not isinstance(action["routes"], dict):
            files[name] = action
            continue
        files[name] = {**action, "routes": []}
        for route, content in action["routes"].items():
            content = {"route": route, **content}
            files[name]["routes"].append(content)
            for part in ("query", "body"):
                if isinstance(content.get(part), dict):
                    count += 1
                    files[f"schema-{count}.schema"] = content[part]
                    content[part] = f"schema-{count}.schema.yaml"
    files |= {f"{name}.schema": schema for name, schema in package.get("schemas", {}).items()}
    shutil.rmtree(folder, ignore_errors=True)
    (folder / "actions").mkdir(parents=True)
    for name, content in files.items():
        (folder / "actions" / f"{name}.yaml").write_text(json.dumps(content))
    (folder / "service.yaml").write_text(json.dumps(package["service"]))


class Answer:
    def __init__(self, status: int, headers: list[tuple[str, str]], body: bytes):
        self.status, self.headers, self.body = status, headers, body
        # Of the request, if it needs approval.
        self.id = ""

    def __getitem__(self, name: str) -> str | None:
        return next((v for n, v in self.headers if n.lower() == name.lower()), None)

    @property
    def json(self):
        return json.loads(self.body)

    @property
    def error(self) -> str | None:
        """Gatepane's own error, or None if the answer came from the service."""
        return self["Gatepane"]

    def __repr__(self):
        return f"{self.status} {self.error or ''} {self.body[:300]!r}"


class Gatepane:
    """One running Gatepane with its own folder and ports."""

    def __init__(self, folder: pathlib.Path, config: dict, packages: dict | None = None,
                 services: list[dict] | None = None, keys: dict[str, str] | None = None, https_port: int = 0):
        """`packages` come on top of the ones in the repository and in `tests/packages`, `services` are what admins saved before."""
        self.folder = folder
        self.https_port, self.other_port, self.web_port, self.metrics_port = https_port or free_port(), free_port(), free_port(), free_port()
        self.url = f"http://localhost:{self.web_port}"
        for sub in ("keys", "packages", "data"):
            (folder / sub).mkdir(exist_ok=True)
        for name, value in (keys or {}).items():
            (folder / "keys" / name).write_text(value + "\n")
        for source in (ROOT / "packages", ROOT / "tests" / "packages"):
            shutil.copytree(source, folder / "packages", dirs_exist_ok=True)
        for name, package in (packages or {}).items():
            write_package(folder / "packages" / name, package)
        (folder / "web").symlink_to(ROOT / "web")
        (folder / "data" / "services.json").write_text(json.dumps({"services": services or []}))
        config = {
            "public_url": self.url,
            "ca": make_authority(folder),
            "devboxes": {"alice": {"title": "Alice", "listen": f"127.0.0.1:{self.https_port}", "url": "https://code-alice.example"}, "bob": {"listen": f"127.0.0.1:{self.other_port}"}},
            "listen": {"web": f"lo:{self.web_port}", "metrics": f"lo:{self.metrics_port}"},
            "service_keys": {name: f"keys/{name}" for name in keys or {}},
            **config,
        }
        self.config_path = folder / "gatepane.yaml"
        self.config_path.write_text(json.dumps(config))
        self.log_path = folder / "log"
        self.process = None
        # The requests that needed approval, by their IDs.
        self.asked: dict[str, dict] = {}
        self.start()
        # Everybody's security key and the cookie of their login.
        self.keys: dict[str, FakeKey] = {}
        self.logins: dict[str, str] = {}
        self.join("management", self.link())
        for name in ("alice", "bob"):
            answer = self.admin("POST", f"/people/{name}/link", {})
            assert answer.status == 201, answer
            self.join(name, answer.json["url"])

    def start(self):
        with open(self.log_path, "ab") as log:
            self.process = subprocess.Popen([BIN, str(self.config_path), str(self.folder)], stderr=log, stdout=log)
        for _ in range(100):
            if self.process.poll() is not None:
                break
            try:
                if self.web("GET", "/health").status == 200:
                    return
            except OSError:
                time.sleep(0.05)
        raise RuntimeError("Gatepane didn't start:\n" + self.log())

    def stop(self):
        self.process.kill()
        self.process.wait()

    def log(self) -> str:
        return self.log_path.read_text()

    def link(self) -> str:
        """The link for the management, from the command on the server."""
        return subprocess.run([BIN, "link", str(self.config_path), str(self.folder)], check=True, capture_output=True, text=True).stdout.split()[0]

    # The ports for the AI's programs

    def tls_context(self) -> ssl.SSLContext:
        return ssl.create_default_context(cafile=str(self.folder / "ca.pem"))

    def connect(self, host: str = "api.invoices.example", devbox: str = "alice") -> ssl.SSLSocket:
        """Connects like a program for which the service's name leads to Gatepane."""
        return self.tls_context().wrap_socket(socket.create_connection(("127.0.0.1", self.https_port if devbox == "alice" else self.other_port), timeout=60), server_hostname=host)

    def raw(self, data: bytes, **where) -> Answer:
        """Sends exact bytes to a service and reads one answer."""
        with self.connect(**where) as s:
            s.sendall(data)
            return read_answer(s)

    def call(self, method: str, target: str, body: bytes | dict | None = None, headers: dict | None = None,
             host: str = "api.invoices.example", devbox: str = "alice") -> Answer:
        """A normal request to a service, as a program sends it."""
        again = {"method": method, "target": target, "body": body, "headers": headers, "host": host, "devbox": devbox}
        headers = dict(headers or {})
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers.setdefault("Content-Type", "application/json")
        c = http.client.HTTPSConnection(host, 443, timeout=60)
        c.sock = self.connect(host, devbox)
        try:
            c.request(method, target, body, headers)
            r = c.getresponse()
            answer = Answer(r.status, r.getheaders(), r.read())
            if answer.error == "approval_pending":
                answer.id = answer.json["id"]
                self.asked[answer.id] = again
            return answer
        finally:
            c.close()

    def wait(self, id: str) -> Answer:
        """Waits for the decision about a request."""
        return self.agent("GET", f"/wait/{id}")

    def result(self, id: str) -> Answer:
        """Waits for the decision and then does what the AI is told to: it sends the same request again."""
        self.wait(id)
        return self.call(**self.asked[id])

    def agent(self, method: str, path: str, body: bytes | None = None, devbox: str = "alice") -> Answer:
        """The AI's own endpoints."""
        return self.call(method, path, body, host=AGENT_HOST, devbox=devbox)

    # The website port

    def web(self, method: str, path: str, body: bytes | dict | None = None, headers: dict | None = None) -> Answer:
        headers = {"Host": f"localhost:{self.web_port}", **(headers or {})}
        if isinstance(body, dict):
            body = json.dumps(body).encode()
            headers.setdefault("Content-Type", "application/json")
        c = http.client.HTTPConnection("127.0.0.1", self.web_port, timeout=30)
        try:
            c.request(method, path, body, headers)
            r = c.getresponse()
            return Answer(r.status, r.getheaders(), r.read())
        finally:
            c.close()

    def post(self, path: str, body: dict) -> Answer:
        """Somebody on the website who isn't logged in."""
        return self.web("POST", path, body, {"Origin": self.url})

    def join(self, name: str, link: str, key: FakeKey | None = None) -> Answer:
        """Opens a link and registers a security key."""
        key = key or FakeKey(self.folder, self.url)
        token = link.split("#")[1]
        start = self.post("/api/link/start", {"link": token})
        assert start.status == 200 and start.json["account"] == name, start
        answer = self.post("/api/link", {"link": token, "name": f"{name}'s key", **key.create(start.json["challenge"])})
        assert answer.status == 200, answer
        self.keys[name], self.logins[name] = key, self.cookie_of(answer)
        return answer

    def cookie_of(self, answer: Answer) -> str:
        return answer["Set-Cookie"].split(";")[0]

    def login(self, key: FakeKey, **more) -> Answer:
        """Logs in with a security key. `more` changes what it signs."""
        return self.post("/api/login", key.sign(**{"challenge": self.post("/api/login/start", {}).json["challenge"], **more}))

    def person(self, method: str, path: str, body: dict | None = None, who: str = "alice", confirm: bool = True) -> Answer:
        """Somebody in the browser. If Gatepane asks for it, they touch their security key, and enter its PIN if it's needed."""
        headers = {"Cookie": self.logins[who]}
        data = None if body is None else json.dumps(body).encode()
        if method not in ("GET", "HEAD"):
            headers |= {"Origin": self.url, "Content-Type": "application/json"}
        answer = self.web(method, path, data, headers)
        if confirm and answer.error == "confirmation_needed":
            signed = self.keys[who].sign(answer.json["challenge"], pin=answer.json["pin"])
            answer = self.web(method, path, data, {**headers, "Gatepane-Confirmation": encode(json.dumps(signed).encode())})
        return answer

    def admin(self, method: str, path: str, body: dict | None = None, **more) -> Answer:
        """The management. `path` is below `/api/manage`."""
        return self.person(method, f"/api/manage{path}", body, who="management", **more)


def read_answer(s: socket.socket) -> Answer:
    r = http.client.HTTPResponse(s)
    r.begin()
    return Answer(r.status, r.getheaders(), r.read())
