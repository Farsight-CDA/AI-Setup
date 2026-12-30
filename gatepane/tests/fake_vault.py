"""Answers like Vaultwarden, as far as Gatepane uses it.

The tests change `items`, which are in plain text here and leave this server encrypted like Bitwarden does it.
"""

import base64
import functools
import hashlib
import hmac
import http.server
import json
import pathlib
import secrets
import ssl
import subprocess
import threading
import urllib.parse
import zlib

from fake_api import make_certificate

HOST = "vault.example"
EMAIL, PASSWORD, ROUNDS = "AI@example.com", "correct horse battery staple", 5_000
b64 = lambda data: base64.b64encode(data).decode()


def openssl(*args: str, data: bytes = b"") -> bytes:
    return subprocess.run(["openssl", *args], input=data, check=True, capture_output=True).stdout


@functools.cache
def encrypt(data: bytes, key: bytes) -> str:
    """Bitwarden's format 2: AES-256-CBC with HMAC-SHA256."""
    iv = secrets.token_bytes(16)
    text = openssl("enc", "-aes-256-cbc", "-K", key[:32].hex(), "-iv", iv.hex(), data=data)
    return f"2.{b64(iv)}|{b64(text)}|{b64(hmac.digest(key[32:], iv + text, 'sha256'))}"


class FakeVault:
    def __init__(self, folder: pathlib.Path):
        folder.mkdir()
        self.folder = folder
        self.items: list[dict] = []
        # What happens instead of an answer: "gone" hangs up, "refused" accepts no login anymore.
        self.behavior = ""
        self.calls: list[str] = []
        self.token = "first"
        master = hashlib.pbkdf2_hmac("sha256", PASSWORD.encode(), EMAIL.lower().encode(), ROUNDS)
        self.proof = b64(hashlib.pbkdf2_hmac("sha256", master, PASSWORD.encode(), 1))
        stretched = b"".join(hmac.digest(master, info + b"\x01", "sha256") for info in (b"enc", b"mac"))
        self.own_key, self.shared_key, self.item_key = (secrets.token_bytes(64) for _ in range(3))
        private = openssl("pkcs8", "-topk8", "-nocrypt", "-outform", "DER", data=openssl("genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"))
        (folder / "private.der").write_bytes(private)
        wrapped = openssl("pkeyutl", "-encrypt", "-inkey", str(folder / "private.der"), "-keyform", "DER", "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha1", data=self.shared_key)
        self.profile = {"key": encrypt(self.own_key, stretched), "privateKey": encrypt(private, self.own_key), "organizations": [{"id": "org", "key": f"4.{b64(wrapped)}"}]}
        (folder / "password").write_text(PASSWORD + "\n")
        self.ca, cert, key = make_certificate(folder, HOST)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        vault = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def answer(self, status, value):
                data = json.dumps(value).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                vault.calls.append(self.path)
                if vault.behavior == "gone":
                    return
                if vault.behavior == "refused" or self.headers["Authorization"] != f"Bearer {vault.token}":
                    return self.answer(401, {"error": "invalid_token"})
                if self.path == "/api/accounts/revision-date":
                    return self.answer(200, zlib.crc32(json.dumps(vault.items).encode()))
                self.answer(200, {"profile": vault.profile, "ciphers": [vault.sealed(item) for item in vault.items]})

            def do_POST(self):
                vault.calls.append(self.path)
                body = self.rfile.read(int(self.headers["Content-Length"])).decode()
                if vault.behavior == "gone":
                    return
                if self.path == "/identity/accounts/prelogin":
                    return self.answer(200, {"kdf": 0, "kdfIterations": ROUNDS})
                form = {name: values[0] for name, values in urllib.parse.parse_qs(body).items()}
                if vault.behavior == "refused" or (form["username"], form["password"]) != (EMAIL.lower(), vault.proof):
                    return self.answer(400, {"error": "invalid_grant"})
                self.answer(200, {"access_token": vault.token, "expires_in": 7200})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.socket = context.wrap_socket(self.server.socket, server_side=True)
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def source(self, **more) -> dict:
        """Its part of Gatepane's configuration. It needs `upstreams` as well."""
        return {"kind": "bitwarden", "server": f"https://{HOST}", "email": EMAIL, "password_file": str(self.folder / "password"), **more}

    @property
    def upstreams(self) -> dict:
        return {HOST: {"address": f"127.0.0.1:{self.port}", "ca": str(self.ca)}}

    def sealed(self, item: dict) -> dict:
        """Entries in a collection belong to the organization. Some have a key of their own, as in newer versions."""
        key = self.shared_key if item["collectionIds"] else self.own_key
        out = {"id": item["id"], "organizationId": "org" if item["collectionIds"] else None, "collectionIds": item["collectionIds"], "deletedDate": item.get("deletedDate"), "key": None}
        if item.get("own_key"):
            out["key"], key = encrypt(self.item_key, key), self.item_key

        def seal(value):
            if isinstance(value, dict):
                return {name: seal(v) for name, v in value.items()}
            return encrypt(value.encode(), key) if value else None

        fields = [{"name": seal(f["name"]), "value": seal(f["value"]), "type": 0} for f in item.get("fields", [])]
        return {**out, **{name: seal(item.get(name)) for name in ("name", "notes", "login", "sshKey")}, "fields": fields, **item.get("raw", {})}

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def login(id: str, name: str, password: str | None, collection="gate", notes=None) -> dict:
    return {"id": id, "name": name, "collectionIds": [collection] if collection else [], "notes": notes, "login": {"username": None, "password": password}}


def secret(id: str, name: str, notes=None, **fields) -> dict:
    """A secure note with custom fields and a key of its own."""
    return {"id": id, "name": name, "collectionIds": ["ai"], "notes": notes, "own_key": True, "fields": [{"name": n, "value": v} for n, v in fields.items()]}
