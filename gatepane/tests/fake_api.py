"""An invented invoicing service over TLS, for the tests. Its package is in `tests/packages`.

It only accepts its own keys and remembers every request it gets, also the refused ones. The tests read
them through `received`, never over the network.
"""

import http.server
import json
import pathlib
import socket
import ssl
import subprocess
import threading
import time
import urllib.parse

HOST = "api.invoices.example"

CONTACTS = [
    {"id": "c1", "name": "Beispiel GmbH", "city": "Hamburg"},
    {"id": "c2", "name": "Muster AG", "city": "Berlin"},
]


def make_certificate(folder: pathlib.Path, host: str = HOST) -> tuple[pathlib.Path, pathlib.Path, pathlib.Path]:
    """Creates a CA and a certificate for `host`, and gives CA, certificate and key."""
    ca, ca_key, cert, key = (folder / name for name in ("api-ca.pem", "api-ca.key", "api.pem", "api.key"))
    if cert.exists():
        return ca, cert, key
    curve = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "3650"]

    def run(*args):
        subprocess.run(["openssl", *args], check=True, capture_output=True)

    run("req", "-x509", *curve, "-subj", "/CN=Fake API CA", "-keyout", str(ca_key), "-out", str(ca),
        "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    run("req", "-x509", *curve, "-CA", str(ca), "-CAkey", str(ca_key), "-subj", f"/CN={host}",
        "-keyout", str(key), "-out", str(cert), "-addext", f"subjectAltName=DNS:{host}",
        "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "extendedKeyUsage=serverAuth",
        "-addext", "keyUsage=critical,digitalSignature")
    return ca, cert, key


class FakeApi:
    def __init__(self, folder: pathlib.Path, keys: list[str], port: int = 0):
        self.keys = keys
        self.received: list[dict] = []
        self.invoices: list[dict] = [{"id": "r1", "address": {"name": "Beispiel GmbH"}, "status": "open"}]
        # What happens instead of an answer: "drop" hangs up after reading, "slow" waits first.
        self.behavior = ""
        self.ca, cert, private = make_certificate(folder)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, private)
        api = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_):
                pass

            def handle(self):
                try:
                    super().handle()
                except (ConnectionError, ssl.SSLError):
                    pass

            def do_ANY(self):
                body = self.read_body()
                entry = {"method": self.command, "target": self.path, "headers": self.headers.items(), "body": body}
                api.received.append(entry)
                if api.behavior == "drop":
                    self.connection.shutdown(socket.SHUT_RDWR)
                    self.close_connection = True
                    return
                if api.behavior == "slow":
                    time.sleep(2)
                self.answer(body)

            do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = do_PATCH = do_ANY

            def read_body(self) -> bytes:
                if self.headers.get("Transfer-Encoding") == "chunked":
                    out = b""
                    while size := int(self.rfile.readline(), 16):
                        out += self.rfile.read(size)
                        self.rfile.readline()
                    self.rfile.readline()
                    return out
                return self.rfile.read(int(self.headers.get("Content-Length", 0)))

            def send(self, status: int, value, content_type="application/json"):
                data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)

            def send_stream(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                for i in range(5):
                    self.wfile.write(b"8\r\npart %02d\n\r\n" % i)
                    self.wfile.flush()
                    time.sleep(0.05)
                self.wfile.write(b"0\r\n\r\n")

            def answer(self, body: bytes):
                if self.headers.get("Authorization") not in [f"Bearer {key}" for key in api.keys]:
                    return self.send(401, {"error": "invalid key"})
                url = urllib.parse.urlsplit(self.path)
                query = dict(urllib.parse.parse_qsl(url.query))
                parts = url.path.strip("/").split("/")
                if parts == ["v1", "contacts"]:
                    name = query.get("name", "").lower()
                    return self.send(200, {"contacts": [c for c in CONTACTS if name in c["name"].lower()]})
                if parts[:2] == ["v1", "contacts"]:
                    found = [c for c in CONTACTS if c["id"] == parts[2]]
                    return self.send(200, found[0]) if found else self.send(404, {"error": "no such contact"})
                if parts == ["v1", "invoices"] and self.command == "POST":
                    status = "open" if query.get("finalize") == "true" else "draft"
                    invoice = {"id": f"r{len(api.invoices) + 1}", **json.loads(body), "status": status}
                    api.invoices.append(invoice)
                    return self.send(201, invoice)
                if parts == ["v1", "invoices"]:
                    return self.send(200, {"invoices": api.invoices})
                if parts[:2] == ["v1", "invoices"] and self.command == "DELETE":
                    api.invoices = [i for i in api.invoices if i["id"] != parts[2]]
                    return self.send(200, {"deleted": parts[2]})
                if parts[:2] == ["v1", "invoices"]:
                    found = [i for i in api.invoices if i["id"] == parts[2]]
                    return self.send(200, found[0]) if found else self.send(404, {"error": "no such invoice"})
                if parts == ["v1", "stream"]:
                    return self.send_stream()
                if parts == ["v1", "large"]:
                    return self.send(200, b"x" * int(query["size"]), "application/octet-stream")
                self.send(200, {"ok": True, "size": len(body)})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True, do_handshake_on_connect=False)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()
