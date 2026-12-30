"""What Gatepane promises, tested from the outside. Run with `python3 -m unittest discover tests`."""

import concurrent.futures
import itertools
import json
import pathlib
import shutil
import tempfile
import time
import unittest
from urllib.parse import quote

from fake_api import FakeApi
from fake_vault import FakeVault, login, secret
from gatepane import API_TOKEN, Gatepane, free_port, read_answer

HOST = "api.invoices.example"
OPEN = "open.example"
KEY, OTHER_KEY = "secret-key-for-tests-0123456789", "another-key-for-tests-0123456789"
INVOICE = {
    "voucherDate": "2026-12-29", "address": {"name": "Beispiel GmbH"}, "totalNetAmount": 1200.5,
    "lineItems": [{"name": "Beratung", "quantity": 2, "netAmount": 600.25}],
}
FINALIZE = "/v1/invoices?finalize=true"
COUNTER = itertools.count(1)


ACTIONS = {
    "contacts.view": "allow", "invoices.view": "allow", "invoices.create_draft": "allow",
    "invoices.finalize": "approval", "files.upload": "approval", "search": "allow",
}
# One thing is denied, one needs approval, the rest is allowed.
OPEN_PACKAGE = {
    "service": {"description": "Everything", "hosts": {OPEN: {"header": "Authorization", "value": "Bearer {key}"}}},
    "actions": {
        "danger": {"text": "Do dangerous things", "routes": {"ANY /v1/danger": {"query": "none", "body": "any"}}},
        "delete": {"text": "Delete things", "routes": {"DELETE /v1/**": {"query": "none", "body": "any"}}},
        "raw": {"text": "Send anything", "routes": {"ANY /v1/raw": {"query": "any", "body": "any"}}},
        "all": {"text": "Do everything else", "routes": {"ANY /v1/**": {"query": "any", "body": "any"}}},
    },
}
KEYS = {"key": KEY, "other_key": OTHER_KEY}


def service(package: str, actions: dict, key="key") -> dict:
    return {"package": package, "key": key, "actions": actions}


SERVICES = [
    service("invoices", ACTIONS),
    service("open", {"raw": "approval", "all": "allow"}),
]


def configuration(api: FakeApi, **more) -> dict:
    upstream = {"address": f"127.0.0.1:{api.port}", "ca": str(api.ca)}
    return {
        "upstreams": {HOST: upstream, OPEN: upstream},
        **more,
    }


class Case(unittest.TestCase):
    more: dict = {}
    packages: dict = {"open": OPEN_PACKAGE}
    services: list[dict] = SERVICES

    @classmethod
    def setUpClass(cls):
        cls.folder = pathlib.Path(tempfile.mkdtemp(prefix="gatepane-test-"))
        cls.api = FakeApi(cls.folder, [KEY, OTHER_KEY])
        # The certificate is for one host, the second service uses its own.
        cls.gate = Gatepane(cls.folder, cls.configure(configuration(cls.api, **cls.more)), cls.packages, cls.services, KEYS)

    @classmethod
    def configure(cls, config: dict) -> dict:
        return config

    @classmethod
    def tearDownClass(cls):
        cls.gate.stop()
        cls.api.close()
        log = cls.gate.log()
        shutil.rmtree(cls.folder)
        for value in [API_TOKEN, *KEYS.values()]:
            assert value not in log, "a secret is in the log"

    def setUp(self):
        self.api.received.clear()
        self.assertIsNone(self.gate.process.poll(), "Gatepane crashed")

    def tearDown(self):
        self.assertIsNone(self.gate.process.poll(), "Gatepane crashed: " + self.gate.log()[-2000:])

    def ask(self, target=FINALIZE, body=None, **more) -> dict:
        """Sends a request that needs approval, by default a new one each time, and gives Gatepane's answer."""
        answer = self.gate.call("POST", target, body or {**INVOICE, "title": f"Rechnung {next(COUNTER)}"}, **more)
        self.assertEqual((answer.status, answer.error), (403, "approval_pending"), answer)
        self.assertEqual(self.api.received, [])
        return answer.json

    def refused(self, answer, status: int, error: str):
        self.assertEqual((answer.status, answer.error), (status, error), answer)
        self.assertEqual(self.api.received, [], "the service got something")


class Keys(Case):
    def test_key_is_added(self):
        answer = self.gate.call("GET", "/v1/contacts")
        self.assertEqual(answer.status, 200)
        self.assertIsNone(answer.error)
        self.assertEqual(dict(self.api.received[0]["headers"])["Authorization"], f"Bearer {KEY}")

    def test_own_credentials_are_removed(self):
        self.gate.call("GET", "/v1/contacts", headers={"authorization": "Bearer mine", "X-API-key": "mine", "Cookie": "mine=1", "Proxy-Thing": "mine"})
        headers = self.api.received[0]["headers"]
        self.assertEqual([v for n, v in headers if n.lower() == "authorization"], [f"Bearer {KEY}"])
        self.assertNotIn("mine", json.dumps([v for _, v in headers]))


class Login(Case):
    def test_only_the_group_gets_in(self):
        id = self.ask()["id"]
        for groups in ("", "staff", "gate-admins2", "Gate-Admins"):
            headers = {"Remote-User": "alice", "Remote-Groups": groups, "Origin": self.gate.url}
            for method, path, data in (("GET", "/", None), ("GET", "/api/me", None), ("GET", "/api/requests", None), ("GET", f"/api/requests/{id}", None),
                                       ("GET", "/api/events", None), ("POST", f"/api/requests/{id}/approve", {}), ("POST", f"/api/requests/{id}/deny", {})):
                with self.subTest(f"{groups} {method} {path}"):
                    self.assertEqual(self.gate.web(method, path, data, headers).error, "wrong_group")
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{id}/approve", {}, who="bob").status, 200)
        self.assertEqual(self.gate.result(id).status, 201)
        self.assertIn('"who":"bob"', self.gate.log())
        self.assertIn('"who":"127.0.0.1"', self.gate.log())


class Bypassing(Case):
    """None of these may reach the service."""

    def test_paths(self):
        for target in (
            "/v1/contacts/../invoices/r1", "/v1/contacts/%2e%2e/invoices/r1", "/v1/contacts/.%2E/invoices", "/v1/contacts/.",
            "/v1/contacts%2fc1", "/v1/contacts%2Fc1", "/v1/contacts%5cc1", "/v1/contacts\\c1", "//v1/contacts", "/v1//contacts",
            "/v1/contacts;a=b", "/v1/contacts%3Ba", "/v1/contacts/..;/invoices", "/v1/contacts%00", "/v1/contacts%0d%0aX:1",
            "/v1/contacts%252fc1", "/v1/contacts%", "/v1/contacts%zz", "/v1/contacts/%ff", "/v1/contacts#x", "/V1/contacts",
            "/v1/Contacts", "/v1/%43ontacts", "*", "v1/contacts", "https://api.invoices.example/v1/contacts",
        ):
            answer = self.gate.raw(f"GET {target} HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode())
            with self.subTest(target):
                self.refused(answer, 400, "ambiguous_request")

    def test_finalize_cant_hide_behind_a_draft(self):
        for query, status, error in (
            ("Finalize=true", 400, "ambiguous_request"), ("FINALIZE=true", 400, "ambiguous_request"),
            ("finalize=true&finalize=false", 400, "ambiguous_request"), ("finalize=false&%66inalize=true", 400, "ambiguous_request"),
            ("finalize=false", 403, "invalid_structure"), ("finalize", 403, "invalid_structure"), ("finalize=1", 403, "invalid_structure"),
            ("finalize=TRUE", 403, "invalid_structure"), ("finalize%20=true", 403, "invalid_structure"), ("finalize[]=true", 403, "invalid_structure"),
            ("finalize=true", 403, "approval_pending"), ("finalize=%74rue", 403, "approval_pending"), ("%66inalize=true", 403, "approval_pending"),
        ):
            with self.subTest(query):
                self.refused(self.gate.call("POST", f"/v1/invoices?{query}", INVOICE), status, error)


class Approval(Case):
    def state(self, id: str) -> str:
        return self.gate.admin("GET", f"/api/requests/{id}").json["state"]

    def test_approved_once_and_sent_unchanged(self):
        data = json.dumps(INVOICE, indent=3).encode()
        pending = self.gate.call("POST", FINALIZE, data, {"Content-Type": "application/json", "X-Extra": "1"})
        pending = {"id": pending.id}
        shown = self.gate.admin("GET", f"/api/requests/{pending['id']}").json
        self.assertEqual(shown["request"]["body"]["text"].encode(), data)
        self.assertEqual(shown["request"]["url"], f"https://{HOST}{FINALIZE}")
        self.assertIn("Beispiel GmbH", shown["summary"])
        self.assertIn("1200.5 EUR", shown["summary"])
        self.assertIn(["X-Extra", "1"], shown["request"]["headers"])

        with concurrent.futures.ThreadPoolExecutor(20) as pool:
            answers = list(pool.map(lambda _: self.gate.admin("POST", f"/api/requests/{pending['id']}/approve", {}).status, range(20)))
        self.assertEqual(sorted(answers), [200] + [409] * 19)
        result = self.gate.result(pending["id"])
        self.assertEqual((result.status, result["Gatepane-Request"], result.error), (201, pending["id"], None))
        self.assertEqual(result.json["status"], "open")
        time.sleep(0.5)
        self.assertEqual(len(self.api.received), 1)
        sent = self.api.received[0]
        self.assertEqual((sent["method"], sent["target"], sent["body"]), ("POST", FINALIZE, data))
        headers = dict(sent["headers"])
        self.assertEqual((headers["Authorization"], headers["X-Extra"]), (f"Bearer {KEY}", "1"))
        # Everything that's shown is sent, and nothing else apart from what the connection needs.
        self.assertEqual(sorted(set(headers) - {n for n, _ in shown["request"]["headers"]}), ["Authorization", "Connection", "Content-Length", "Host"])
        self.assertEqual(self.gate.result(pending["id"]).json, result.json)
        self.assertEqual(self.gate.admin("GET", f"/api/requests/{pending['id']}").json["state"], "answered")

    def test_denied(self):
        id = self.ask()["id"]
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{id}/deny", {"reason": "Falscher Kunde"}).json, {"state": "denied"})
        answer = self.gate.result(id)
        self.refused(answer, 403, "denied_by_user")
        self.assertIn("The user denied this: Falscher Kunde", answer.json["message"])
        self.assertEqual(self.gate.wait(id).json, {"decision": "denied", "message": answer.json["message"]})
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{id}/approve", {}).status, 409)
        id = self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{id}/deny", {})
        self.assertEqual(self.gate.result(id).json["message"], "The user denied this.")

    def test_token_cant_approve_but_deny(self):
        id = self.ask()["id"]
        answer = self.gate.token("POST", f"/api/requests/{id}/approve", {})
        self.assertEqual((answer.status, answer.error), (403, "website_login_required"))
        # Not even together with the header from the login, or with the website's address.
        both = {"Authorization": f"Bearer {API_TOKEN}", "Remote-User": "alice", "Remote-Groups": "gate-admins", "Origin": self.gate.url}
        self.assertEqual(self.gate.web("POST", f"/api/requests/{id}/approve", {}, both).status, 403)
        self.assertEqual(self.state(id), "waiting")
        self.assertEqual(self.gate.token("POST", f"/api/requests/{id}/deny", {}).status, 200)

    def test_other_websites_cant_approve(self):
        id = self.ask()["id"]
        path = f"/api/requests/{id}/approve"
        user = {"Remote-User": "alice", "Remote-Groups": "gate-admins"}
        for headers in (user, {**user, "Origin": "https://evil.example"}, {**user, "Origin": "null"}, {**user, "Origin": self.gate.url + ".evil.example"}):
            self.assertEqual(self.gate.web("POST", path, {}, headers).status, 403, headers)
        good = {**user, "Origin": self.gate.url}
        self.assertEqual(self.gate.web("POST", path, b"{}", {**good, "Content-Type": "text/plain"}).status, 415)
        self.assertEqual(self.gate.web("POST", path, b"", good).status, 415)
        self.assertEqual(self.gate.web("GET", path, headers=user).status, 405)
        self.assertEqual(self.gate.web("POST", path, {}, {**good, "Host": "evil.example"}).status, 403)
        self.assertEqual(self.gate.web("GET", "/api/requests", headers={**user, "Host": "evil.example"}).status, 403)
        self.assertEqual(self.state(id), "waiting")


class Packages(Case):
    """The package of Lexware. `service_unreachable` means that a request would have been sent."""

    services = [service("lexware", {"documents.view": "allow", "documents.draft": "allow", "invoices.finalize": "approval", "receipts.upload": "allow"})]

    @classmethod
    def configure(cls, config: dict) -> dict:
        upstream = config["upstreams"][HOST]
        nowhere = {**upstream, "address": f"127.0.0.1:{free_port()}"}
        return {**config, "upstreams": {HOST: upstream, "api.lexware.io": nowhere}}

    def test_lexware(self):
        SENT, invoice = "service_unreachable", {"address": {"name": "Beispiel GmbH"}}
        for method, target, body, expected in (
            ("GET", "/v1/invoices/1", None, SENT), ("GET", "/v1/invoices/1/file", None, SENT), ("GET", "/v1/contacts", None, "denied_by_rule"),
            ("POST", "/v1/invoices", invoice, SENT), ("POST", "/v1/delivery-notes?precedingSalesVoucherId=1", invoice, SENT), ("POST", "/v1/quotations?precedingSalesVoucherId=1", invoice, "invalid_structure"),
            ("POST", "/v1/dunnings?precedingSalesVoucherId=1", invoice, SENT), ("POST", "/v1/dunnings", invoice, "invalid_structure"),
            ("POST", "/v1/invoices?finalize=true", invoice, "approval_pending"), ("POST", "/v1/invoices?precedingSalesVoucherId=1&finalize=true", invoice, "approval_pending"),
            ("POST", "/v1/invoices?finalize=TRUE", invoice, "invalid_structure"), ("POST", "/v1/invoices?Finalize=true", invoice, "ambiguous_request"),
            ("POST", "/v1/quotations?finalize=true", invoice, "denied_by_rule"), ("POST", "/v1/dunnings?finalize=true", invoice, "invalid_structure"),
            ("DELETE", "/v1/articles/1", None, "denied_by_rule"), ("POST", "/v1/event-subscriptions", {}, "denied_by_rule"),
        ):
            with self.subTest(f"{method} {target}"):
                self.assertEqual(self.gate.call(method, target, body, host="api.lexware.io").error, expected)


class Management(Case):
    """Admins change services while Gatepane runs."""

    services: list[dict] = []

    def setUp(self):
        super().setUp()
        for s in self.gate.admin("GET", "/api/services").json["services"]:
            self.assertEqual(self.gate.admin("DELETE", f"/api/services/{s['id']}").status, 204)
        self.current = service("invoices", ACTIONS)
        self.assertEqual(self.gate.admin("POST", "/api/services", self.current).status, 201)

    def put(self, status=200, id="invoices", **more):
        body = {**self.current, **more}
        answer = self.gate.admin("PUT", f"/api/services/{id}", body)
        self.assertEqual(answer.status, status, answer)
        if status == 200:
            self.current = body
        return answer

    def saved(self) -> list[dict]:
        return json.loads((self.folder / "data" / "services.json").read_text())["services"]

    def test_adding_and_removing(self):
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)
        self.assertEqual([s["name"] for s in self.gate.agent("GET", "/services").json["services"]], ["invoices"])
        self.put(key="other_key")
        self.api.received.clear()
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)
        self.assertEqual(dict(self.api.received[0]["headers"])["Authorization"], f"Bearer {OTHER_KEY}")
        with self.gate.connect() as open_before:
            self.assertEqual(self.gate.admin("DELETE", "/api/services/invoices").status, 204)
            self.api.received.clear()
            open_before.sendall(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode())
            self.refused(read_answer(open_before), 403, "denied_by_rule")
        self.assertEqual(self.gate.agent("GET", "/services").json["services"], [])
        self.assertEqual(self.gate.admin("DELETE", "/api/services/invoices").status, 404)
        self.assertEqual(self.saved(), [])


class Secrets(Case):
    """Secrets that the AI may read itself, after a person approved them."""

    more = {"login": {"header": "Remote-User", "admin_group": "gate-admins", "approver_group": "staff"}}

    @classmethod
    def configure(cls, config: dict) -> dict:
        cls.vault = FakeVault(cls.folder / "vault")
        return {**config, "upstreams": {**config["upstreams"], **cls.vault.upstreams}, "ai_secrets": {"vault": cls.vault.source()}}

    @classmethod
    def tearDownClass(cls):
        super().tearDownClass()
        cls.vault.close()

    def setUp(self):
        super().setUp()
        key = {"id": "s-3", "name": "Tunnel / Key", "collectionIds": ["ai"], "notes": None, "sshKey": {"privateKey": "-----BEGIN-----\nabc\n-----END-----\n", "publicKey": "ssh-ed25519 AAAA", "keyFingerprint": "x"}}
        self.vault.items = [login("s-1", "PostgreSQL Reader", "pass word", "ai"), secret("s-2", "Schlüssel ", "a note", PrivateKey="0xabc", Empty=""), key]
        self.vault.items[0]["login"]["username"] = "reader"
        for s in self.gate.admin("GET", "/api/secrets").json["secrets"]:
            if s["allowed"]:
                self.assertEqual(self.gate.admin("DELETE", f"/api/secrets/{s['source']}/{s['entry']}").status, 204)

    def read(self, name="PostgreSQL Reader", field="password"):
        return self.gate.agent("GET", f"/secrets/{quote(name, safe='')}/{quote(field, safe='')}")

    def pending(self, **more) -> str:
        answer = self.read(**more)
        self.assertEqual((answer.status, answer.error), (403, "approval_pending"), answer)
        return answer.id

    def approve(self, id: str, span: str | None = "hour", status=200, groups="gate-admins"):
        answer = self.gate.web("POST", f"/api/requests/{id}/approve", {"for": span} if span else {}, {"Remote-User": "alice", "Remote-Groups": groups, "Origin": self.gate.url})
        self.assertEqual(answer.status, status, answer)
        return answer

    def test_approval(self):
        id = self.pending()
        self.assertEqual(self.pending(field="username"), id)
        self.gate.agent("POST", f"/requests/{id}/note", b"To look something up")
        shown = self.gate.admin("GET", f"/api/requests/{id}")
        self.assertEqual((shown.json["summary"], shown.json["service_title"], shown.json["note"]), ("Use the secret “PostgreSQL Reader”", "vault", "To look something up"))
        self.assertEqual((shown.json["request"], shown.json["secret"]), (None, {"name": "PostgreSQL Reader", "fields": ["username", "password"], "asked": ["password", "username"]}))
        self.assertNotIn(b"pass word", shown.body)
        for wrong in (None, "", "forever", "Always"):
            self.approve(id, wrong, 400)
        self.assertEqual(self.approve(id).json, {"state": "granted"})
        self.assertEqual(self.gate.wait(id).json, {"decision": "approved", "message": "Run the same command again."})
        answer = self.read()
        self.assertEqual((answer.status, answer.body, answer.error), (200, b"pass word", None))
        self.assertEqual(self.read(field="username").body, b"reader")
        self.approve(id, status=409)
        # One approval is for one secret.
        self.pending(name="Schlüssel", field="notes")


if __name__ == "__main__":
    unittest.main()
