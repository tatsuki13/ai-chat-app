"""Loopback-only, offline Kokoro worker. No transcripts/audio are persisted."""
import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[2]
HOME = ROOT / ".local-kokoro"
VOICE = "af_heart"
SPEED = 1.0
MAX_AUDIO = 3_000_000


def load_synthesizer():
    os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1", HF_HOME=str(HOME / "cache"))
    # Check before Misaki can attempt automatic spaCy installation.
    import en_core_web_sm  # noqa: F401
    import numpy as np
    import torch
    from loguru import logger
    # Upstream debug/warning logs may contain text or phonemes.
    logger.disable("kokoro")
    logger.disable("misaki")
    from kokoro import KModel, KPipeline
    torch.set_num_threads(2)
    torch.set_num_interop_threads(1)
    model = KModel(repo_id="hexgrad/Kokoro-82M", config=str(HOME / "model/config.json"), model=str(HOME / "model/kokoro-v1_0.pth")).to("cpu").eval()
    pipeline = KPipeline(lang_code="a", repo_id="hexgrad/Kokoro-82M", model=model, device="cpu")
    voice = torch.load(HOME / "model/voices/af_heart.pt", map_location="cpu", weights_only=True)

    def synthesize(text):
        chunks, samples = [], 0
        # Misaki also has diagnostic print() calls for unrecognized tokens.
        with torch.inference_mode(), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            for _, _, audio in pipeline(text, voice=voice, speed=SPEED):
                if audio is None:
                    raise ValueError("empty_audio")
                chunk = audio.detach().cpu().numpy()
                samples += len(chunk)
                if samples * 2 + 44 > MAX_AUDIO:
                    raise ValueError("audio_too_long")
                chunks.append(chunk)
        if not chunks:
            raise ValueError("empty_audio")
        pcm = (np.clip(np.concatenate(chunks), -1, 1) * 32767).astype("<i2").tobytes()
        output = io.BytesIO()
        with wave.open(output, "wb") as writer:
            writer.setnchannels(1); writer.setsampwidth(2); writer.setframerate(24000)
            writer.writeframes(pcm)
        return output.getvalue()

    # Resolve initialization and warm up before /health reports ready.
    synthesize("Hello.")
    return synthesize


def handler_for(synthesize):
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass  # Do not log request text or URLs.

        def send(self, status, body, content_type="application/json", headers=None):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            for key, value in (headers or {}).items():
                self.send_header(key, value)
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass  # Timed-out/cancelled output is discarded.

        def do_GET(self):
            if self.path != "/health":
                return self.send(404, b'{"error":"not_found"}')
            self.send(200, json.dumps({"status": "ok", "engine": "kokoro", "voice": VOICE, "speed": SPEED, "device": "cpu", "sampleRate": 24000, "offline": True}).encode())

        def do_POST(self):
            if self.path != "/synthesize":
                return self.send(404, b'{"error":"not_found"}')
            # Only the Next.js server calls this endpoint. No browser CORS access.
            if self.headers.get("Origin") or self.headers.get_content_type() != "application/json":
                return self.send(403, b'{"error":"server_requests_only"}')
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 12_000:
                    raise ValueError()
                body = json.loads(self.rfile.read(length))
                text = body.get("text")
                if body.get("language") != "en" or not isinstance(text, str) or not text.strip() or len(text) > 1500:
                    raise ValueError()
            except (ValueError, AttributeError, TypeError):
                return self.send(400, b'{"error":"invalid_request"}')
            # No unbounded inference queue; retry is explicit in the UI.
            if not lock.acquire(blocking=False):
                return self.send(503, b'{"error":"busy"}')
            try:
                started = time.perf_counter()
                audio = synthesize(text)
                duration = round((time.perf_counter() - started) * 1000)
                if len(audio) <= 44 or len(audio) > MAX_AUDIO:
                    raise ValueError()
                self.send(200, audio, "audio/wav", {"X-Speech-Engine": "kokoro", "X-Audio-Generation-Ms": str(duration)})
                print(json.dumps({"event": "synthesized", "generationMs": duration, "audioBytes": len(audio)}), flush=True)
            except Exception:
                self.send(502, b'{"error":"synthesis_failed"}')
            finally:
                lock.release()

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8179)
    args = parser.parse_args()
    synthesize = load_synthesizer()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(synthesize))
    server.daemon_threads = True
    print("Kokoro ready on 127.0.0.1:%d (CPU, offline, af_heart, speed 1.0)" % args.port, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
