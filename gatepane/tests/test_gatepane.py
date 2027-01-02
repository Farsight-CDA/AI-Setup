"""What Gatepane promises, tested from the outside. Run with `python3 -m unittest discover tests`."""

import concurrent.futures
import itertools
import json
import pathlib
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import quote

from fake_api import FakeApi
from fake_vault import FakeVault, login, secret
from fake_key import FakeKey, encode
from gatepane import BIN, Gatepane, free_port, read_answer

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
    "invoices.finalize": "approval", "files.upload": "yubikey", "search": "allow",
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
KEYS = {"invoices": KEY, "open": OTHER_KEY}


def service(package: str, actions: dict) -> dict:
    return {"package": package, "actions": actions}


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
    services: list[dict] | None = SERVICES
    keys = KEYS

    @classmethod
    def setUpClass(cls):
        cls.folder = pathlib.Path(tempfile.mkdtemp(prefix="gatepane-test-"))
        cls.api = FakeApi(cls.folder, [KEY, OTHER_KEY])
        # The certificate is for one host, the second service uses its own.
        cls.gate = Gatepane(cls.folder, cls.configure(configuration(cls.api, **cls.more)), cls.packages, cls.services, cls.keys)

    @classmethod
    def configure(cls, config: dict) -> dict:
        return config

    @classmethod
    def tearDownClass(cls):
        cls.gate.stop()
        cls.api.close()
        log = cls.gate.log()
        shutil.rmtree(cls.folder)
        for value in [*KEYS.values(), *(login.split("=")[1] for login in cls.gate.logins.values())]:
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
    def test_nothing_without_a_login(self):
        id = self.ask()["id"]
        good = {"Origin": self.gate.url}
        management, bob = self.gate.logins["management"], self.gate.logins["bob"]
        token = self.gate.logins["alice"].split("=")[1]
        for headers in ({}, {"Cookie": "__Host-gatepane=x"}, {"Cookie": management}, {"Cookie": f"__Host-gatepane-management={token}"}, {"Authorization": "Bearer x"},
                        {"Authorization": f"Bearer {management.split('=')[1]}"}, {"Remote-User": "alice", "Remote-Groups": "admins"}):
            for method, path, data in (("GET", "/api/me", None), ("GET", "/api/requests", None), ("GET", f"/api/requests/{id}", None), ("GET", "/api/events", None), ("GET", "/api/grants", None),
                                       ("GET", "/api/keys", None), ("POST", f"/api/requests/{id}/approve", {}), ("POST", f"/api/requests/{id}/deny", {}), ("POST", "/api/keys/start", {})):
                with self.subTest(f"{headers} {method} {path}"):
                    self.assertEqual(self.gate.web(method, path, data, {**good, **headers}).error, "login_required")
        for headers in ({"Cookie": self.gate.logins["alice"]}, {"Cookie": f"__Host-gatepane-management={token}"}, {"Authorization": f"Bearer {token}"}):
            for method, path, data in (("GET", "/services", None), ("GET", "/people", None), ("PUT", "/secrets", {"secrets": []}), ("POST", "/people/bob/link", {})):
                self.assertEqual(self.gate.web(method, f"/api/manage{path}", data, {**good, **headers}).error, "login_required")
        # Somebody else doesn't even get to know that the request exists.
        self.assertEqual(self.gate.person("GET", "/api/requests", who="bob").json["requests"], [])
        for method, path in (("GET", ""), ("GET", "/body"), ("POST", "/approve"), ("POST", "/deny")):
            self.assertEqual(self.gate.person(method, f"/api/requests/{id}{path}", {} if method == "POST" else None, who="bob").status, 404)
        self.assertEqual(self.gate.person("GET", f"/api/requests/{id}").json["state"], "waiting")

    def test_wrong_signatures(self):
        key = self.gate.keys["alice"]
        self.assertEqual(self.gate.login(key).json["account"], "alice")
        for name, more in {"without the PIN": {"pin": False}, "without a touch": {"flags": 4}, "another website": {"origin": "https://evil.example"}, "another name": {"rp_id": "evil.example"},
                           "another kind": {"kind": "webauthn.create"}, "in a frame": {"crossOrigin": True}, "another challenge": {"challenge": "AAAA"}}.items():
            with self.subTest(name):
                self.assertEqual(self.gate.login(key, **more).status, 400)
        self.assertEqual(self.gate.login(FakeKey(self.folder, self.gate.url)).status, 400)
        challenge = self.gate.post("/api/login/start", {}).json["challenge"]
        signed = key.sign(challenge)
        self.assertEqual(self.gate.post("/api/login", {**signed, "signature": signed["signature"] + "AAAA"}).status, 400)
        self.assertEqual(self.gate.post("/api/login", {**signed, "id": self.gate.keys["bob"].id}).status, 400)
        self.assertEqual(self.gate.post("/api/login", signed).status, 200)
        self.assertEqual(self.gate.post("/api/login", signed).status, 400, "a signature works twice")

    def test_apps_get_a_token(self):
        challenge = self.gate.post("/api/login/start", {}).json["challenge"]
        answer = self.gate.web("POST", "/api/login", {**self.gate.keys["alice"].sign(challenge), "app": True})
        self.assertIsNone(answer["Set-Cookie"])
        headers = {"Authorization": f"Bearer {answer.json['token']}"}
        id = self.ask()["id"]
        self.assertEqual(self.gate.web("POST", f"/api/requests/{id}/approve", {}, headers).status, 200)
        self.assertEqual(self.gate.web("POST", "/api/logout", {}, headers).status, 204)
        self.assertEqual(self.gate.web("GET", "/api/me", headers=headers).status, 401)

    def test_keys_and_links(self):
        first, second = self.gate.keys["bob"], FakeKey(self.folder, self.gate.url)
        challenge = self.gate.person("POST", "/api/keys/start", {}, who="bob").json["challenge"]
        body = {"name": "Backup", **second.create(challenge)}
        self.assertEqual(self.gate.person("POST", "/api/keys", body, who="alice").status, 400)
        self.assertEqual(self.gate.person("POST", "/api/keys", body, who="bob").status, 204)
        self.assertEqual([k["name"] for k in self.gate.person("GET", "/api/keys", who="bob").json["keys"]], ["bob's key", "Backup"])
        other = self.gate.cookie_of(self.gate.login(second))
        self.assertEqual(self.gate.person("DELETE", f"/api/keys/{second.id}", {}, who="bob").status, 204)
        self.assertEqual(self.gate.web("GET", "/api/me", headers={"Cookie": other}).status, 401)
        self.assertEqual(self.gate.person("DELETE", f"/api/keys/{first.id}", {}, who="bob").status, 400, "the last key can't go")

        # A new link ends everything from before, works once and survives a restart.
        old = self.gate.admin("POST", "/people/bob/link", {}).json["url"]
        self.assertEqual(self.gate.login(first).status, 400)
        self.assertEqual(self.gate.person("GET", "/api/me", who="bob").status, 401)
        link = self.gate.admin("POST", "/people/bob/link", {}).json["url"]
        self.assertEqual(self.gate.post("/api/link/start", {"link": old.split("#")[1]}).status, 400)
        self.gate.stop()
        self.gate.start()
        self.assertEqual(self.gate.person("GET", "/api/me").json["account"], "alice")
        self.gate.join("bob", link)
        self.assertEqual(self.gate.post("/api/link/start", {"link": link.split("#")[1]}).status, 400)
        self.assertNotIn(link.split("#")[1], (self.folder / "data" / "people.json").read_text())

        # Only the server command can issue a management recovery link. Backup keys still work.
        before = self.gate.keys["management"]
        self.assertEqual(self.gate.admin("POST", "/people/management/link", {}).status, 400)
        self.assertEqual({p["id"] for p in self.gate.admin("GET", "/people").json["people"]}, {"alice", "bob"})
        link = self.gate.link()
        self.gate.join("management", link)
        self.assertEqual(self.gate.post("/api/link/start", {"link": link.split("#")[1]}).status, 400)
        self.assertEqual(self.gate.login(before).json["management"], True)

    def test_old_management_invitation_is_ignored(self):
        self.gate.stop()
        token = self.gate.link().split("#")[1]
        # Simulate the legacy invitation field, with no server-issued recovery link left.
        saved = self.folder / "data" / "people.json"
        recovery = saved.with_name("management_link.json")
        people = json.loads(saved.read_text())
        people["management"]["link"] = json.loads(recovery.read_text())
        saved.write_text(json.dumps(people))
        recovery.unlink()
        self.gate.start()
        self.assertEqual(self.gate.post("/api/link/start", {"link": token}).status, 400)
        self.assertEqual(self.gate.admin("GET", "/keys").status, 200)

    def test_code_for_an_app(self):
        def code() -> str:
            made = self.gate.person("POST", "/api/app", {})
            self.assertEqual((made.status, made.json["expires_in"]), (200, 300), made)
            url, _, code = made.json["link"].partition("#")
            self.assertEqual(url, f"{self.gate.url}/app")
            return code
        use = lambda code: self.gate.post("/api/login/code", {"code": code})
        self.assertEqual(self.gate.admin("POST", "/app", {}).status, 404)
        first = code()
        login = use(first)
        self.assertEqual((login.status, login.json["account"], login.json["management"]), (200, "alice", False), login)
        self.assertIsNone(login["Set-Cookie"])
        me = self.gate.web("GET", "/api/me", headers={"Authorization": f"Bearer {login.json['token']}"})
        self.assertEqual(me.json["account"], "alice")
        for wrong in (first, "", "x" * 43):
            self.refused(use(wrong), 400, "refused")
        self.assertNotIn(first, self.gate.log())
        # It ends with the login that made it.
        late = code()
        self.assertEqual(self.gate.person("POST", "/api/logout", {}).status, 204)
        self.refused(use(late), 400, "refused")
        self.gate.logins["alice"] = self.gate.cookie_of(self.gate.login(self.gate.keys["alice"]))


class Helper(Case):
    def test_code_for_an_app(self):
        def helper(body: dict, answers: list, devbox="alice"):
            wanted = self.gate.agent("GET", "/helper", devbox=devbox)
            answers += [wanted, self.gate.agent("POST", f"/helper/{wanted.json['id']}", json.dumps(body).encode(), devbox=devbox)]
        for code, status in (("Ab-_123456789", 204), ("x/../../evil#", 400), ("", 400)):
            with self.subTest(code):
                answers: list = []
                thread = threading.Thread(target=helper, args=({"code": code, "expires_in": 300}, answers))
                thread.start()
                if status == 204:
                    self.assertEqual(self.gate.person("POST", "/api/connect", {}).json, {"url": "https://code-alice.example", "code": code, "expires_in": 300})
                else:
                    # Nobody else can answer it, and a wrong code doesn't get through.
                    asking = threading.Thread(target=self.gate.person, args=("POST", "/api/connect", {}))
                    asking.start()
                    thread.join()
                    self.assertEqual(self.gate.agent("POST", f"/helper/{answers[0].json['id']}", b'{"code": "Ab-_123456789"}', devbox="bob").status, 404)
                    self.assertEqual(self.gate.agent("POST", f"/helper/{answers[0].json['id']}", b'{"code": "Ab-_123456789"}').status, 204)
                    asking.join()
                thread.join()
                self.assertEqual(answers[1].status, status, answers[1])
        self.assertNotIn("Ab-_123456789", self.gate.log())

    def test_conversation_of_a_request(self):
        def helper(session: str):
            wanted = self.gate.agent("GET", "/helper").json
            self.assertGreater(wanted["port"], 0)
            self.assertEqual(self.gate.agent("POST", f"/helper/{wanted['id']}", json.dumps({"session": session}).encode()).status, 204)

        def ask(session: str) -> dict:
            thread = threading.Thread(target=helper, args=(session,))
            thread.start()
            time.sleep(0.3)
            id = self.ask(body={**INVOICE, "title": "Always the same"})["id"]
            thread.join()
            return self.gate.person("GET", f"/api/requests/{id}").json
        first = ask("ses_one")
        self.assertEqual(first["session"], "ses_one")
        self.assertEqual(ask("")["session"], "ses_one")
        again = ask("ses_two")
        self.assertEqual((again["id"], again["session"]), (first["id"], "ses_two"), "the conversation that asked last")
        self.assertEqual(self.gate.person("POST", "/api/connect", {}, who="bob").error, "no_address")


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
        return self.gate.person("GET", f"/api/requests/{id}").json["state"]

    def test_approved_once_and_sent_unchanged(self):
        data = json.dumps(INVOICE, indent=3).encode()
        pending = self.gate.call("POST", FINALIZE, data, {"Content-Type": "application/json", "X-Extra": "1"})
        pending = {"id": pending.id}
        shown = self.gate.person("GET", f"/api/requests/{pending['id']}").json
        self.assertEqual(shown["request"]["body"]["text"].encode(), data)
        self.assertEqual(shown["request"]["url"], f"https://{HOST}{FINALIZE}")
        self.assertIn("Beispiel GmbH", shown["summary"])
        self.assertIn("1200.5 EUR", shown["summary"])
        self.assertIn(["X-Extra", "1"], shown["request"]["headers"])

        with concurrent.futures.ThreadPoolExecutor(20) as pool:
            answers = list(pool.map(lambda _: self.gate.person("POST", f"/api/requests/{pending['id']}/approve", {}).status, range(20)))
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
        self.assertEqual(self.gate.person("GET", f"/api/requests/{pending['id']}").json["state"], "answered")

    def test_denied(self):
        id = self.ask()["id"]
        self.assertEqual(self.gate.person("POST", f"/api/requests/{id}/deny", {}).json, {"state": "denied"})
        answer = self.gate.result(id)
        self.refused(answer, 403, "denied_by_user")
        self.assertEqual(answer.json["message"], "The user denied this.")
        self.assertEqual(self.gate.wait(id).json, {"decision": "denied", "message": answer.json["message"]})
        self.assertEqual(self.gate.person("POST", f"/api/requests/{id}/approve", {}).status, 409)

    def test_security_key_signs_exactly_this(self):
        def upload(name: str) -> str:
            data = f'--x\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\nContent-Type: application/pdf\r\n\r\n%PDF\r\n--x\r\nContent-Disposition: form-data; name="type"\r\n\r\nreceipt\r\n--x--\r\n'
            answer = self.gate.call("POST", "/v1/files", data.encode(), {"Content-Type": "multipart/form-data; boundary=x"})
            self.assertEqual(answer.error, "approval_pending", answer)
            return answer.id
        one, two = upload("one.pdf"), upload("two.pdf")
        self.assertTrue(self.gate.person("GET", f"/api/requests/{one}").json["strict"])
        needed = self.gate.person("POST", f"/api/requests/{one}/approve", {}, confirm=False)
        self.assertEqual((needed.error, needed.json["keys"]), ("confirmation_needed", [self.gate.keys["alice"].id]))
        headers = {"Cookie": self.gate.logins["alice"], "Origin": self.gate.url}

        def send(id: str, body: dict, signed: dict):
            return self.gate.web("POST", f"/api/requests/{id}/approve", body, {**headers, "Gatepane-Confirmation": encode(json.dumps(signed).encode())}).status
        signed = self.gate.keys["alice"].sign(needed.json["challenge"], pin=False)
        self.assertEqual(send(two, {}, signed), 400)
        self.assertEqual(send(one, {"for": "day"}, signed), 400)
        self.assertEqual(send(one, {}, self.gate.keys["bob"].sign(needed.json["challenge"])), 400)
        self.assertEqual(send(one, {}, self.gate.keys["alice"].sign(self.gate.post("/api/login/start", {}).json["challenge"])), 400)
        self.assertEqual((self.state(one), self.state(two)), ("waiting", "waiting"))
        # A signed approval can't be used as a login either.
        self.assertEqual(self.gate.post("/api/login", self.gate.keys["alice"].sign(needed.json["challenge"])).status, 400)
        self.assertEqual(send(one, {}, signed), 200)
        self.assertEqual(self.state(two), "waiting")

    def test_other_websites_cant_approve(self):
        id = self.ask()["id"]
        path = f"/api/requests/{id}/approve"
        user = {"Cookie": self.gate.logins["alice"]}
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

    keys = {"lexware": KEY}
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
    """The management changes only permissions while Gatepane runs."""

    def setUp(self):
        super().setUp()
        self.put(actions=ACTIONS)

    def put(self, status=200, id="invoices", **more):
        answer = self.gate.admin("PUT", f"/services/{id}", more)
        self.assertEqual(answer.status, status, answer)
        return answer

    def saved(self) -> list[dict]:
        return json.loads((self.folder / "data" / "services.json").read_text())["services"]

    def test_changes_cancel_waiting_requests(self):
        body = {**INVOICE, "title": "Waiting"}
        other = self.ask("/v1/raw", host=OPEN)["id"]
        yubikey, deny = {**ACTIONS, "invoices.finalize": "yubikey"}, {**ACTIONS, "invoices.finalize": "deny"}
        # Any change counts, even one that has nothing to do with the request.
        for change in ({"actions": yubikey}, {"actions": ACTIONS}, {"actions": {**ACTIONS, "search": "deny"}}, {"actions": deny}):
            with self.subTest(change):
                id = self.ask(body=body)["id"]
                self.put(**change)
                self.assertEqual(self.gate.wait(id).json["decision"], "cancelled")
                self.assertEqual(self.gate.person("POST", f"/api/requests/{id}/approve", {}).status, 409)
                again = self.gate.call("POST", FINALIZE, body)
                if change.get("actions") is deny:
                    self.refused(again, 403, "denied_by_rule")
                    continue
                self.refused(again, 403, "approval_pending")
                self.assertNotEqual(again.id, id)
                self.assertEqual(self.gate.person("GET", f"/api/requests/{again.id}").json["strict"], change.get("actions") is yubikey)
        self.assertEqual(self.gate.person("GET", f"/api/requests/{other}").json["state"], "waiting", "another service")

        self.put(actions=ACTIONS)
        id = self.ask(body=body)["id"]
        self.put(actions={})
        self.assertEqual(self.gate.wait(id).json["decision"], "cancelled")
        self.assertEqual(self.api.received, [])

    def test_change_while_a_request_arrives(self):
        data = json.dumps({**INVOICE, "title": "Slow"}).encode()
        with self.gate.connect() as slow:
            slow.sendall(f"POST {FINALIZE} HTTP/1.1\r\nHost: {HOST}\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\nExpect: 100-continue\r\n\r\n".encode())
            # Gatepane has read the old rules and is waiting for the body.
            with slow.makefile("rb") as response:
                self.assertEqual(response.readline(), b"HTTP/1.1 100 Continue\r\n")
                self.assertEqual(response.readline(), b"\r\n")
            self.put(actions={**ACTIONS, "invoices.finalize": "yubikey"})
            slow.sendall(data)
            answer = read_answer(slow)
        self.refused(answer, 403, "rules_changed")
        self.assertEqual(self.gate.person("GET", "/api/requests?state=waiting").json["requests"], [])

    def test_only_actions_can_change(self):
        self.assertEqual(self.gate.admin("GET", "/setup").status, 404)
        self.assertEqual(self.gate.admin("POST", "/services", service("lexware", {})).status, 404)
        self.assertEqual(self.gate.admin("DELETE", "/services/invoices", {}).status, 404)
        self.put(404, id="lexware", actions={})
        for body in ({}, {"actions": None}, {"actions": []}, {"actions": {"unknown": "allow"}},
                     {"actions": {"search": "yes"}}, {"actions": {"search": False}},
                     {"key": "open", "actions": ACTIONS}, {"package": "open", "actions": ACTIONS}):
            with self.subTest(body):
                self.put(400, **body)
        self.assertNotIn("key", self.gate.admin("GET", "/services/invoices").json)
        self.assertEqual(self.saved(), SERVICES)
        with self.gate.connect() as open_before:
            self.put(actions={})
            open_before.sendall(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode())
            self.refused(read_answer(open_before), 403, "denied_by_rule")
        self.assertEqual(self.saved(), [service("invoices", {}), SERVICES[1]])


class Configuration(Case):
    services = None

    def test_permissions_follow_package_names(self):
        path = self.folder / "data" / "services.json"
        self.assertFalse(path.exists())
        services = self.gate.admin("GET", "/services").json["services"]
        self.assertEqual([s["id"] for s in services], ["invoices", "open"])
        self.assertTrue(all(a["then"] == "deny" for s in services for a in s["actions"]))
        self.refused(self.gate.call("GET", "/v1/contacts"), 403, "denied_by_rule")
        # A legacy key name cannot override the deployment, even after changing the order.
        self.gate.stop()
        old = service("invoices", {"contacts.view": "allow", "retired": "allow"})
        path.write_text(json.dumps({"services": [{**old, "key": "open"}, service("lexware", {"contacts.view": "allow"})]}))
        config = json.loads(self.gate.config_path.read_text())
        config["services"] = dict(reversed(config["services"].items()))
        self.gate.config_path.write_text(json.dumps(config))
        self.gate.start()
        self.assertEqual([s["name"] for s in self.gate.agent("GET", "/services").json["services"]], ["open", "invoices"])
        self.assertEqual(self.gate.admin("GET", "/services/lexware").status, 404)
        self.refused(self.gate.call("POST", FINALIZE, INVOICE), 403, "denied_by_rule")
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)
        self.assertEqual(dict(self.api.received[-1]["headers"])["Authorization"], f"Bearer {KEY}")
        self.assertEqual(json.loads(path.read_text())["services"], [service("open", {}), service("invoices", {"contacts.view": "allow"})])
        self.gate.stop()
        (self.folder / "keys" / "invoices").write_text(OTHER_KEY)
        self.gate.start()
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)
        self.assertEqual(dict(self.api.received[-1]["headers"])["Authorization"], f"Bearer {OTHER_KEY}")
        self.gate.stop()
        self.gate.config_path.write_text(json.dumps({**config, "services": {}}))
        self.gate.start()
        self.assertEqual(self.gate.agent("GET", "/services").json["services"], [])
        self.assertEqual(self.gate.admin("GET", "/services").json["services"], [])
        self.gate.stop()
        self.gate.config_path.write_text(json.dumps(config))
        self.gate.start()
        self.api.received.clear()
        self.refused(self.gate.call("GET", "/v1/contacts"), 403, "denied_by_rule")

    def test_invalid_configuration(self):
        config = json.loads(self.gate.config_path.read_text())
        invalid = self.folder / "invalid.yaml"
        shutil.copytree(self.folder / "packages" / "invoices", self.folder / "packages" / "duplicate")
        entry = {"key_file": "keys/invoices"}
        for changes, error in (
            ({"service_keys": {}}, "services.<package>.key_file"),
            ({"services": None}, "map"),
            ({"services": []}, "map"),
            ({"services": {"unknown": entry}}, "unknown"),
            ({"services": {"../invoices": entry}}, "name"),
            ({"services": {"invoices": {}}}, "key_file"),
            ({"services": {"invoices": {"key_file": ""}}}, "empty"),
            ({"services": {"invoices": {**entry, "key": "open"}}}, "unknown setting"),
            ({"services": {"invoices": entry, "duplicate": entry}}, HOST),
        ):
            with self.subTest(changes):
                invalid.write_text(json.dumps({**config, **changes}))
                result = subprocess.run([BIN, "link", invalid, self.folder], capture_output=True, text=True)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)


class MissingKey(Case):
    more = {"services": {"invoices": {"key_file": "missing"}, "open": {"key_file": "keys/open"}}}

    def test_missing_key_blocks_just_its_service(self):
        self.assertFalse(self.gate.admin("GET", "/services/invoices").json["key_found"])
        self.assertTrue(self.gate.admin("GET", "/services/open").json["key_found"])
        self.refused(self.gate.call("GET", "/v1/contacts"), 503, "key_missing")
        self.refused(self.gate.call("POST", FINALIZE, INVOICE), 503, "key_missing")
        self.ask("/v1/raw", host=OPEN)


class Secrets(Case):
    """Secrets that the AI may read itself, after a person approved them."""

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
        for g in self.gate.person("GET", "/api/grants").json["grants"]:
            self.assertEqual(self.gate.person("DELETE", f"/api/grants/{g['source']}/{g['entry']}", {}).status, 204)
        self.choose("approval")

    def choose(self, then: str, entry="s-1", name="PostgreSQL Reader"):
        answer = self.gate.admin("PUT", "/secrets", {"secrets": [{"source": "vault", "entry": entry, "name": name, "then": then}]})
        self.assertEqual(answer.status, 204, answer)

    def test_argon2id(self):
        self.addCleanup(self.vault.set_kdf)
        self.vault.set_kdf(argon2=True)
        self.vault.kdf["kdfMemory"] = 2**32 + 64
        self.assertTrue(self.gate.admin("GET", "/secrets").json["problems"])
        self.vault.kdf["kdfMemory"] = 64
        self.choose("allow")
        self.assertEqual(self.read().body, b"pass word")

    def read(self, name="PostgreSQL Reader", field="password", devbox="alice"):
        return self.gate.agent("GET", f"/secrets/{quote(name, safe='')}/{quote(field, safe='')}", devbox=devbox)

    def pending(self, **more) -> str:
        answer = self.read(**more)
        self.assertEqual((answer.status, answer.error), (403, "approval_pending"), answer)
        return answer.id

    def approve(self, id: str, span: str | None = "hour", status=200):
        answer = self.gate.person("POST", f"/api/requests/{id}/approve", {"for": span} if span else {})
        self.assertEqual(answer.status, status, answer)
        return answer

    def test_approval(self):
        id = self.pending()
        self.assertEqual(self.pending(field="username"), id)
        self.gate.agent("POST", f"/requests/{id}/note", b"To look something up")
        shown = self.gate.person("GET", f"/api/requests/{id}")
        self.assertEqual((shown.json["summary"], shown.json["service_title"], shown.json["note"]), ("Use the secret “PostgreSQL Reader”", "vault", "To look something up"))
        self.assertEqual((shown.json["request"], shown.json["secret"]), (None, {"name": "PostgreSQL Reader", "fields": ["username", "password"], "asked": ["password", "username"]}))
        self.assertNotIn(b"pass word", shown.body)
        for wrong in (None, "", "forever", "always"):
            self.approve(id, wrong, 400)
        self.assertEqual(self.approve(id).json, {"state": "granted"})
        self.assertEqual(self.gate.wait(id).json, {"decision": "approved", "message": "Run the same command again."})
        answer = self.read()
        self.assertEqual((answer.status, answer.body, answer.error), (200, b"pass word", None))
        self.assertEqual(self.read(field="username").body, b"reader")
        self.approve(id, status=409)
        # One approval is for one secret in one devbox.
        self.pending(name="Schlüssel", field="notes")
        self.pending(devbox="bob")
        self.assertEqual(self.gate.person("GET", "/api/grants", who="bob").json["grants"], [])

    def test_levels(self):
        self.assertTrue(self.gate.person("GET", f"/api/requests/{self.pending(name='Tunnel / Key', field='private_key')}").json["strict"], "a new secret needs a security key")
        self.choose("allow")
        self.assertEqual((self.read().body, self.read(devbox="bob").body), (b"pass word", b"pass word"))
        self.choose("yubikey")
        id = self.pending(devbox="bob")
        self.assertEqual(self.gate.person("POST", f"/api/requests/{id}/approve", {"for": "day"}, who="bob", confirm=False).error, "confirmation_needed")
        self.choose("deny")
        self.assertEqual(self.gate.agent("GET", f"/wait/{id}", devbox="bob").json["decision"], "cancelled")
        self.assertEqual((self.read().status, self.read().error), (403, "denied_by_rule"))
        self.assertNotIn("PostgreSQL Reader", [s["name"] for s in self.gate.agent("GET", "/secrets").json["secrets"]])

    def test_changes_cancel_waiting_requests(self):
        other = self.pending(name="Schlüssel", field="notes")
        id = self.pending()
        self.choose("yubikey")
        self.approve(id, status=409)
        again = self.pending()
        self.assertNotEqual(again, id)
        self.assertTrue(self.gate.person("GET", f"/api/requests/{again}").json["strict"])
        self.assertEqual(self.gate.person("GET", f"/api/requests/{other}").json["state"], "waiting", "another secret")
        self.approve(again)
        self.assertEqual(self.read().status, 200)
        self.choose("deny")
        self.assertEqual(self.gate.person("GET", "/api/grants").json["grants"], [])
        self.refused(self.read(), 403, "denied_by_rule")


if __name__ == "__main__":
    unittest.main()
