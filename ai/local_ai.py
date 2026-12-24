# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = [
#   "faster-whisper==1.2.1",
#   "piper-tts==1.9.2",
#   "onnxruntime>=1.22,<2",
#   "tokenizers>=0.21,<1",
#   "numpy>=2,<3",
# ]
# ///
"""Optional loopback inference worker. No files, external calls or transcript logs at runtime."""
import io
import json
import os
import threading
import wave
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import onnxruntime as ort
from faster_whisper import WhisperModel
from piper_tts import PiperVoice
from tokenizers import Tokenizer

from download_models import CACHE, VOICE

# The booking server remains usable if this process or an individual inference fails.
asr = WhisperModel(str(CACHE / "pho"), device="cpu", compute_type="int8",
                   cpu_threads=4, local_files_only=True)
voice = PiperVoice.load(CACHE / "voice" / VOICE)
tokenizer = Tokenizer.from_file(str(CACHE / "encoder" / "tokenizer.json"))
tokenizer.enable_truncation(max_length=128)
options = ort.SessionOptions()
options.intra_op_num_threads = 2
encoder = ort.InferenceSession(str(CACHE / "encoder" / "model_quantized.onnx"),
                               options, providers=["CPUExecutionProvider"])


def encode(text):
    tokens = tokenizer.encode(text)
    feeds = {"input_ids": [tokens.ids], "attention_mask": [tokens.attention_mask],
             "token_type_ids": [tokens.type_ids]}
    output = encoder.run(None, {i.name: np.asarray(feeds[i.name], dtype=np.int64)
                                for i in encoder.get_inputs()})[0]
    vector = output[0].mean(axis=0)
    return vector / max(np.linalg.norm(vector), 1e-8)


# Only cache public catalog descriptions. A private query is never a cache key.
movie_vector = lru_cache(maxsize=256)(encode)


def rank(payload):
    request = json.loads(payload)
    query, movies = request["query"], request["movies"]
    if not isinstance(query, str) or not isinstance(movies, list) or len(movies) > 100:
        raise ValueError
    vector = encode(query[:320])
    scores = [float(vector @ movie_vector(movie[:600])) for movie in movies]
    return json.dumps(scores).encode()


def transcribe(payload):
    # 16 kHz, mono, signed little-endian 16-bit samples. No container decoder.
    if not 6400 <= len(payload) <= 640000 or len(payload) % 2:
        raise ValueError
    audio = np.frombuffer(payload, dtype="<i2").astype(np.float32) / 32768
    if np.abs(audio).max() < 0.004:
        return b""
    pieces, _ = asr.transcribe(audio, language="vi", beam_size=3, temperature=0,
                               condition_on_previous_text=False, vad_filter=True,
                               initial_prompt="Rạp chiếu phim, giờ chiếu, suất chiếu, vé xem phim, ghế thường, ghế VIP, ghế đôi, ghế giữa, nghìn đồng. Chốt suất này cho mình nhé. Xem sơ đồ ghế.",
                               vad_parameters={"min_silence_duration_ms": 500})
    text = " ".join(piece.text.strip() for piece in pieces if piece.no_speech_prob < 0.75)
    return text.strip()[:320].encode()


def speak(payload):
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        voice.synthesize_wav(payload.decode()[:280], wav)
    return output.getvalue()


# One request per model at a time, so simultaneous calls cannot exhaust CPU or memory.
handlers = {"/listen": (transcribe, threading.Lock()), "/speak": (speak, threading.Lock()),
            "/rank": (rank, threading.Lock())}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/health":
            self.send_response(204)
            self.end_headers()
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path not in handlers or self.headers.get("Origin"):
            self.send_error(403)
            return
        fn, lock = handlers[self.path]
        try:
            self.connection.settimeout(5)
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 640000:
                raise ValueError
            payload = self.rfile.read(length)
            if not lock.acquire(timeout=1):
                self.send_error(503)
                return
            try:
                result = fn(payload)
            finally:
                lock.release()
        except (ValueError, KeyError, TypeError):
            self.send_error(400)
            return
        except Exception:
            self.send_error(500)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(result)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(result)


if __name__ == "__main__":
    port = int(os.environ.get("NEX_LOCAL_AI_PORT", "5049"))
    with ThreadingHTTPServer(("127.0.0.1", port), Handler) as server:
        print(f"NexCinema AI is ready on 127.0.0.1:{port}", flush=True)
        server.serve_forever()
