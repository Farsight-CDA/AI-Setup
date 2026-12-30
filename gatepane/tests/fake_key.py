"""A security key in software, which answers like a YubiKey behind a browser."""

import base64
import hashlib
import json
import pathlib
import secrets
import subprocess

TOUCHED, PIN, WITH_KEY = 0x01, 0x04, 0x40


def encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class FakeKey:
    def __init__(self, folder: pathlib.Path, origin: str):
        self.origin, self.rp_id = origin, origin.split("://")[1].split(":")[0]
        self.raw_id = secrets.token_bytes(32)
        self.id = encode(self.raw_id)
        self.file = folder / f"key-{self.raw_id.hex()[:12]}.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", str(self.file)], check=True, capture_output=True)
        # The public key ends with its two coordinates.
        self.point = subprocess.run(["openssl", "pkey", "-in", str(self.file), "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout[-64:]

    def client(self, kind: str, challenge: str, **more) -> bytes:
        return json.dumps({"type": kind, "challenge": challenge, "origin": self.origin, "crossOrigin": False, **more}).encode()

    def auth(self, flags: int, rp_id: str | None = None) -> bytes:
        return hashlib.sha256((rp_id or self.rp_id).encode()).digest() + bytes([flags]) + bytes(4)

    def create(self, challenge: str, flags: int = TOUCHED | PIN | WITH_KEY, kind: str = "webauthn.create", **client) -> dict:
        key = b"\xa5\x01\x02\x03\x26\x20\x01\x21\x58\x20" + self.point[:32] + b"\x22\x58\x20" + self.point[32:]
        auth = self.auth(flags) + bytes(16) + len(self.raw_id).to_bytes(2, "big") + self.raw_id + key
        return {"client_data": encode(self.client(kind, challenge, **client)), "auth_data": encode(auth)}

    def sign(self, challenge: str, pin: bool = True, flags: int | None = None, rp_id: str | None = None, kind: str = "webauthn.get", **client) -> dict:
        """`pin` is whether the person entered it. Everything else is for attacks."""
        data = self.client(kind, challenge, **client)
        auth = self.auth(flags if flags is not None else TOUCHED | (PIN if pin else 0), rp_id)
        signature = subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(self.file)], input=auth + hashlib.sha256(data).digest(), check=True, capture_output=True).stdout
        return {"id": self.id, "client_data": encode(data), "auth_data": encode(auth), "signature": encode(signature)}
