"""Local median latency in µs. Run GATEPANE_BIN=/path/to/gatepane python3 tests/benchmark.py."""

import http.client
import json
import socket
import statistics
import time

from gatepane import AGENT_HOST, read_answer
from test_gatepane import Case, HOST, INVOICE


def measure(call, count, prepare=lambda: None):
    samples = []
    for i in range(count + 10):
        arg = prepare()
        start = time.perf_counter_ns()
        call(arg)
        elapsed = time.perf_counter_ns() - start
        if i >= 10:
            samples.append(elapsed)
    return round(statistics.median(samples) / 1000, 1)


def benchmark(gate):
    context = gate.tls_context()

    def connect(host):
        sock = socket.create_connection(("127.0.0.1", gate.https_port), timeout=10)
        # Send the first HTTP request immediately after the TLS Finished record.
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        return context.wrap_socket(sock, server_hostname=host)

    def handshake(_):
        with connect(AGENT_HOST) as sock:
            assert sock.version() == "TLSv1.3"

    def proxy(_):
        with connect(HOST) as sock:
            sock.sendall(f"GET /v1/contacts HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\n\r\n".encode())
            reply = read_answer(sock)
            assert reply.status == 200 and len(reply.json["contacts"]) == 2

    def sign():
        return gate.keys["alice"].sign(gate.post("/api/login/start", {}).json["challenge"])

    def login(signed):
        reply = gate.post("/api/login", signed)
        assert reply.status == 200

    def persistent(host, method, path, body, expected):
        def request(_):
            client.request(method, path, body, {"Content-Type": "application/json"})
            reply = client.getresponse()
            reply.read()
            assert reply.status == expected and client.sock is sock
            if expected == 403:
                assert reply.getheader("Gatepane") == "invalid_structure"

        with connect(host) as sock:
            client = http.client.HTTPSConnection(host)
            client.sock = sock
            return measure(request, 300)

    # A bad date exercises the schema, including the regex, without contacting the upstream.
    invalid = json.dumps({**INVOICE, "voucherDate": "invalid"}).encode()
    return {
        "tcp_tls": measure(handshake, 100),
        "services_keepalive": persistent(AGENT_HOST, "GET", "/services", None, 200),
        "schema_keepalive": persistent(HOST, "POST", "/v1/invoices", invalid, 403),
        "proxy_new_connections": measure(proxy, 100),
        "login_without_signing": measure(login, 40, sign),
    }


if __name__ == "__main__":
    Case.setUpClass()
    try:
        print(json.dumps(benchmark(Case.gate)))
    finally:
        Case.tearDownClass()
