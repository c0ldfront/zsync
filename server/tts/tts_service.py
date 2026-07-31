#!/usr/bin/env python
"""
Persistent Audio8-TTS inference service.

Loads the Audio8-TTS-0.6B model once and serves synthesis over HTTP so the Bun
sync server's /tts/* endpoints can proxy to it.

Two throughput problems, two mechanisms:

1. Read Aloud fires several requests concurrently but one GPU runs one generate()
   at a time. A single WORKER thread collects concurrently-arriving work into ONE
   batched generate(). The 0.6B model is GPU-underutilized at batch=1, so batching
   is near-free (~14s for 1..4 items alike).

2. A long sentence generates slower than the client's 30s timeout and blocks the
   queue behind it. So each request's text is SPLIT into ~180-char chunks; chunks
   (across all requests) are what get batched, and each request's chunks are
   concatenated back into one clip. No single generation runs long, and the queue
   drains fast.

    POST /synthesize  {"text": "...", "voice": "<id>"}  -> audio/wav bytes
    GET  /health                                        -> {"status": "ok"}

Logs go to <repo-root>/.zsync/logs/tts-service.log. Env: AUDIO8_MODEL, TTS_HOST, TTS_PORT.
"""

import io
import json
import os
import queue as queuelib
import re
import signal
import sys
import threading
import time
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import soundfile as sf
import torch
from transformers import AutoModel, AutoProcessor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from config import load_config

CONFIG = load_config()
HERE = os.path.dirname(os.path.abspath(__file__))
MODEL_PATH = CONFIG.model_path
HOST = CONFIG.host
PORT = CONFIG.port
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
DTYPE = torch.bfloat16 if DEVICE == "cuda" else torch.float32
MAX_NEW_TOKENS = CONFIG.max_new_tokens
# The 0.6B model uses only ~3GB even at batch=18 on 16GB, and wall time barely
# grows with batch size — so batch big enough that a whole paragraph's chunks
# (and a concurrent request's) all generate in ONE pass.
MAX_BATCH = CONFIG.max_batch
BATCH_WINDOW = CONFIG.batch_window  # seconds collecting concurrent chunks
CHUNK_CHARS = CONFIG.chunk_chars  # smaller chunks -> batch gated by a shorter clip

LOG_DIR = CONFIG.logs_dir
LOG_PATH = os.path.join(LOG_DIR, "tts-service.log")
os.makedirs(LOG_DIR, exist_ok=True)

# Audio8 is a VOICE-CLONING model: with no reference audio the speaker identity is
# sampled randomly, so every chunk (and every request) comes out in a different
# voice. Each voice therefore pins a reference clip + its transcript (from
# config.toml); the model clones that speaker across the whole document.
VOICES_DIR = CONFIG.voices_dir
VOICES = {v.id: {"file": v.reference, "text": v.transcript, "seed": v.seed} for v in CONFIG.voices}
DEFAULT_VOICE = CONFIG.default_voice


def log(message: str) -> None:
    stamp = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    line = f"{stamp}  {message}"
    print(line, flush=True)
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass


def split_text(text: str, max_chars: int = CHUNK_CHARS) -> list[str]:
    """Split into ~max_chars chunks, preferring sentence/clause boundaries."""
    text = text.strip()
    if len(text) <= max_chars:
        return [text]
    clauses = re.split(r"(?<=[.!?;:,])\s+", text)
    pieces: list[str] = []
    for clause in clauses:
        if len(clause) <= max_chars:
            pieces.append(clause)
            continue
        cur = ""  # hard-wrap an over-long clause at word boundaries
        for word in clause.split():
            if not cur or len(cur) + len(word) + 1 <= max_chars:
                cur = f"{cur} {word}".strip()
            else:
                pieces.append(cur)
                cur = word
        if cur:
            pieces.append(cur)
    chunks: list[str] = []  # merge small adjacent pieces back up to max_chars
    cur = ""
    for piece in pieces:
        if not cur or len(cur) + len(piece) + 1 <= max_chars:
            cur = f"{cur} {piece}".strip()
        else:
            chunks.append(cur)
            cur = piece
    if cur:
        chunks.append(cur)
    return chunks or [text]


if DEVICE == "cuda":
    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True

log(f"loading model {MODEL_PATH} on {DEVICE} ({DTYPE}) ...")
processor = AutoProcessor.from_pretrained(MODEL_PATH, trust_remote_code=True)
model = AutoModel.from_pretrained(MODEL_PATH, trust_remote_code=True, dtype=DTYPE).eval().to(DEVICE)


def _compile_hot_paths() -> None:
    """Compile the per-frame forwards — ~3.7x faster generation (6.97s -> 1.88s).

    Audio generation is autoregressive — one forward pass per ~1/21.5s frame — so
    a single clip is bound by per-step overhead, not math. Compiling fuses each
    step's kernels. Outputs MUST be cloned: the generate loop holds references
    across steps while compiled/graph-captured buffers get reused.

    Benchmarked: default 1.88s < reduce-overhead 2.32s < eager 6.97s. "default"
    also avoids CUDA graphs' fixed memory pools, which suits our 1..MAX_BATCH
    variable batch sizes.
    """
    import shutil

    import torch._dynamo

    torch._dynamo.config.suppress_errors = True  # fall back to eager on graph breaks

    # Inductor generates C++ and shells out to a compiler. Without one it raises
    # InductorError, and because we suppress errors the service keeps working —
    # just ~3.7x slower. Say so plainly rather than degrading in silence.
    if not any(shutil.which(cc) for cc in ("cc", "gcc", "clang")):
        log(
            "WARNING: no C compiler on PATH — torch.compile will fall back to "
            "eager (~3.7x slower generation). Install gcc, or set compile = false "
            "in config.toml to skip the attempt."
        )

    def cloned(fn):
        compiled = torch.compile(fn)

        def wrapper(*args, **kwargs):
            result = compiled(*args, **kwargs)
            if isinstance(result, tuple):
                return tuple(x.clone() if isinstance(x, torch.Tensor) else x for x in result)
            return result.clone() if isinstance(result, torch.Tensor) else result

        return wrapper

    # These are internals of the vendored model (patched at runtime here, not on
    # disk). If an upstream version renames them, skip compiling rather than crash.
    hot = ("_slow_step", "_generate_codebooks")
    missing = [name for name in hot if not hasattr(model, name)]
    if missing:
        log(f"compile skipped: model has no {', '.join(missing)} (upstream change?)")
        return
    for name in hot:
        setattr(model, name, cloned(getattr(model, name)))


SAMPLE_RATE = int(model.config.codec_sample_rate)
GAP = np.zeros(int(CONFIG.gap_seconds * SAMPLE_RATE), dtype=np.float32)


def _load_reference_codes() -> None:
    """Encode each voice's reference clip to codec codes once, at startup.

    Passing pre-encoded codes (rather than raw audio) per request skips re-running
    the codec every time and keeps the cloned speaker bit-identical run to run.
    """
    for voice_id, voice in VOICES.items():
        path = os.path.join(VOICES_DIR, voice["file"])
        audio, rate = sf.read(path, dtype="float32", always_2d=False)
        if audio.ndim > 1:
            audio = audio.mean(axis=1)  # mixdown to mono
        if rate != SAMPLE_RATE:
            from torchaudio.functional import resample

            audio = resample(torch.from_numpy(audio), rate, SAMPLE_RATE).numpy()
        values = torch.from_numpy(audio).to(DEVICE)[None, None, :]
        lengths = torch.tensor([values.shape[-1]], device=DEVICE)
        codes, code_lengths = model.encode_audio(values, lengths)
        voice["codes"] = codes[0, :, : int(code_lengths[0])].cpu()
        log(
            f"voice {voice_id}: reference {voice['file']} "
            f"({len(audio) / SAMPLE_RATE:.1f}s -> {voice['codes'].shape[1]} frames)"
        )


# Compiled kernels are shape-specialized, so every distinct batch width triggers a
# fresh (slow) compile. Pad each batch up to the next of these fixed widths, so
# only these few shapes are ever compiled — all pre-warmed at startup.
BATCH_BUCKETS = CONFIG.batch_buckets


def _bucket(n: int) -> int:
    for size in BATCH_BUCKETS:
        if n <= size:
            return size
    return BATCH_BUCKETS[-1]


def generate_batch(texts: list[str], voice_id: str) -> list:
    wanted = len(texts)
    padded = _bucket(wanted)
    if padded > wanted:  # pad with a filler so the shape stays in the compiled set
        texts = texts + ["."] * (padded - wanted)
    return _generate_exact(texts, voice_id)[:wanted]


def _generate_exact(texts: list[str], voice_id: str) -> list:
    voice = VOICES[voice_id]
    kwargs = {"text": texts, "return_tensors": "pt"}
    codes = voice.get("codes")
    if codes is not None:
        # Same reference for every item: one cloned speaker across the whole batch.
        kwargs["reference_codes"] = [codes] * len(texts)
        kwargs["reference_text"] = [voice["text"]] * len(texts)
    inputs = processor(**kwargs)
    inputs = {name: value.to(DEVICE) for name, value in inputs.items()}
    generator = torch.Generator(device=DEVICE).manual_seed(voice["seed"])
    with torch.inference_mode():
        output = model.generate(
            **inputs,
            max_new_tokens=MAX_NEW_TOKENS,
            temperature=0.8,
            top_p=0.95,
            top_k=50,
            do_sample=True,
            generator=generator,
            return_dict_in_generate=True,
        )
    waveforms, lengths = model.decode_audio(output.codes)
    return [waveforms[i, : int(lengths[i])].float().cpu().numpy() for i in range(len(texts))]


def to_wav_bytes(waveform) -> bytes:
    buf = io.BytesIO()
    sf.write(buf, waveform, SAMPLE_RATE, format="WAV", subtype="PCM_16")
    return buf.getvalue()


class Job:
    __slots__ = ("chunks", "error", "event", "remaining", "results", "voice")

    def __init__(self, text: str, voice: str):
        self.chunks = split_text(text)
        self.voice = voice
        self.results: list = [None] * len(self.chunks)
        self.remaining = len(self.chunks)
        self.event = threading.Event()
        self.error: Exception | None = None

    def audio(self):
        parts = []
        for i, wave in enumerate(self.results):
            if i:
                parts.append(GAP)
            parts.append(wave)
        return np.concatenate(parts) if parts else np.zeros(1, dtype=np.float32)


_tasks: "queuelib.Queue[tuple[Job, int]]" = queuelib.Queue()


def _worker() -> None:
    while True:
        first_job, first_idx = _tasks.get()
        batch = [(first_job, first_idx)]
        deadline = time.time() + BATCH_WINDOW
        while len(batch) < MAX_BATCH:
            remaining = deadline - time.time()
            if remaining <= 0:
                break
            try:
                task = _tasks.get(timeout=remaining)
            except queuelib.Empty:
                break
            if task[0].voice == first_job.voice:
                batch.append(task)
            else:
                _tasks.put(task)  # different voice/reference — next batch
                break
        started = time.time()
        try:
            waves = generate_batch([job.chunks[idx] for job, idx in batch], first_job.voice)
            # strict=: one wave per queued chunk; a mismatch is a bug, not
            # something to silently truncate.
            for (job, idx), wave in zip(batch, waves, strict=True):
                job.results[idx] = wave
                job.remaining -= 1
                if job.remaining == 0:
                    job.event.set()
        except Exception as exc:  # noqa: BLE001 — deliver failure to every waiter
            for job, _idx in batch:
                job.error = exc
                job.remaining -= 1
                if job.remaining == 0:
                    job.event.set()
        elapsed = time.time() - started
        audio = sum(len(w) for j, i in batch if (w := j.results[i]) is not None) / SAMPLE_RATE
        log(
            f"batch chunks={len(batch)} voice={first_job.voice} -> {audio:.1f}s audio "
            f"in {elapsed:.1f}s ({elapsed / max(audio, 0.1):.2f}x realtime)"
        )


class Handler(BaseHTTPRequestHandler):
    def _send(self, code: int, body: bytes = b"", ctype: str = "application/octet-stream"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, b'{"status":"ok"}', "application/json")
        else:
            self._send(404)

    def do_POST(self):
        if not self.path.startswith("/synthesize"):
            self._send(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            data = json.loads(self.rfile.read(length) or b"{}")
            text = (data.get("text") or "").strip()
            voice = data.get("voice") or DEFAULT_VOICE
            if voice not in VOICES:
                voice = DEFAULT_VOICE
            if not text:
                self._send(400, b'{"error":"no text"}', "application/json")
                return
            job = Job(text, voice)
            for i in range(len(job.chunks)):
                _tasks.put((job, i))
            if not job.event.wait(timeout=120):
                self._send(504, b'{"error":"timeout"}', "application/json")
                return
            if job.error is not None or any(r is None for r in job.results):
                log(f"ERROR synth voice={voice} chars={len(text)}: {job.error}")
                self._send(500, json.dumps({"error": str(job.error)}).encode(), "application/json")
                return
            self._send(200, to_wav_bytes(job.audio()), "audio/wav")
        except Exception as exc:  # noqa: BLE001
            log(f"ERROR handler: {exc}")
            self._send(500, json.dumps({"error": str(exc)}).encode(), "application/json")

    def log_message(self, format: str, *args: object) -> None:
        """Silence BaseHTTPRequestHandler's stderr access log.

        The signature must match the base class exactly — narrowing it to
        `*args` makes `format` position-only, which pyright/Pylance flags as an
        incompatible override. Requests are logged by do_POST and the worker.
        """


if __name__ == "__main__":
    threading.Thread(target=_worker, daemon=True).start()
    _load_reference_codes()
    warm_start = time.time()
    try:
        if DEVICE == "cuda" and CONFIG.compile:
            _compile_hot_paths()
        # Compile every bucket width up front so no real request ever stalls
        # waiting for a new shape to compile.
        for width in BATCH_BUCKETS:
            generate_batch(["Warming up the model."] * width, DEFAULT_VOICE)
        log(f"warmup done in {time.time() - warm_start:.1f}s")
    except Exception as exc:  # noqa: BLE001
        log(f"warmup skipped: {exc}")
    log(f"ready on http://{HOST}:{PORT}  (batch<={MAX_BATCH}, chunk~{CHUNK_CHARS}ch)")

    class Server(ThreadingHTTPServer):
        daemon_threads = True  # don't let request threads block interpreter exit
        allow_reuse_address = True

    server = Server((HOST, PORT), Handler)

    def shutdown(signum, _frame):
        # serve_forever() polls a flag that shutdown() sets, so shutdown() must be
        # called from a DIFFERENT thread — calling it here would deadlock.
        log(f"signal {signal.Signals(signum).name} — draining requests…")
        threading.Thread(target=server.shutdown, daemon=True).start()

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, shutdown)

    try:
        server.serve_forever()
    finally:
        server.server_close()
        log("stopped")
