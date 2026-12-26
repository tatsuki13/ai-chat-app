import http.client
import json
import threading
import unittest
from http.server import ThreadingHTTPServer
from server import handler_for


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.started = threading.Event()
        self.release = threading.Event()
        self.block = False
        self.fail = False
        def synthesize(text):
            self.calls.append(text)
            self.started.set()
            if self.block:
                self.release.wait(3)
            if self.fail:
                raise RuntimeError("Do not expose text or internal details")
            return b"RIFF" + b"\0" * 4 + b"WAVE" + b"\0" * 36
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for(synthesize))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.release.set()
        self.server.shutdown(); self.server.server_close(); self.thread.join()

    def request(self, body=None, headers=None, method="POST", path="/synthesize"):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        connection.request(method, path, json.dumps(body) if body is not None else None, headers or {"Content-Type": "application/json"})
        response = connection.getresponse()
        result = (response.status, dict(response.getheaders()), response.read())
        connection.close()
        return result

    def test_health_never_synthesizes(self):
        status, _, body = self.request(method="GET", path="/health")
        health = json.loads(body)
        self.assertEqual(status, 200); self.assertTrue(health["offline"])
        self.assertEqual(health["device"], "cpu"); self.assertEqual(health["voice"], "af_heart")
        self.assertEqual(self.calls, [])

    def test_exact_text_and_wav(self):
        text = "What matters to you?\nWho do you consult?"
        status, headers, body = self.request({"language": "en", "text": text})
        self.assertEqual(status, 200); self.assertEqual(headers["X-Speech-Engine"], "kokoro")
        self.assertEqual(headers["Cache-Control"], "no-store"); self.assertEqual(body[:4], b"RIFF")
        self.assertEqual(self.calls, [text])

    def test_invalid_requests_never_run_inference(self):
        for body in [{}, [], {"language": "ja", "text": "Hello"}, {"language": "en", "text": ""}, {"language": "en", "text": "x" * 1501}]:
            self.assertEqual(self.request(body)[0], 400)
        self.assertEqual(self.request({"language": "en", "text": "Hello"}, {"Content-Type": "application/json", "Origin": "http://example.com"})[0], 403)
        self.assertEqual(self.calls, [])

    def test_inference_is_bounded_and_failure_is_sanitized(self):
        self.block = True
        first = threading.Thread(target=lambda: self.request({"language": "en", "text": "Hello"}))
        first.start(); self.assertTrue(self.started.wait(2))
        try:
            self.assertEqual(self.request({"language": "en", "text": "Another"})[0], 503)
        finally:
            self.release.set(); first.join()
        self.block = False; self.fail = True
        status, _, body = self.request({"language": "en", "text": "Private"})
        self.assertEqual(status, 502); self.assertNotIn(b"Private", body)
        self.fail = False
        self.assertEqual(self.request({"language": "en", "text": "Retry"})[0], 200)


if __name__ == "__main__":
    unittest.main()
