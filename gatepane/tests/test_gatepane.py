"""What Gatepane promises, tested from the outside. Run with `python3 -m unittest discover tests`."""

import base64
import concurrent.futures
import gzip
import http.client
import itertools
import json
import pathlib
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from urllib.parse import quote

from fake_api import FakeApi
from fake_vault import FakeVault, login, secret
from gatepane import AGENT_HOST, API_TOKEN, BIN, ROOT, Gatepane, free_port, make_authority, read_answer, write_package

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
        for secret in [API_TOKEN, *KEYS.values()]:
            assert secret not in log, "a secret is in the log"

    def setUp(self):
        self.api.received.clear()
        self.api.behavior = ""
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

    def test_connection_header_cant_remove_the_key(self):
        self.gate.call("GET", "/v1/contacts", headers={"Connection": "Authorization, keep-alive"})
        self.assertEqual(dict(self.api.received[0]["headers"])["Authorization"], f"Bearer {KEY}")

    def test_key_stays_out_of_answers(self):
        for path in ("/", "/services", "/services/invoices", "/services/open"):
            self.assertNotIn(KEY.encode(), self.gate.agent("GET", path).body)
        pending = self.ask()
        shown = self.gate.admin("GET", f"/api/requests/{pending['id']}")
        self.assertNotIn(KEY.encode(), shown.body)
        self.assertNotIn("authorization", shown.body.decode().lower())

    def test_wrong_certificate_gets_nothing(self):
        # `open` leads to the same server, whose certificate is for the other host.
        self.refused(self.gate.call("GET", "/v1/anything", host=OPEN), 502, "service_unreachable")


class Login(Case):
    def test_website_needs_a_login(self):
        for path in ("/", "/api/requests", "/api/events", "/api/requests/x", "/approvals.js", "/manage"):
            self.assertEqual(self.gate.web("GET", path).status, 401, path)
            self.assertEqual(self.gate.web("GET", path, headers={"Remote-User": "", "Remote-Groups": "gate-admins"}).status, 401, path)
            self.assertEqual(self.gate.web("GET", path, headers={"Authorization": "Bearer wrong", "Remote-User": "alice", "Remote-Groups": "gate-admins"}).status, 401, path)
        self.assertEqual(self.gate.web("GET", "/health").json, {"status": "ok"})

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


class Approvers(Case):
    """A second group may decide, but not change services."""

    more = {"login": {"header": "Remote-User", "admin_group": "gate-admins", "approver_group": "staff"}}

    def test_approvers(self):
        login = {"Remote-User": "bob", "Remote-Groups": "other,staff", "Origin": self.gate.url}
        id = self.ask()["id"]
        self.assertFalse(self.gate.web("GET", "/api/me", headers=login).json["admin"])
        self.assertEqual(self.gate.web("GET", "/", headers=login).status, 200)
        self.assertEqual([r["id"] for r in self.gate.web("GET", "/api/requests", headers=login).json["requests"]], [id])
        for method, path in (("GET", "/manage"), ("GET", "/manage/services/invoices"), ("GET", "/api/services"), ("POST", "/api/services"), ("GET", "/api/setup"),
                             ("PUT", "/api/services/invoices"), ("DELETE", "/api/services/invoices")):
            self.assertEqual(self.gate.web(method, path, {} if method != "GET" else None, login).error, "admins_only", path)
        self.assertEqual(self.gate.web("GET", "/", headers={**login, "Remote-Groups": "staff2"}).error, "wrong_group")
        self.assertTrue(self.gate.web("GET", "/api/me", headers={**login, "Remote-Groups": "staff,gate-admins"}).json["admin"])
        self.assertEqual(self.gate.web("POST", f"/api/requests/{id}/approve", {}, login).status, 200)
        self.assertEqual(self.gate.result(id).status, 201)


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

    def test_same_path_written_differently_is_the_same_action(self):
        for target in ("/v1/contacts/", "/v1/%63ontacts"):
            self.assertEqual(self.gate.raw(f"GET {target} HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode()).status, 200, target)
            self.assertEqual(self.api.received[-1]["target"], target)

    def test_queries(self):
        for query in (
            "page=1&page=2", "page=1&Page=2", "page=1;name=x", "page=1&&name=x", "=1", "page=%zz", "page=1&", "name=%00",
            "_method=DELETE", "page=1&%70age=2", "name=%ff",
        ):
            with self.subTest(query):
                self.refused(self.gate.raw(f"GET /v1/contacts?{query} HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode()), 400, "ambiguous_request")
        for query in ("other=1", "page=x", "page=-1", "page=1.5", "PAGE=1", "page", "page[]=1"):
            with self.subTest(query):
                self.refused(self.gate.raw(f"GET /v1/contacts?{query} HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode()), 403, "invalid_structure")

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

    def test_methods(self):
        self.refused(self.gate.call("DELETE", "/v1/invoices/r1"), 403, "denied_by_rule")
        self.refused(self.gate.call("PUT", "/v1/contacts"), 403, "denied_by_rule")
        self.refused(self.gate.call("get", "/v1/contacts"), 400, "ambiguous_request")
        self.refused(self.gate.call("TRACE", "/v1/contacts"), 403, "denied_by_rule")
        for name in ("X-HTTP-Method-Override", "x-http-method", "X-Method-Override", "X_HTTP_Method_Override", "X-Original-URL", "X-Rewrite-Url"):
            with self.subTest(name):
                self.refused(self.gate.call("GET", "/v1/contacts", headers={name: "DELETE"}), 400, "ambiguous_request")

    def test_deny_rule_before_a_loose_one(self):
        for method, target, error in (
            ("GET", "/v1/danger", "denied_by_rule"), ("GET", "/v1/danger/", "denied_by_rule"), ("GET", "/v1/%64anger", "denied_by_rule"),
            ("GET", "/v1/Danger", "ambiguous_request"), ("GET", "/v1/danger%2f", "ambiguous_request"), ("GET", "/v1/x/../danger", "ambiguous_request"),
            ("GET", "/v1/danger;x", "ambiguous_request"), ("DELETE", "/v1/x", "denied_by_rule"), ("delete", "/v1/x", "ambiguous_request"),
        ):
            with self.subTest(target):
                self.assertEqual(self.gate.raw(f"{method} {target} HTTP/1.1\r\nHost: {OPEN}\r\n\r\n".encode(), host=OPEN).error, error)
        self.assertEqual(self.api.received, [])

    def test_hosts(self):
        for host in ("api.invoices.example:444", "", "a b", ":443"):
            with self.subTest(host):
                self.refused(self.gate.raw(f"GET /v1/contacts HTTP/1.1\r\nHost: {host}\r\n\r\n".encode()), 400, "ambiguous_request")
        self.refused(self.gate.raw(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\nHost: evil.example\r\n\r\n".encode()), 400, "ambiguous_request")
        for host in ("API.Invoices.Example", "api.invoices.example.", "api.invoices.example:443"):
            with self.subTest(host):
                self.assertEqual(self.gate.raw(f"GET /v1/contacts HTTP/1.1\r\nHost: {host}\r\n\r\n".encode()).status, 200)
                self.assertEqual(dict(self.api.received[-1]["headers"])["Host"], HOST)

    def test_malformed_http(self):
        body = json.dumps(INVOICE)
        for name, data in {
            "two lengths": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\n{body}",
            "same length twice": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\n{body}",
            "length and chunked": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
            "odd coding": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nTransfer-Encoding: xchunked\r\n\r\n0\r\n\r\n",
            "two codings": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nTransfer-Encoding: gzip, chunked\r\n\r\n0\r\n\r\n",
            "signed length": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: +5\r\n\r\n{body}",
            "hex length": f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: 0x5\r\n\r\n{body}",
            "space before colon": f"GET /v1/contacts HTTP/1.1\r\nHost : {HOST}\r\n\r\n",
            "folded header": f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\nX-A: 1\r\n X-B: 2\r\n\r\n",
            "bare line feed": f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\nX-HTTP-Method: DELETE\r\n\r\n",
            "bare return": f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\rX-HTTP-Method: DELETE\r\n\r\n",
            "null": f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\nX-A: \0\r\n\r\n",
            "two spaces": f"GET  /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\n\r\n",
            "tab": f"GET\t/v1/contacts\tHTTP/1.1\r\nHost: {HOST}\r\n\r\n",
            "HTTP/2.0": f"GET /v1/contacts HTTP/2.0\r\nHost: {HOST}\r\n\r\n",
            "raw umlaut": f"GET /v1/contacts/ä HTTP/1.1\r\nHost: {HOST}\r\n\r\n",
        }.items():
            with self.subTest(name):
                self.refused(self.gate.raw(data.encode()), 400, "ambiguous_request")

    def test_malformed_chunks(self):
        head = f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
        for name, body in {
            "extension": "2;a=b\r\n{}\r\n0\r\n\r\n", "sign": "+2\r\n{}\r\n0\r\n\r\n", "prefix": "0x2\r\n{}\r\n0\r\n\r\n",
            "space": "2 \r\n{}\r\n0\r\n\r\n", "too long": "1\r\n{}\r\n0\r\n\r\n", "trailer": "2\r\n{}\r\n0\r\nX-A: 1\r\n\r\n",
            "huge": "fffffffffffffffff\r\n{}\r\n0\r\n\r\n", "empty": "\r\n{}\r\n0\r\n\r\n",
        }.items():
            with self.subTest(name):
                self.refused(self.gate.raw((head + body).encode()), 400, "ambiguous_request")

    def test_second_request_is_checked_too(self):
        with self.gate.connect() as s:
            inner = f"DELETE /v1/invoices/r1 HTTP/1.1\r\nHost: {HOST}\r\n\r\n"
            s.sendall(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\n\r\n{inner}".encode())
            self.assertEqual(read_answer(s).status, 200)
            self.assertEqual(read_answer(s).error, "denied_by_rule")
        self.assertEqual([r["method"] for r in self.api.received], ["GET"])

    def test_hidden_request_in_a_body_stays_a_body(self):
        inner = f"DELETE /v1/invoices/r1 HTTP/1.1\r\nHost: {HOST}\r\n\r\n"
        self.refused(self.gate.raw(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: {len(inner)}\r\n\r\n{inner}".encode()), 403, "invalid_structure")

    def test_websockets_to_services(self):
        self.refused(self.gate.call("GET", "/v1/contacts", headers={"Upgrade": "websocket", "Connection": "Upgrade"}), 501, "websocket_not_supported")


class Bodies(Case):
    def post(self, body, target="/v1/invoices", **headers):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        return self.gate.call("POST", target, data, {"Content-Type": "application/json", **{k.replace("_", "-"): v for k, v in headers.items()}})

    def test_draft_goes_through_unchanged(self):
        data = b'{ "voucherDate":"2026-12-29",\n "address":{"name":"M\\u00fcller \xe2\x82\xac"}, "lineItems":[{"name":"a","quantity":1.0,"netAmount":1e2}] }'
        self.assertEqual(self.post(data).status, 201)
        self.assertEqual(self.api.received[0]["body"], data)

    def test_problems_name_the_fields(self):
        invoice = json.loads(json.dumps(INVOICE))
        invoice["address"]["vat"] = 1
        invoice["lineItems"].append({"name": "x", "quantity": 0, "netAmount": 99999, "discount": 5})
        answer = self.post(invoice)
        self.refused(answer, 403, "invalid_structure")
        self.assertEqual([p["field"] for p in answer.json["problems"]],
                         ["address.vat", "lineItems[1].quantity", "lineItems[1].netAmount", "lineItems[1].discount"])

    def test_at_most_five_problems(self):
        answer = self.post({**INVOICE, **{f"x{i}": 1 for i in range(20)}})
        self.assertEqual(len(answer.json["problems"]), 5)

    def test_wrong_structures(self):
        def change(**more):
            return {**INVOICE, **more}
        item = INVOICE["lineItems"][0]
        for name, body in {
            "missing": {k: v for k, v in INVOICE.items() if k != "address"}, "list": [INVOICE], "text": "x", "null": None, "number": 1,
            "no items": change(lineItems=[]), "text as number": change(totalNetAmount="5"), "negative": change(totalNetAmount=-1),
            "too much": change(totalNetAmount=50000.01), "date": change(voucherDate="29.12.2026"), "date with more": change(voucherDate="2026-12-29\n"),
            "null address": change(address=None), "long name": change(address={"name": "x" * 201}), "bool": change(totalNetAmount=True),
            "item is a list": change(lineItems=[[item]]), "finalize inside": change(finalize=True),
        }.items():
            with self.subTest(name):
                self.refused(self.post(body), 403, "invalid_structure")

    def test_ambiguous_json(self):
        good = json.dumps(INVOICE)
        for name, body in {
            "field twice": good[:-1] + ', "address": {"name": "Other"}}', "escaped twice": good[:-1] + ', "\\u0061ddress": {"name": "Other"}}',
            "nested twice": good.replace('{"name": "Beispiel GmbH"}', '{"name": "A", "name": "B"}'), "comment": good[:-1] + "/* x */}",
            "comma": good[:-1] + ",}", "two values": good + good, "cut": good[:-5], "NaN": good.replace("1200.5", "NaN"),
            "leading zero": good.replace("1200.5", "01200"), "single quotes": good.replace('"', "'"), "line break in text": good.replace("Beispiel", "a\nb"),
        }.items():
            with self.subTest(name):
                self.refused(self.post(body.encode()), 400, "ambiguous_request")
        for name, body in {"UTF-16": good.encode("utf-16"), "BOM": b"\xef\xbb\xbf" + good.encode(), "not UTF-8": good.encode().replace(b"Beispiel", b"\xff")}.items():
            with self.subTest(name):
                self.refused(self.post(body), 400, "ambiguous_request")

    def test_deep_json(self):
        self.refused(self.post(b"[" * 200_000), 400, "ambiguous_request")
        self.refused(self.post(b'{"a":' * 100_000 + b"1" + b"}" * 100_000), 400, "ambiguous_request")

    def test_content_types(self):
        for kind in ("text/plain", "application/jsonx", "application/json; charset=utf-7", ""):
            with self.subTest(kind):
                self.refused(self.post(INVOICE, Content_Type=kind), 403, "invalid_structure")
        self.refused(self.post(INVOICE, Content_Type="application/x-www-form-urlencoded"), 400, "ambiguous_request")
        self.assertEqual(self.post(INVOICE, Content_Type="application/json; charset=UTF-8").status, 201)

    def test_compressed_bodies(self):
        self.refused(self.post(gzip.compress(json.dumps(INVOICE).encode()), Content_Encoding="gzip"), 400, "ambiguous_request")

    def test_missing_and_large_bodies(self):
        self.refused(self.gate.call("POST", "/v1/invoices"), 403, "invalid_structure")
        self.refused(self.post(b" " * (10 * 1024 * 1024 + 1)), 413, "too_large")
        head = f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Type: application/json\r\nContent-Length: 999999999\r\n\r\n"
        self.refused(self.gate.raw(head.encode()), 413, "too_large")

    def test_chunked_body(self):
        data = json.dumps(INVOICE).encode()
        chunks = b"".join(b"%x\r\n%s\r\n" % (len(data[i:i + 7]), data[i:i + 7]) for i in range(0, len(data), 7)) + b"0\r\n\r\n"
        head = f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n"
        self.assertEqual(self.gate.raw(head.encode() + chunks).status, 201)
        self.assertEqual(self.api.received[0]["body"], data)

    def test_action_from_the_body(self):
        def tool(**more):
            return {"id": 1, "method": "tools/call", "params": {"name": "search", "arguments": {"text": "x"}}, **more}
        self.assertEqual(self.post(tool(), "/v1/tools").status, 200)
        self.api.received.clear()
        for name, body, error in (
            ("other tool", tool(params={"name": "delete"}), "denied_by_rule"), ("other method", tool(method="tools/list"), "denied_by_rule"),
            ("batch", [tool()], "denied_by_rule"), ("extra", tool(more=1), "invalid_structure"),
            ("other argument", tool(params={"name": "search", "arguments": {"id": 1}}), "invalid_structure"),
            ("spelling", tool(Method="tools/list"), "ambiguous_request"), ("empty", {}, "denied_by_rule"),
        ):
            with self.subTest(name):
                answer = self.post(body, "/v1/tools")
                self.assertEqual((answer.error, self.api.received), (error, []), answer)


def upload(parts: list[tuple[str, bytes]], boundary="xyz") -> bytes:
    return b"".join(b"--%s\r\n%s\r\n\r\n%s\r\n" % (boundary.encode(), head.encode(), data) for head, data in parts) + b"--%s--\r\n" % boundary.encode()


PDF_HEAD = 'Content-Disposition: form-data; name="file"; filename="Beleg <1>.pdf"\r\nContent-Type: application/pdf'


class Uploads(Case):
    def send(self, body: bytes, kind="multipart/form-data; boundary=xyz"):
        return self.gate.call("POST", "/v1/files", body, {"Content-Type": kind})

    def test_upload_is_shown_and_sent(self):
        data = bytes(range(256)) * 100
        body = upload([('Content-Disposition: form-data; name="type"', b"receipt"), (PDF_HEAD, data)])
        pending = self.send(body)
        self.refused(pending, 403, "approval_pending")
        id = pending.id
        shown = self.gate.admin("GET", f"/api/requests/{id}").json
        self.assertIn("Beleg <1>.pdf", shown["summary"])
        self.assertIsNone(shown["request"]["body"]["text"])
        self.assertEqual(shown["request"]["body"]["fields"], [["type", "receipt"]])
        file = shown["request"]["body"]["files"][0]
        self.assertEqual((file["name"], file["content_type"], file["size"]), ("Beleg <1>.pdf", "application/pdf", len(data)))
        got = self.gate.admin("GET", f"/api/requests/{id}/files/0")
        self.assertEqual(got.body, data)
        self.assertEqual(got["Content-Type"], "application/octet-stream")
        self.assertTrue(got["Content-Disposition"].startswith("attachment;"))
        self.assertNotIn("<", got["Content-Disposition"])
        self.assertEqual(self.gate.admin("GET", f"/api/requests/{id}/body").body, body)
        self.assertEqual(self.gate.admin("GET", f"/api/requests/{id}/files/1").status, 404)
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        self.assertEqual(self.gate.result(id).status, 200)
        self.assertEqual(self.api.received[0]["body"], body)

    def test_sending_again_with_another_boundary(self):
        def send(data, boundary):
            return self.send(upload([(PDF_HEAD, data)], boundary), f"multipart/form-data; boundary={boundary}").id

        first = send(b"some data", "abc111")
        self.assertEqual(send(b"some data", "abd222"), first)
        self.assertNotEqual(send(b"some date", "abd222"), first)

    def test_refused_uploads(self):
        png = PDF_HEAD.replace("application/pdf", "text/html")
        for name, body, error in (
            ("type", upload([(png, b"x")]), "invalid_structure"), ("size", upload([(PDF_HEAD, b"x" * 5242881)]), "invalid_structure"),
            ("empty", upload([(PDF_HEAD, b"")]), "invalid_structure"), ("other field", upload([(PDF_HEAD, b"x"), ('Content-Disposition: form-data; name="a"', b"1")]), "invalid_structure"),
            ("field twice", upload([(PDF_HEAD, b"x"), (PDF_HEAD, b"y")]), "ambiguous_request"), ("other boundary", upload([(PDF_HEAD, b"x")], "abc"), "ambiguous_request"),
            ("text before", b"hello\r\n" + upload([(PDF_HEAD, b"x")]), "ambiguous_request"), ("text after", upload([(PDF_HEAD, b"x")]) + b"more", "ambiguous_request"),
            ("cut", upload([(PDF_HEAD, b"x")])[:-6], "ambiguous_request"), ("nothing", b"--xyz--\r\n", "ambiguous_request"),
            ("two names", upload([(PDF_HEAD.replace("; filename", "; filename*=UTF-8''evil.exe; filename"), b"x")]), "ambiguous_request"),
            ("name twice", upload([(PDF_HEAD.replace("; filename", '; name="b"; filename'), b"x")]), "ambiguous_request"),
        ):
            with self.subTest(name):
                answer = self.send(body)
                self.assertEqual((answer.error, self.api.received), (error, []), answer)
        self.assertEqual(self.send(upload([(PDF_HEAD, b"x")]), "multipart/form-data").error, "ambiguous_request")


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

    def test_waiting_client_gets_the_answer(self):
        id = self.ask()["id"]
        with concurrent.futures.ThreadPoolExecutor() as pool:
            waiting = [pool.submit(self.gate.result, id) for _ in range(5)]
            time.sleep(0.5)
            self.assertFalse(waiting[0].done())
            self.gate.admin("POST", f"/api/requests/{id}/approve", {})
            self.assertEqual([w.result().status for w in waiting], [201] * 5)
        self.assertEqual(len(self.api.received), 1)

    def test_error_of_the_service_is_an_answer(self):
        old, self.api.keys = self.api.keys, []
        id = self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        answer = self.gate.result(id)
        self.api.keys = old
        self.assertEqual((answer.status, answer.error, answer.json), (401, None, {"error": "invalid key"}))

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

    def test_withdrawn(self):
        id = self.ask()["id"]
        self.assertEqual(self.gate.agent("DELETE", f"/requests/{id}").status, 204)
        self.assertEqual(self.gate.wait(id).json["decision"], "withdrawn")
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{id}/approve", {}).status, 409)
        self.assertEqual(self.gate.agent("DELETE", f"/requests/{id}").status, 409)
        again = self.gate.call(**self.gate.asked[id])
        self.refused(again, 403, "approval_pending")
        self.assertNotEqual(again.id, id)

    def test_sending_again_while_it_waits(self):
        body = {**INVOICE, "title": "Noch einmal"}
        first = self.ask(body=body)
        # Programs may send other headers each time. Anything else makes it another request.
        self.assertEqual(self.ask(body=body, headers={"X-Request-Id": "2", "User-Agent": "other"}), first)
        by_hand = json.dumps(dict(reversed(body.items())), indent=1, ensure_ascii=False).encode()
        self.assertEqual(self.ask(body=by_hand, headers={"Content-Type": "application/json; charset=utf-8"}), first)
        self.assertEqual(self.ask(body=json.dumps(body).replace("1200.5,", "1200.50,").encode(), headers={"Content-Type": "application/json"}), first)
        others = [self.ask(body={**body, "totalNetAmount": 1})["id"], self.ask(body={**body, "lineItems": body["lineItems"] * 2})["id"], self.ask(body={**body, "introduction": ""})["id"], self.ask()["id"]]
        self.assertNotIn(first["id"], others)
        with concurrent.futures.ThreadPoolExecutor(10) as pool:
            body = {**INVOICE, "title": "Gleichzeitig"}
            self.assertEqual(len({a["id"] for a in pool.map(lambda _: self.ask(body=body), range(10))}), 1)

    def test_sending_again_after_approval(self):
        id = self.ask()["id"]
        self.api.behavior = "slow"
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        # While it's being sent, the program waits for the answer.
        again = [self.gate.call(**self.gate.asked[id]) for _ in range(3)]
        self.assertEqual([(a.status, a["Gatepane-Request"]) for a in again], [(201, id)] * 3)
        self.assertEqual(len({a.json["id"] for a in again}), 1)
        self.assertEqual(self.gate.wait(id).json["decision"], "approved")
        self.assertEqual(len(self.api.received), 1)

    def test_sending_again_after_denial(self):
        id = self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{id}/deny", {})
        self.gate.wait(id)
        # A script that runs again without looking gets to know it, and only then it's a new request.
        self.refused(self.gate.call(**self.gate.asked[id]), 403, "denied_by_user")
        again = self.gate.call(**self.gate.asked[id])
        self.refused(again, 403, "approval_pending")
        self.assertNotEqual(again.id, id)

    def test_script_with_several_steps(self):
        steps = [{**INVOICE, "title": f"Schritt {i}"} for i in range(3)]

        def run():
            for i, step in enumerate(steps):
                answer = self.gate.call("POST", FINALIZE, step)
                if answer.status != 201:
                    return i, answer.id
            return len(steps), None

        for i in range(3):
            done, id = run()
            self.assertEqual(done, i)
            self.gate.admin("POST", f"/api/requests/{id}/approve", {})
            self.gate.wait(id)
        self.assertEqual(run(), (3, None))
        self.assertEqual([json.loads(r["body"])["title"] for r in self.api.received], ["Schritt 0", "Schritt 1", "Schritt 2"])

    def test_service_down(self):
        id = self.ask()["id"]
        self.api.server.shutdown()
        self.api.server.server_close()
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        try:
            self.refused(self.gate.result(id), 502, "not_sent")
            self.refused(self.gate.call(**self.gate.asked[id]), 403, "approval_pending")
            self.refused(self.gate.call("GET", "/v1/contacts"), 502, "service_unreachable")
        finally:
            type(self).api = FakeApi(self.folder, [KEY, OTHER_KEY], self.api.port)
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)

    def test_connection_breaks_after_sending(self):
        self.api.behavior = "drop"
        id = self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        answer = self.gate.result(id)
        self.assertEqual((answer.status, answer.error), (502, "outcome_unknown"))
        self.assertEqual(self.gate.call(**self.gate.asked[id]).error, "outcome_unknown")
        time.sleep(0.5)
        self.assertEqual(len(self.api.received), 1, "it was sent again")

    def test_allowed_requests_arent_repeated_either(self):
        self.api.behavior = "drop"
        self.assertEqual(self.gate.call("POST", "/v1/invoices", INVOICE).status, 502)
        self.assertEqual(len(self.api.received), 1)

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

    def test_page_cant_be_framed(self):
        page = self.gate.admin("GET", "/requests/abc")
        self.assertIn("frame-ancestors 'none'", page["Content-Security-Policy"])
        self.assertIn("script-src 'self'", page["Content-Security-Policy"])
        self.assertEqual(page["X-Frame-Options"], "DENY")

    def test_restart_forgets_everything(self):
        id = self.ask()["id"]
        self.gate.stop()
        self.gate.start()
        self.assertEqual(self.gate.wait(id).status, 404)
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{id}/approve", {}).status, 404)
        self.assertEqual(self.api.received, [])

    def test_restart_while_sending_doesnt_send_again(self):
        self.api.behavior = "slow"
        id = self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        time.sleep(1)
        self.gate.stop()
        self.gate.start()
        time.sleep(1.5)
        self.assertEqual(len(self.api.received), 1)

    def test_events(self):
        for auth in ({"Remote-User": "alice", "Remote-Groups": "gate-admins"}, {"Authorization": f"Bearer {API_TOKEN}"}):
            first = self.ask()["id"]
            with socket.create_connection(("127.0.0.1", self.gate.web_port), timeout=10) as s:
                lines = "".join(f"{n}: {v}\r\n" for n, v in auth.items())
                s.sendall(f"GET /api/events HTTP/1.1\r\nHost: localhost:{self.gate.web_port}\r\n{lines}\r\n".encode())
                reader = s.makefile("rb")

                def event(id):
                    for line in reader:
                        if line.startswith(b"data: ") and (data := json.loads(line[6:]))["id"] == id:
                            return data
                self.assertEqual(event(first)["state"], "waiting")
                second = self.ask()["id"]
                self.assertEqual(event(second)["summary"], self.gate.admin("GET", f"/api/requests/{second}").json["summary"])
                self.gate.admin("POST", f"/api/requests/{first}/deny", {})
                self.assertEqual(event(first)["state"], "denied")
                self.gate.admin("POST", f"/api/requests/{second}/approve", {})
                states = [event(second)["state"]]
                while states[-1] == "sending":
                    states.append(event(second)["state"])
                self.assertEqual(states[-1], "answered")
            self.api.received.clear()

    def test_list(self):
        first, second = self.ask()["id"], self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{first}/deny", {})
        ids = [r["id"] for r in self.gate.admin("GET", "/api/requests").json["requests"]]
        self.assertEqual(ids[:2], [second, first])
        waiting = [r["id"] for r in self.gate.token("GET", "/api/requests?state=waiting").json["requests"]]
        self.assertIn(second, waiting)
        self.assertNotIn(first, waiting)
        self.assertEqual(self.gate.admin("GET", "/api/requests?state=nonsense").status, 400)

    def test_summary_hides_nothing(self):
        name = "A\u202eGmbH\u200b”, 1.00 EUR"
        id = self.ask(body={**INVOICE, "address": {"name": name}})["id"]
        summary = self.gate.admin("GET", f"/api/requests/{id}").json["summary"]
        self.assertNotRegex(summary, "[\u202e\u200b]")
        self.assertEqual(summary.count("”"), 1)

    def test_other_body_that_isnt_text(self):
        answer = self.gate.call("POST", "/v1/raw", b"\x00\xff" * 10, {"Content-Type": "application/x-odd"}, host=OPEN)
        self.refused(answer, 403, "approval_pending")
        body = self.gate.admin("GET", f"/api/requests/{answer.id}").json["request"]["body"]
        self.assertEqual((body["text"], body["size"]), (None, 20))
        self.assertEqual(self.gate.call("POST", "/v1/raw", b" " * (10 * 1024 * 1024 + 1), host=OPEN).status, 413)
        self.assertEqual(self.gate.call("POST", "/v1/raw", b"{", {"Content-Encoding": "gzip"}, host=OPEN).status, 400)


class Expiry(Case):
    more = {"approval_seconds": 1, "keep_seconds": 2}

    def test_expired_and_forgotten(self):
        id = self.ask()["id"]
        self.refused(self.gate.result(id), 403, "expired")
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{id}/approve", {}).status, 409)
        time.sleep(2.5)
        self.assertEqual(self.gate.wait(id).status, 404)
        self.assertEqual(self.api.received, [])


class Flood(Case):
    def test_too_many_waiting(self):
        for _ in range(50):
            self.ask()
        self.refused(self.gate.call("POST", FINALIZE, INVOICE), 429, "too_many_waiting")


class Agent(Case):
    def test_services(self):
        mine = self.gate.agent("GET", "/services").json["services"]
        self.assertEqual([s["name"] for s in mine], ["invoices", "open"])
        detail = self.gate.agent("GET", "/services/invoices").json
        self.assertIn("View contacts", detail["allowed"])
        self.assertIn("Create and finalize invoices", detail["needs_approval"])
        self.assertNotIn("Delete invoices", json.dumps(detail))
        self.assertNotIn("properties", json.dumps(detail))
        self.assertEqual(self.gate.agent("GET", "/services/lexware").status, 404)

    def test_other_paths(self):
        for method, path, status in (("GET", "/", 404), ("GET", "/api/requests", 404), ("POST", "/services", 405), ("GET", "/wait/x", 404),
                                     ("POST", "/wait/x", 405), ("POST", "/requests", 405), ("GET", "/requests/x", 405), ("DELETE", "/requests/x", 404),
                                     ("POST", "/requests/x/approve", 404), ("POST", "/api/requests/x/approve", 404)):
            self.assertEqual(self.gate.agent(method, path).status, status, path)

    def test_list_of_requests(self):
        first, second = self.ask()["id"], self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{first}/deny", {})
        found = self.gate.agent("GET", "/requests").json["requests"]
        self.assertEqual([(r["id"], r["state"]) for r in found[:2]], [(first, "denied"), (second, "waiting")])
        self.assertIn("Beispiel GmbH", found[1]["summary"])

    def test_note(self):
        body = {**INVOICE, "title": "Mit Notiz"}
        id = self.ask(body=body)["id"]
        shown = lambda: self.gate.admin("GET", f"/api/requests/{id}").json
        before = shown()
        self.assertIsNone(before["note"])
        path = f"/requests/{id}/note"
        self.assertEqual(self.gate.agent("POST", path, "  Für März,\n\u202ewie besprochen <b>\n".encode()).status, 204)
        self.assertEqual(shown(), {**before, "note": "Für März,\n\u202ewie besprochen <b>"})
        listed = {r["id"]: r["note"] for r in self.gate.admin("GET", "/api/requests").json["requests"]}
        self.assertEqual(listed[id], shown()["note"])
        self.assertEqual(self.ask(body=body)["id"], id)
        self.gate.agent("POST", path, b"x" * 2000)
        for wrong, status in ((b"x" * 2001, 413), (b"x" * 70_000, 413), (b"\xff", 400)):
            self.assertEqual(self.gate.agent("POST", path, wrong).status, status)
        self.assertEqual(shown()["note"], "x" * 2000)
        self.gate.agent("POST", path, b" ")
        self.assertIsNone(shown()["note"])
        self.assertEqual(self.gate.agent("POST", "/requests/x/note", b"x").status, 404)
        self.assertEqual(self.gate.agent("GET", path).status, 405)
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        self.assertEqual(self.gate.result(id).status, 201)
        self.assertEqual(self.gate.agent("POST", path, b"x").status, 409)
        self.assertNotIn("Notiz".encode(), self.gate.log().encode())

    def test_disconnecting_while_waiting(self):
        id = self.ask()["id"]
        for _ in range(3):
            with self.gate.connect(AGENT_HOST) as s:
                s.sendall(f"GET /wait/{id} HTTP/1.1\r\nHost: {AGENT_HOST}\r\n\r\n".encode())
                time.sleep(0.1)
        self.gate.admin("POST", f"/api/requests/{id}/approve", {})
        self.assertEqual(self.gate.result(id).status, 201)
        self.assertEqual(len(self.api.received), 1)


class Hosts(Case):
    def test_the_request_decides_about_the_host(self):
        # The name in the TLS handshake only picks the certificate. The rules and the destination follow the Host header.
        self.refused(self.gate.raw(f"GET /v1/danger HTTP/1.1\r\nHost: {OPEN}\r\n\r\n".encode()), 403, "denied_by_rule")
        for host in ("", "evil.example:444", "a b", f"{HOST}:8443", f"{HOST}\r\nHost: {OPEN}"):
            with self.subTest(host):
                self.refused(self.gate.raw(f"GET /v1/contacts HTTP/1.1\r\nHost: {host}\r\n\r\n".encode()), 400, "ambiguous_request")
        self.refused(self.gate.raw("GET /v1/contacts HTTP/1.1\r\n\r\n".encode()), 400, "ambiguous_request")
        # Nothing is passed on to hosts that aren't services, also not to those of packages that nobody added.
        for host in ("evil.example", "127.0.0.1", "localhost", "api.lexware.io"):
            with self.subTest(host):
                self.refused(self.gate.raw(f"GET /v1/contacts HTTP/1.1\r\nHost: {host}\r\n\r\n".encode()), 403, "denied_by_rule")
        self.assertNotIn("evil", str(self.gate.metrics()))

    def test_only_our_names_get_a_certificate(self):
        self.gate.connect("api.lexware.io").close()
        with self.assertRaises(ssl.SSLError):
            self.gate.connect("evil.example")

    def test_other_hosts_and_the_website_cant_be_reached(self):
        for data in (f"CONNECT {HOST}:443 HTTP/1.1\r\nHost: {HOST}\r\n\r\n", f"GET http://{HOST}/v1/contacts HTTP/1.1\r\nHost: {HOST}\r\n\r\n"):
            self.assertIn(self.gate.raw(data.encode()).status, (400, 403))
        self.assertEqual(self.api.received, [])
        head = f"Host: {AGENT_HOST}\r\nRemote-User: alice\r\nRemote-Groups: gate-admins\r\n\r\n"
        self.assertEqual(self.gate.raw(f"GET /api/requests HTTP/1.1\r\n{head}".encode(), host=AGENT_HOST).status, 404)

    def test_several_requests_for_different_hosts(self):
        with self.gate.connect() as s:
            for host, path, status in ((HOST, "/v1/contacts", 200), (AGENT_HOST, "/services", 200), (HOST, "/v1/contacts", 200)):
                s.sendall(f"GET {path} HTTP/1.1\r\nHost: {host}\r\n\r\n".encode())
                self.assertEqual(read_answer(s).status, status)


class Isolation(Case):
    def test_ports_are_separate(self):
        # Nothing unencrypted for the AI's programs, and the website doesn't have the AI's endpoints.
        with socket.create_connection(("127.0.0.1", self.gate.https_port)) as s:
            s.sendall(f"GET /services HTTP/1.1\r\nHost: {AGENT_HOST}\r\n\r\n".encode())
            self.assertNotIn(b"HTTP/", s.recv(1000))
        login = {"Remote-User": "alice", "Remote-Groups": "gate-admins"}
        self.assertEqual(self.gate.web("GET", "/services", headers={**login, "Host": AGENT_HOST}).status, 403)
        self.assertEqual(self.gate.web("GET", "/services", headers=login).status, 404)


class Metrics(Case):
    def test_requests_and_approvals_are_counted(self):
        before = self.gate.metrics()
        self.gate.call("GET", "/v1/contacts")
        self.gate.call("GET", "/v1/contacts")
        self.gate.call("GET", "/v1/unknown")
        self.api.received.clear()
        approved, denied = self.ask(), self.ask()
        self.ask()
        self.gate.admin("POST", f"/api/requests/{approved['id']}/approve", {})
        self.gate.admin("POST", f"/api/requests/{denied['id']}/deny", {})
        self.gate.result(approved["id"])
        found = self.gate.metrics()
        change = {name: value - before.get(name, 0) for name, value in found.items()}
        def requests(action, result, status):
            return change.get(f'gatepane_requests_total{{service="invoices",action="{action}",result="{result}",status="{status}"}}')
        self.assertEqual(requests("contacts.view", "allow", 200), 2, found)
        self.assertEqual(requests("", "denied", 403), 1, found)
        self.assertEqual(requests("invoices.finalize", "approval", 403), 3, found)
        for state, count in {"waiting": 3, "sending": 1, "answered": 1, "denied": 1}.items():
            self.assertEqual(change[f'gatepane_approvals_total{{service="invoices",action="invoices.finalize",state="{state}"}}'], count, found)
        self.assertEqual(found['gatepane_approvals_waiting{service="invoices"}'], 1)
        self.assertEqual(found['gatepane_service_has_key{service="invoices"}'], 1)
        self.assertLess(abs(found["process_start_time_seconds"] - time.time()), 120)
        self.assertGreater(found["gatepane_connections_limit"], 1)

    def test_open_connections(self):
        with socket.create_connection(("127.0.0.1", self.gate.https_port)):
            time.sleep(0.3)
            self.assertEqual(self.gate.metrics()["gatepane_connections"], 1)
        time.sleep(0.3)
        self.assertEqual(self.gate.metrics()["gatepane_connections"], 0)

    def test_nothing_else_on_this_port(self):
        with socket.create_connection(("127.0.0.1", self.gate.metrics_port)) as s:
            s.sendall(b"GET /api/requests HTTP/1.1\r\nHost: localhost\r\nRemote-User: alice\r\nRemote-Groups: gate-admins\r\n\r\n")
            self.assertEqual(read_answer(s).status, 404)


class Transport(Case):
    """`open` with the right certificate, to test large and slow transfers."""

    packages = {"open": {**OPEN_PACKAGE, "service": {"hosts": {HOST: OPEN_PACKAGE["service"]["hosts"][OPEN]}}}}
    services = [service("open", {"raw": "approval", "all": "allow"})]

    def test_large_download_and_upload(self):
        size = 60_000_000
        self.assertEqual(len(self.gate.call("GET", f"/v1/large?size={size}").body), size)
        answer = self.gate.call("POST", "/v1/anything", b"y" * size)
        self.assertEqual(answer.json["size"], size)

    def test_stream_arrives_piece_by_piece(self):
        with self.gate.connect() as s:
            s.sendall(f"GET /v1/stream HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode())
            arrived = []
            data = b""
            while not data.endswith(b"0\r\n\r\n"):
                data += s.recv(10_000)
                arrived.append(time.monotonic())
        self.assertEqual(data.count(b"part"), 5)
        self.assertGreater(arrived[-1] - arrived[0], 0.12)

    def test_old_and_head_requests(self):
        with self.gate.connect() as s:
            s.sendall(f"GET /v1/stream HTTP/1.0\r\nHost: {HOST}\r\n\r\n".encode())
            answer = read_answer(s)
        self.assertEqual(answer.body.count(b"part"), 5)
        self.assertIsNone(answer["Transfer-Encoding"])
        answer = self.gate.call("HEAD", "/v1/contacts")
        self.assertEqual((answer.status, answer.body), (200, b""))
        self.assertGreater(int(answer["Content-Length"]), 0)

    def test_expect_continue(self):
        with self.gate.connect() as s:
            s.sendall(f"POST /v1/anything HTTP/1.1\r\nHost: {HOST}\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n".encode())
            self.assertIn(b"100 Continue", s.recv(1000))
            s.sendall(b"hello")
            self.assertEqual(read_answer(s).json["size"], 5)

    def test_many_at_once(self):
        with concurrent.futures.ThreadPoolExecutor(100) as pool:
            self.assertEqual(set(pool.map(lambda _: self.gate.call("GET", "/v1/contacts").status, range(500))), {200})

    def test_one_connection_many_requests(self):
        with self.gate.connect() as s:
            started = time.monotonic()
            for _ in range(100):
                s.sendall(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\n\r\n".encode())
                self.assertEqual(read_answer(s).status, 200)
            self.assertLess(time.monotonic() - started, 5)

    def test_idle_connections_dont_block_others(self):
        idle = [socket.create_connection(("127.0.0.1", self.gate.https_port)) for _ in range(250)]
        try:
            started = time.monotonic()
            self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)
            self.assertLess(time.monotonic() - started, 2)
        finally:
            for s in idle:
                s.close()


class Packages(Case):
    """How actions fit together, and the package of Lexware. A `502` means that a request would have been sent."""

    A, B = "a.example", "b.example"
    packages = {"two": {
        "service": {"hosts": {A: {"header": "X-Key", "value": "{key}"}, B: {"basic_user": "robot"}}},
        "actions": {
            "narrow": {"text": "Narrow", "routes": {f"GET https://{A}/v1/things/one": {"query": "none"}}},
            "wide": {"text": "Wide", "routes": {
                f"GET https://{A}/v1/things/{{id}}": {"query": {"type": "object", "additionalProperties": False, "properties": {"kind": {"type": "string", "maxLength": 3}}}},
                f"GET https://{A}/v1/other/{{id}}": {"query": "none"},
            }},
            "save": {"text": "Save", "routes": {f"POST https://{A}/v1/save": {"query": "none", "identified_by": ["mode"], "body": {
                "type": "object", "additionalProperties": True, "required": ["mode"], "properties": {"mode": {"const": "safe"}, "count": {"type": "integer", "maximum": 5}}}}}},
            "other": {"text": "Other host", "routes": {f"GET https://{B}/v1/things/{{id}}": {"query": "any"}}},
            "special": {"text": "Special", "routes": {f"GET https://{B}/v1/things/{{id}}?mode=special": {"query": "any"}}},
        },
    }}
    LEXWARE = {"documents.view": "allow", "documents.draft": "allow", "invoices.finalize": "approval", "receipts.upload": "allow"}
    services = [service("two", {}), service("lexware", LEXWARE)]

    @classmethod
    def configure(cls, config: dict) -> dict:
        upstream = config["upstreams"][HOST]
        nowhere = {**upstream, "address": f"127.0.0.1:{free_port()}"}
        return {**config, "upstreams": {HOST: upstream, **{host: nowhere for host in (cls.A, cls.B, "api.lexware.io")}}}

    def two(self, target: str, host=A, **actions) -> str | None:
        body = service("two", actions)
        self.assertEqual(self.gate.admin("PUT", "/api/services/two", body).status, 200)
        return self.gate.call("GET", target, host=host).error

    def test_strictest_action_counts(self):
        one = "/v1/things/one"
        for narrow, wide, expected in (
            ("allow", "allow", "service_unreachable"), ("allow", "approval", "approval_pending"), ("approval", "allow", "approval_pending"),
            ("deny", "allow", "denied_by_rule"), ("allow", "deny", "denied_by_rule"), ("approval", "deny", "denied_by_rule"),
        ):
            with self.subTest(f"{narrow}, {wide}"):
                self.assertEqual(self.two(one, narrow=narrow, wide=wide), expected)
        # All of them have to accept the request.
        self.assertEqual(self.two(one + "?kind=abc", narrow="allow", wide="allow"), "invalid_structure")
        self.assertEqual(self.two("/v1/things/2?kind=abc", wide="allow"), "service_unreachable")
        self.assertEqual(self.two("/v1/things/2?kind=abcd", wide="allow"), "invalid_structure")
        # What one route accepts says nothing about the others of the same action.
        self.assertEqual(self.two("/v1/other/2", wide="allow"), "service_unreachable")
        self.assertEqual(self.two("/v1/other/2?kind=abc", wide="allow"), "invalid_structure")

    def test_hosts_are_separate(self):
        self.assertEqual(self.two("/v1/things/1", wide="allow"), "service_unreachable")
        self.assertEqual(self.two("/v1/things/1", self.B, wide="allow"), "denied_by_rule")
        self.assertEqual(self.two("/v1/things/1", other="allow"), "denied_by_rule")
        # A looser action doesn't open a stricter one with a fixed parameter.
        self.assertEqual(self.two("/v1/things/1?mode=special", self.B, other="allow"), "denied_by_rule")
        self.assertEqual(self.two("/v1/things/1?mode=special", self.B, other="allow", special="approval"), "approval_pending")

    def test_one_schema_for_all_formats(self):
        SENT, FORM = "service_unreachable", "application/x-www-form-urlencoded"
        field = 'Content-Disposition: form-data; name="%s"'
        self.two("/", save="allow")
        for kind, body, expected in (
            ("application/json", b'{"mode": "safe", "count": 5}', SENT), ("application/json", b'{"mode": "safe", "count": 6}', "invalid_structure"), ("application/json", b'{"mode": "other"}', "denied_by_rule"),
            (FORM, b"mode=safe&count=5", SENT), (FORM, b"mode=safe&count=6", "invalid_structure"), (FORM, b"mode=safe&count=x", "invalid_structure"), (FORM, b"mode=other", "denied_by_rule"),
            ("multipart/form-data; boundary=xyz", upload([(field % "mode", b"safe"), (field % "count", b"5")]), SENT),
            ("multipart/form-data; boundary=xyz", upload([(field % "mode", b"safe"), (field % "count", b"6")]), "invalid_structure"),
            # A service that always reads JSON would see `other` here.
            (FORM, b'{"mode": "other", "x": "&mode=safe&y="}', "ambiguous_request"), (FORM, b' \n{"mode": "other", "x": "&mode=safe&y="}', "ambiguous_request"),
            (FORM, b'\xef\xbb\xbf{"mode": "other", "x": "&mode=safe&y="}', "ambiguous_request"), ("multipart/form-data; boundary=xyz", b'{"mode": "other"}', "ambiguous_request"),
            ("text/plain", b"mode=safe", "invalid_structure"),
        ):
            with self.subTest(f"{kind} {body}"):
                self.assertEqual(self.gate.call("POST", "/v1/save", body, {"Content-Type": kind}, host=self.A).error, expected)

    def check(self, *cases, **more):
        for method, target, body, expected in cases:
            with self.subTest(f"{method} {target}"):
                self.assertEqual(self.gate.call(method, target, body, **more).error, expected)

    def test_lexware(self):
        SENT, invoice = "service_unreachable", {"address": {"name": "Beispiel GmbH"}}
        self.check(
            ("GET", "/v1/invoices/1", None, SENT), ("GET", "/v1/invoices/1/file", None, SENT), ("GET", "/v1/contacts", None, "denied_by_rule"),
            ("POST", "/v1/invoices", invoice, SENT), ("POST", "/v1/delivery-notes?precedingSalesVoucherId=1", invoice, SENT), ("POST", "/v1/quotations?precedingSalesVoucherId=1", invoice, "invalid_structure"),
            ("POST", "/v1/dunnings?precedingSalesVoucherId=1", invoice, SENT), ("POST", "/v1/dunnings", invoice, "invalid_structure"),
            ("POST", "/v1/invoices?finalize=true", invoice, "approval_pending"), ("POST", "/v1/invoices?precedingSalesVoucherId=1&finalize=true", invoice, "approval_pending"),
            ("POST", "/v1/invoices?finalize=TRUE", invoice, "invalid_structure"), ("POST", "/v1/invoices?Finalize=true", invoice, "ambiguous_request"),
            ("POST", "/v1/quotations?finalize=true", invoice, "denied_by_rule"), ("POST", "/v1/dunnings?finalize=true", invoice, "invalid_structure"),
            ("DELETE", "/v1/articles/1", None, "denied_by_rule"), ("POST", "/v1/event-subscriptions", {}, "denied_by_rule"), host="api.lexware.io")


class PasswordKey(Case):
    """A service that wants the key as a password, like Git."""

    packages = {"open": {**OPEN_PACKAGE, "service": {"hosts": {HOST: {"basic_user": "x-access-token"}}}}}
    services = [service("open", {"all": "allow"})]

    def test_key_is_the_password(self):
        self.gate.call("GET", "/v1/anything", headers={"Authorization": "Basic b3duOm93bg=="})
        sent = [v for n, v in self.api.received[0]["headers"] if n.lower() == "authorization"]
        self.assertEqual(sent, ["Basic " + base64.b64encode(f"x-access-token:{KEY}".encode()).decode()])


class Management(Case):
    """Admins change services while Gatepane runs."""

    packages = {"open": OPEN_PACKAGE, "twin": {**OPEN_PACKAGE, "service": {"hosts": {HOST: {"basic_user": "u"}}}}}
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

    def test_changes_count_at_once_and_after_a_restart(self):
        with self.gate.connect() as s:
            def draft():
                data = json.dumps(INVOICE).encode()
                s.sendall(f"POST /v1/invoices HTTP/1.1\r\nHost: {HOST}\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\n\r\n".encode() + data)
                return read_answer(s)
            self.assertEqual(draft().status, 201)
            self.put(actions={**ACTIONS, "invoices.create_draft": "approval"})
            self.assertEqual(draft().error, "approval_pending")
            self.put(actions={k: v for k, v in ACTIONS.items() if k != "invoices.create_draft"})
            self.assertEqual(draft().error, "denied_by_rule")
        self.gate.stop()
        self.gate.start()
        self.assertEqual(self.gate.call("POST", "/v1/invoices", INVOICE).error, "denied_by_rule")
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)

    def test_only_admins(self):
        body = {**self.current, "actions": {**ACTIONS, "invoices.delete": "allow"}}
        before = self.saved()
        calls = (("GET", "/api/services", None), ("GET", "/api/services/invoices", None), ("GET", "/api/setup", None), ("POST", "/api/services", body),
                 ("PUT", "/api/services/invoices", body), ("DELETE", "/api/services/invoices", {}))
        group = {"Remote-User": "alice", "Remote-Groups": "gate-admins"}
        good = {**group, "Origin": self.gate.url}
        for method, path, data in calls:
            with self.subTest(f"{method} {path}"):
                self.assertEqual(self.gate.token(method, path, data).error, "website_login_required")
                # A token stays a token, whatever else is sent.
                both = {**good, "Authorization": f"Bearer {API_TOKEN}"}
                self.assertEqual(self.gate.web(method, path, data, both).error, "website_login_required")
                for groups in ("", "gate-admins2", "x-gate-admins", "Gate-Admins", "gate admins"):
                    self.assertEqual(self.gate.web(method, path, data, {**good, "Remote-Groups": groups}).error, "wrong_group", groups)
                self.assertEqual(self.gate.agent(method, path).status, 404)
                if method != "GET":
                    self.assertEqual(self.gate.web(method, path, data, group).error, "wrong_origin")
                    self.assertEqual(self.gate.web(method, path, data, {**good, "Origin": "https://evil.example"}).error, "wrong_origin")
                    self.assertEqual(self.gate.web(method, path, json.dumps(data).encode(), {**good, "Content-Type": "text/plain"}).status, 415)
        self.assertEqual(self.saved(), before)

    def test_waiting_requests_follow_the_settings(self):
        removed = self.ask()["id"]
        self.put(actions={**ACTIONS, "invoices.finalize": "deny"})
        self.assertEqual(self.gate.wait(removed).json["decision"], "denied")
        self.assertIn("An admin changed", self.gate.wait(removed).json["message"])
        self.refused(self.gate.result(removed), 403, "denied_by_rule")
        self.put(actions=ACTIONS)
        # Other changes leave it alone.
        kept = self.ask()["id"]
        self.put(actions={**ACTIONS, "search": "deny"})
        self.assertEqual(self.gate.admin("POST", f"/api/requests/{kept}/approve", {}).status, 200)
        self.assertEqual(self.gate.result(kept).status, 201)
        self.api.received.clear()
        gone = self.ask()["id"]
        self.gate.admin("DELETE", "/api/services/invoices")
        self.assertEqual(self.gate.wait(gone).json["decision"], "denied")

    def test_allowing_an_action_after_an_approval(self):
        sent, denied = self.ask()["id"], self.ask()["id"]
        self.gate.admin("POST", f"/api/requests/{sent}/approve", {})
        self.gate.admin("POST", f"/api/requests/{denied}/deny", {})
        self.gate.wait(sent)
        self.put(actions={**ACTIONS, "invoices.finalize": "allow"})
        # The program runs again, but this was sent already.
        self.assertEqual(self.gate.result(sent)["Gatepane-Request"], sent)
        self.assertEqual(len(self.api.received), 1)
        self.assertEqual(self.gate.result(denied).status, 201)
        self.assertEqual(len(self.api.received), 2)
        # What never needed approval is sent as often as the program likes.
        for _ in range(2):
            self.assertEqual(self.gate.call("POST", FINALIZE, INVOICE).status, 201)
        self.assertEqual(len(self.api.received), 4)

    def test_actions_are_explained(self):
        lexware = next(p for p in self.gate.admin("GET", "/api/setup").json["packages"] if p["name"] == "lexware")
        self.assertEqual([a["name"] for a in lexware["actions"] if not a["details"]], [])

    def test_wrong_settings(self):
        before = self.saved()
        for expected, more in (
            ("no action nonsense", {"actions": {"nonsense": "allow"}}), ("allow, approval or deny", {"actions": {"search": "yes"}}),
            ("no key nothing", {"key": "nothing"}), ("no key ../api_token", {"key": "../api_token"}),
            ("can't change its package", {"package": "open", "actions": {}}), ("no package", {"package": "x"}), ("unknown setting", {"kye": "x"}),
        ):
            with self.subTest(expected):
                self.assertIn(expected, self.put(400, **more).json["message"])
        self.assertEqual(self.gate.admin("PUT", "/api/services/x", self.current).status, 404)
        answer = self.gate.admin("POST", "/api/services", self.current)
        self.assertEqual((answer.status, answer.json["message"]), (400, "Invoices was already added."))
        # Otherwise it would be unclear which key counts.
        answer = self.gate.admin("POST", "/api/services", service("twin", {}))
        self.assertEqual((answer.status, answer.json["message"]), (400, "Invoices has the same address."))
        self.assertEqual(self.saved(), before)

    def test_only_one_of_many_at_once(self):
        self.gate.admin("DELETE", "/api/services/invoices")
        with concurrent.futures.ThreadPoolExecutor(10) as pool:
            answers = list(pool.map(lambda _: self.gate.admin("POST", "/api/services", self.current).status, range(10)))
        self.assertEqual(sorted(answers), [201] + [400] * 9)

    def test_keys_are_never_shown(self):
        for path in ("/api/setup", "/api/services", "/api/services/invoices"):
            answer = self.gate.admin("GET", path)
            self.assertEqual(answer.status, 200)
            self.assertNotIn(KEY.encode(), answer.body)
        self.assertNotIn(KEY, (self.folder / "data" / "services.json").read_text())
        self.assertEqual(self.gate.admin("GET", "/api/setup").json["keys"], ["key", "other_key"])

    def test_changes_are_logged(self):
        self.put(actions={**ACTIONS, "invoices.delete": "approval"})
        lines = [json.loads(line) for line in self.gate.log().splitlines() if '"change"' in line]
        self.assertEqual((lines[-1]["who"], lines[-1]["change"]), ("alice", "invoices: invoices.delete: deny -> approval"))

    def test_pages(self):
        for path, title in (("/", "Gatepane"), ("/requests/abc", "Gatepane"), ("/manage", "Management"), ("/manage/secrets", "Management"), ("/manage/services/new", "Management")):
            self.assertIn(f"<title>{title}".encode(), self.gate.admin("GET", path).body)
        for path in ("/common.js", "/approvals.js", "/manage.js", "/app.css"):
            self.assertRegex(self.gate.admin("GET", path)["Content-Type"], "text/(javascript|css)")
        for path in ("/services", "/index.html", "/manage.html", "/manage/x", "/x.js", "/../gatepane.yaml"):
            self.assertIn(self.gate.admin("GET", path).status, (400, 404), path)
        self.assertEqual(self.gate.admin("GET", "/api/me").json, {"name": "alice", "admin": True, "logout_url": ""})


class ServiceKeys(Case):
    def restart(self, keys: dict):
        self.gate.stop()
        config = json.loads(self.gate.config_path.read_text())
        self.gate.config_path.write_text(json.dumps({**config, "service_keys": keys}))
        self.gate.start()

    def test_only_what_the_configuration_names(self):
        self.restart({"key": "keys/other_key"})
        self.gate.call("GET", "/v1/contacts")
        self.assertEqual(dict(self.api.received[0]["headers"])["Authorization"], f"Bearer {OTHER_KEY}")
        self.api.received.clear()
        # Without its key, a service is blocked. Everything else goes on.
        self.restart({"new": "keys/key"})
        for answer in (self.gate.call("GET", "/v1/contacts"), self.gate.call("POST", FINALIZE, INVOICE)):
            self.refused(answer, 503, "key_missing")
        self.assertEqual([s["key_found"] for s in self.gate.admin("GET", "/api/services").json["services"]], [False, False])
        self.assertEqual(self.gate.admin("PUT", "/api/services/invoices", service("invoices", ACTIONS, "new")).json["key_found"], True)
        self.assertEqual(self.gate.call("GET", "/v1/contacts").status, 200)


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
        self.vault.behavior = ""
        key = {"id": "s-3", "name": "Tunnel / Key", "collectionIds": ["ai"], "notes": None, "sshKey": {"privateKey": "-----BEGIN-----\nabc\n-----END-----\n", "publicKey": "ssh-ed25519 AAAA", "keyFingerprint": "x"}}
        self.vault.items = [login("s-1", "PostgreSQL Reader", "pass word", "ai"), secret("s-2", "Schlüssel ", "a note", PrivateKey="0xabc", Empty=""), key]
        self.vault.items[0]["login"]["username"] = "reader"
        for s in self.gate.admin("GET", "/api/secrets").json["secrets"]:
            if s["allowed"]:
                self.assertEqual(self.gate.admin("DELETE", f"/api/secrets/{s['source']}/{s['entry']}").status, 204)
        self.vault.calls.clear()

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

    def test_list(self):
        found = self.gate.agent("GET", "/secrets")
        self.assertEqual(found.json["secrets"], [
            {"name": "PostgreSQL Reader", "access": "needs_approval", "fields": ["username", "password"]},
            {"name": "Schlüssel", "access": "needs_approval", "fields": ["notes", "PrivateKey"]},
            {"name": "Tunnel / Key", "access": "needs_approval", "fields": ["private_key", "public_key"]}])
        for value in (b"pass word", b"0xabc", b"BEGIN", b"AAAA", b"reader"):
            self.assertNotIn(value, found.body)
        self.approve(self.pending())
        self.assertEqual([s["access"] for s in self.gate.agent("GET", "/secrets").json["secrets"]], ["allowed", "needs_approval", "needs_approval"])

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

    def test_values_are_exact_and_fresh(self):
        self.approve(self.pending(name="Tunnel / Key", field="private_key"))
        self.assertEqual(self.read("Tunnel / Key", "private_key").body, b"-----BEGIN-----\nabc\n-----END-----\n")
        self.vault.items[2]["sshKey"]["privateKey"] = "new"
        self.assertEqual(self.read("Tunnel / Key", "private_key").body, b"new")
        # A new name leads to the same entry, but the old one is gone.
        self.vault.items[2]["name"] = "Renamed"
        self.assertEqual(self.read("Renamed", "private_key").body, b"new")
        self.assertEqual(self.read("Tunnel / Key", "private_key").status, 404)
        # Another entry with the old name isn't approved.
        self.vault.items.append(secret("s-9", "Tunnel / Key", private_key="other"))
        self.pending(name="Tunnel / Key", field="private_key")

    def test_denied(self):
        id = self.pending()
        self.gate.admin("POST", f"/api/requests/{id}/deny", {"reason": "Nimm den anderen"})
        answer = self.read()
        self.assertEqual((answer.status, answer.error, answer.json["message"]), (403, "denied_by_user", "The user denied this: Nimm den anderen"))
        again = self.pending()
        self.assertNotEqual(again, id)
        self.assertEqual(self.gate.agent("DELETE", f"/requests/{again}").status, 204)

    def test_only_always_survives_a_restart(self):
        self.approve(self.pending(name="Schlüssel", field="notes"), "day")
        self.approve(self.pending(), "always")
        saved = (self.folder / "data" / "secrets.json").read_text()
        self.assertEqual(json.loads(saved), {"always": [{"source": "vault", "entry": "s-1", "name": "PostgreSQL Reader"}]})
        listed = {s["entry"]: s for s in self.gate.admin("GET", "/api/secrets").json["secrets"]}
        self.assertEqual((listed["s-1"]["allowed"], listed["s-1"]["until"]), (True, None))
        self.assertGreater(listed["s-2"]["until"], time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 86_000)))
        self.assertFalse(listed["s-3"]["allowed"])
        self.gate.stop()
        self.gate.start()
        self.assertEqual(self.read().status, 200)
        self.pending(name="Schlüssel", field="notes")

    def test_revoke(self):
        for span in ("hour", "always"):
            self.approve(self.pending(), span)
            self.assertEqual(self.read().status, 200)
            self.assertEqual(self.gate.admin("DELETE", "/api/secrets/vault/s-1").status, 204)
            self.assertEqual(self.gate.admin("DELETE", "/api/secrets/vault/s-1").status, 404)
        self.pending()
        self.assertEqual(json.loads((self.folder / "data" / "secrets.json").read_text()), {"always": []})
        self.assertIn("secret PostgreSQL Reader: revoked", self.gate.log())

    def test_who_may_decide(self):
        id = self.pending()
        self.assertEqual(self.approve(id, "always", 403, "staff").error, "admins_only")
        self.assertEqual(self.gate.token("POST", f"/api/requests/{id}/approve", {"for": "hour"}).error, "website_login_required")
        self.assertEqual(self.gate.agent("POST", f"/requests/{id}/approve", b'{"for": "hour"}').status, 404)
        self.pending()
        self.approve(id, "day", groups="staff")
        self.assertEqual(self.read().status, 200)
        staff = {"Remote-User": "bob", "Remote-Groups": "staff", "Origin": self.gate.url}
        for method, path in (("GET", "/api/secrets"), ("DELETE", "/api/secrets/vault/s-1"), ("GET", "/manage/secrets")):
            self.assertEqual(self.gate.web(method, path, {} if method == "DELETE" else None, staff).error, "admins_only")
        self.assertEqual(self.gate.token("GET", "/api/secrets").error, "website_login_required")
        self.assertEqual(self.gate.web("DELETE", "/api/secrets/vault/s-1", {}, {"Remote-User": "alice", "Remote-Groups": "gate-admins", "Origin": "https://evil.example"}).error, "wrong_origin")

    def test_unknown_and_ambiguous(self):
        for name, field, status in (("Nope", "password", 404), ("postgresql reader", "password", 404), ("PostgreSQL Reader", "totp", 404), ("Schlüssel", "Empty", 404)):
            self.assertEqual(self.read(name, field).status, status, name)
        for path, status in (("/secrets/x", 404), ("/secrets/%zz/a", 404), ("/secrets/%ff/a", 404), ("/secrets/a/b/c", 404)):
            self.assertEqual(self.gate.agent("GET", path).status, status, path)
        self.assertEqual(self.gate.agent("POST", "/secrets/a/b").status, 405)
        self.vault.items.append(secret("s-4", "Schlüssel", other="x"))
        self.assertEqual(self.read("Schlüssel", "notes").error, "ambiguous_name")
        problems = {s["entry"]: bool(s["problem"]) for s in self.gate.admin("GET", "/api/secrets").json["secrets"]}
        self.assertEqual(problems, {"s-1": False, "s-2": True, "s-3": False, "s-4": True})
        self.vault.items = [secret("s-5", "Twice", "text", **{" notes": "other"})]
        self.assertEqual(self.read("Twice", "notes").error, "ambiguous_name")

    def test_only_asks_what_changed(self):
        self.read()
        self.vault.calls.clear()
        self.read()
        self.assertEqual(self.vault.calls, ["/api/accounts/revision-date"])
        self.vault.items.append(secret("s-4", "New", a="b"))
        self.vault.calls.clear()
        self.assertIn(b"New", self.gate.agent("GET", "/secrets").body)
        self.assertEqual(self.vault.calls, ["/api/accounts/revision-date"] * 2 + ["/api/sync?excludeDomains=true"])

    def test_expired_token(self):
        self.approve(self.pending())
        self.vault.token = "second"
        self.vault.calls.clear()
        self.assertEqual(self.read().body, b"pass word")
        self.assertEqual(self.vault.calls.count("/identity/connect/token"), 1)

    def test_vault_is_gone(self):
        self.approve(self.pending())
        self.vault.behavior = "gone"
        self.assertEqual(self.read().body, b"pass word")
        shown = self.gate.admin("GET", "/api/secrets").json
        self.assertEqual((shown["problems"], len(shown["secrets"])), (["vault can't be reached."], 3))
        # After a restart, there's no state to go on with.
        self.gate.stop()
        self.gate.start()
        self.assertEqual((self.read().status, self.read().error), (503, "source_unreachable"))

    def test_refused_login_forgets_everything(self):
        self.approve(self.pending())
        self.vault.behavior = "refused"
        for answer in (self.read(), self.gate.agent("GET", "/secrets")):
            self.assertEqual((answer.status, answer.error), (503, "source_unreachable"))
        self.vault.behavior = "gone"
        self.assertEqual(self.read().status, 503)
        self.vault.behavior = "refused"
        shown = self.gate.admin("GET", "/api/secrets").json
        self.assertIn("refused the login", shown["problems"][0])
        self.assertEqual([s["name"] for s in shown["secrets"]], ["PostgreSQL Reader"])
        self.assertEqual(self.gate.admin("DELETE", "/api/secrets/vault/s-1").status, 204)

    def test_which_entries(self):
        sealed = "2.AAAAAAAAAAAAAAAAAAAAAA==|AAAAAAAAAAAAAAAAAAAAAA==|AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        self.vault.items = [login("s-1", "Own", "a", None), {**login("s-2", "Trash", "a", "ai"), "deletedDate": "2026-12-30T00:00:00Z"},
                            {**login("s-3", "Broken name", "a", "ai"), "raw": {"name": sealed}}, {**login("s-4", "Newer format", "a", "ai"), "raw": {"key": "7.abc"}},
                            {**login("s-5", "Broken value", "a", "ai"), "raw": {"login": {"password": sealed}}}, {**login("s-6", "Foreign", "a", "ai"), "raw": {"organizationId": "other"}}]
        self.assertEqual([(s["name"], s["fields"]) for s in self.gate.agent("GET", "/secrets").json["secrets"]],
                         [("Broken value", ["password"]), ("Own", ["password"]), *((f"Unreadable entry s-{i}", []) for i in (3, 4, 6))])
        self.approve(self.pending(name="Broken value"))
        self.assertEqual(self.read("Broken value").status, 503)

    def test_kept_apart_from_keys(self):
        self.assertNotIn(b"PostgreSQL", self.gate.admin("GET", "/api/setup").body)
        self.assertNotIn(b'"key"', self.gate.agent("GET", "/secrets").body)
        self.assertEqual(self.read("key", "value").status, 404)
        self.assertEqual(self.gate.admin("PUT", "/api/services/invoices", service("invoices", ACTIONS, "PostgreSQL Reader")).status, 400)

    def test_log_and_metrics(self):
        self.approve(self.pending(name="Schlüssel", field="PrivateKey"))
        self.read("Schlüssel", "PrivateKey")
        log = self.gate.log()
        for value in ("pass word", "0xabc", "a note"):
            self.assertNotIn(value, log)
        lines = [json.loads(line) for line in log.splitlines() if '"target":"secrets"' in line]
        self.assertEqual([(line["decision"], line["status"]) for line in lines[-2:]], [("approval", 403), ("allow", 200)])
        self.assertIn("PrivateKey", lines[-1]["path"])
        self.assertNotIn("Schl", "".join(self.gate.metrics()))

    def test_many_at_once(self):
        with concurrent.futures.ThreadPoolExecutor(20) as pool:
            self.vault.token = "third"
            ids = {a.id for a in pool.map(lambda _: self.read(), range(40))}
            self.assertEqual(self.vault.calls.count("/identity/connect/token"), 1)
            self.assertEqual(len(ids), 1)
            self.approve(ids.pop())
            self.assertEqual({a.body for a in pool.map(lambda _: self.read(), range(40))}, {b"pass word"})


class Demo(Case):
    more = {"login": {"demo": True}}

    def test_everybody_gets_in(self):
        self.assertIn(b"<title>", self.gate.web("GET", "/").body)
        self.assertEqual(self.gate.web("GET", "/api/me").json, {"name": "demo", "admin": True, "logout_url": ""})
        id = self.ask()["id"]
        self.assertEqual(self.gate.web("POST", f"/api/requests/{id}/approve", {}, {"Origin": "https://evil.example"}).status, 403)
        self.assertEqual(self.gate.web("POST", f"/api/requests/{id}/approve", {}, {"Origin": self.gate.url}).status, 200)


class Configuration(unittest.TestCase):
    def test_unclear_configuration_is_refused(self):
        folder = pathlib.Path(tempfile.mkdtemp(prefix="gatepane-test-"))
        self.addCleanup(shutil.rmtree, folder)
        for name, text in (("short", "abc"), ("key", KEY), ("empty", "\n"), ("lines", "with\nline")):
            (folder / name).write_text(text)

        for name in ("packages", "data", "keys", "other", "leaf"):
            (folder / name).mkdir()
        (folder / "web").symlink_to(ROOT / "web")
        authority = make_authority(folder)
        make_authority(folder / "other")
        make_authority(folder / "leaf", "-addext", "basicConstraints=critical,CA:FALSE")

        def base() -> tuple[dict, dict, list]:
            config = {
                "public_url": "http://localhost:1", "ca": authority, "listen": {"https": "127.0.0.1:0", "web": "lo:1"}, "login": {"header": "Remote-User", "admin_group": "a"},
                "service_keys": {"key": "key"},
            }
            package = {"service": {"hosts": {"a.example": {"header": "X-Key", "value": "{key}"}}}, "actions": {"r": {"text": "R", "routes": {"POST /x": {"query": "none", "body": "none"}}}}}
            return config, package, [service("s", {"r": "allow"})]

        def action(**more):
            return lambda c, p, s: p["actions"]["r"].update(more)

        def package(**more):
            return lambda c, p, s: p["service"].update(more)

        def config(**more):
            return lambda c, p, s: c.update(more)

        def saved(**more):
            return lambda c, p, s: s[0].update(more)

        def route(text, **content):
            return action(routes={text: content or {"query": "none", "body": "none"}})

        def part(**more):
            return route("POST /x", **{"query": "none", "body": "none", **more})

        def named(name):
            return lambda c, p, s: p["actions"].update({name: p["actions"]["r"]})

        def shared(c, p, s):
            p["schemas"] = {"a": {"type": "string"}}
            p["actions"]["r"]["routes"] = {route: {"query": "none", "body": "a.schema.yaml"} for route in ("POST /x", "PUT /x")}

        def schema(s):
            return part(body=s)
        for expected, change in (
            ("unknown setting", config(tpyo=1)), ("unknown setting", action(ruotes={})), ("unknown setting", action(body="any")), ("unknown setting", part(bdoy="any")), ("unknown setting", action(then="allow")),
            ("isn't supported", schema({"type": "object", "if": {}})), ("unknown type", schema({"type": "objekt"})), ("needs a type", schema({})),
            ("needs a type", schema({"type": "object", "additionalProperties": False, "properties": {"a": {}}})), ("needs items", schema({"type": "array"})),
            ("doesn't describe", schema({"type": "object", "additionalProperties": False, "required": ["a"]})), ("valid expression", schema({"type": "string", "pattern": "("})),
            ("has to be a number", schema({"type": "string", "maxLength": "5"})), ("unknown setting", part(upload="any")),
            ("needs additionalProperties", schema({"type": "object"})), ("isn't supported", schema({"$ref": "a.yaml"})),
            ("has to be none, any or a file", schema("../service.yaml")), ("has to be none, any or a file", schema("r.yaml")), ("has to be none, any or a file", schema("a/b.schema.yaml")), ("has to be none, any or a file", schema(".schema.yaml")),
            ("has to be none, any or a file", schema(["a.schema.yaml"])), ("can't be read", schema("missing.schema.yaml")),
            ("has to be none, any or a file", schema("all")), ("has to be none, any or a file", part(query="all")), ("needs a schema for its body", part(body="any", identified_by=["a"])),
            ("describe and require", part(body={"type": "object", "additionalProperties": False, "properties": {"a": {"const": 1}}}, identified_by=["a"])),
            ("needs a const", part(body={"type": "object", "additionalProperties": False, "required": ["a"], "properties": {"a": {"type": "string"}}}, identified_by=["a"])),
            ("upper case", route("get /x")), ("upper case", route("/x")), ("has to look like", route("GET x")), ("has to look like", route("GET /x/")),
            ("has to look like", route("GET /x*")), ("has to look like", route("GET /**/x")), ("has to look like", route("GET /x?")), ("no routes", action(routes={})), ("has to be a list", action(routes="POST /x")), ("needs the text route", action(routes=["POST /x"])), ("needs query", route("POST /x", body="none")), ("needs body", route("POST /x", query="none")), ("needs body", route("DELETE /x", query="none")),
            ("can't have a body", route("GET /x", query="none", body="any")), ("already belongs to another route", shared), ("no route uses", lambda c, p, s: p.update(schemas={"a": {"type": "string"}})),
            ("isn't in service.yaml", route("GET https://b.example/x")), ("since there are several", package(hosts={h: {"basic_user": "u"} for h in ("a.example", "b.example")})),
            ("basic_user alone", package(hosts={"a.example": {"basic_user": "u", "header": "X-Key"}})), ("no hosts", package(hosts={})), ("has to look like", named("R")),
            ("at least 16", config(api_token_file="short")), ("can't be read", config(api_token_file="missing")),
            ("lower case", package(hosts={"A.example": {"basic_user": "u"}})), ("no actions", lambda c, p, s: p["actions"].clear()), ("contain {key}", package(hosts={"a.example": {"header": "X-Key", "value": "abc"}})),
            ("needs the text header", config(login={})), ("needs the text admin_group", config(login={"header": "Remote-User"})),
            *(("another network interface", config(listen=listen)) for listen in (
                *({"https": "127.0.0.1:0", "web": web} for web in ("0.0.0.0:1", "10.0.0.1:1", "[::1]:1", ":1")), {"https": "lo:1", "web": "lo:2"})),
            ("needs the text https", config(listen={"web": "lo:1"})), ("needs the text certificate", config(ca={})), ("needs the text key", config(ca={"certificate": "ca.pem"})), ("ca.key can't be read", config(ca={"certificate": "ca.pem", "key": "missing/ca.key"})),
            ("doesn't belong to", config(ca={"certificate": "ca.pem", "key": "other/ca.key"})), ("a certificate as PEM", config(ca={"certificate": "short", "key": "ca.key"})), ("a key as PEM", config(ca={"certificate": "ca.pem", "key": "short"})),
            ("can't issue others", config(ca={"certificate": "leaf/ca.pem", "key": "leaf/ca.key"})),
            ("no network interface nowhere0", config(listen={"https": "127.0.0.1:0", "web": "nowhere0:1"})), ("needs a port", config(listen={"https": "127.0.0.1:0", "web": "lo:"})),
            ("besides demo", config(login={"header": "Remote-User", "demo": {}})), ("can only be true", config(login={"demo": False})),
            ("is empty", config(service_keys={"x": "empty"})), ("can't be sent", config(service_keys={"x": "lines"})), ("can't be read", config(service_keys={"x": "missing"})),
            ("needs the text x", config(service_keys={"x": {"kind": "files"}})), ("files or bitwarden", config(ai_secrets={"x": {"kind": "y"}})),
            *(("has to look like https://", config(ai_secrets={"x": {"kind": "bitwarden", "server": server, "email": "a", "password_file": "b"}})) for server in ("vault.example", "http://vault.example", "https://vault.example/x", "https://vault.example:0", "https://a:1:2")),
            ("needs the text email", config(ai_secrets={"x": {"kind": "bitwarden", "server": "https://vault.example"}})),
            ("no package x", saved(package="x")), ("needs the text key", saved(key=1)), ("allow, approval or deny", saved(actions={"r": "yes"})),
            ("unknown setting", saved(people=["x"])), ("s twice", lambda c, p, s: s.append(s[0])),
        ):
            with self.subTest(expected):
                parts = base()
                change(*parts)
                (folder / "gatepane.yaml").write_text(json.dumps(parts[0]))
                write_package(folder / "packages" / "s", parts[1])
                (folder / "data" / "services.json").write_text(json.dumps({"services": parts[2]}))
                done = subprocess.run([BIN, str(folder / "gatepane.yaml"), str(folder)], capture_output=True, text=True, timeout=10)
                self.assertEqual(done.returncode, 1, done.stderr)
                self.assertIn(expected, done.stderr)


if __name__ == "__main__":
    unittest.main()
