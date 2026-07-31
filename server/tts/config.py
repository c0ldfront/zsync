"""Configuration for the TTS service, read from the shared <repo-root>/config.toml.

Uses Python's built-in tomllib (3.11+) — no dependency. Mirrors the precedence of
the Bun side: built-in defaults -> config.toml -> environment variables.
"""

from __future__ import annotations

import os
import tomllib
from dataclasses import dataclass, field
from typing import Any

REPO_ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
CONFIG_PATH = os.environ.get("ZOTERO_CONFIG", os.path.join(REPO_ROOT, "config.toml"))

DEFAULTS: dict[str, Any] = {
    "enabled": True,
    "host": "127.0.0.1",
    "port": 24130,
    "model_path": "vendor/Audio8_TTS/model/audio8_tts_0_6B_preview",
    "compile": True,
    "max_batch": 16,
    "batch_buckets": [1, 2, 4, 8, 16],
    "batch_window": 0.12,
    "chunk_chars": 130,
    "max_new_tokens": 1024,
    "gap_seconds": 0.05,
    "locales": ["en", "es", "fr", "de", "it", "nl", "pl", "ja", "ko", "zh"],
    "voices": [
        {
            "id": "audio8-en-warm",
            "label": "Audio8 Warm",
            "reference": "cross_enref_zh_01.mp3",
            "transcript": (
                "The bakery opened before sunrise, and the first trays of bread were "
                "already cooling beside the window."
            ),
            "seed": 42,
            "default": True,
        }
    ],
}


@dataclass(frozen=True)
class Voice:
    id: str
    label: str
    reference: str
    transcript: str
    seed: int
    default: bool = False


@dataclass(frozen=True)
class TtsConfig:
    enabled: bool
    host: str
    port: int
    model_path: str  # absolute
    compile: bool
    max_batch: int
    batch_buckets: tuple[int, ...]
    batch_window: float
    chunk_chars: int
    max_new_tokens: int
    gap_seconds: float
    locales: tuple[str, ...]
    voices: tuple[Voice, ...]
    logs_dir: str
    source: str | None = None  # config file actually used, if any
    voices_dir: str = field(
        default_factory=lambda: os.path.join(REPO_ROOT, "server", "tts", "voices")
    )

    @property
    def default_voice(self) -> str:
        for voice in self.voices:
            if voice.default:
                return voice.id
        return self.voices[0].id

    def voice(self, voice_id: str | None) -> Voice:
        for candidate in self.voices:
            if candidate.id == voice_id:
                return candidate
        return self.voice(self.default_voice) if voice_id else self.voices[0]


def _env_bool(name: str, current: bool) -> bool:
    raw = os.environ.get(name)
    return current if raw is None or raw == "" else raw not in ("0", "false", "False")


def load_config(path: str = CONFIG_PATH) -> TtsConfig:
    values = dict(DEFAULTS)
    source = None
    logs_dir = ".zsync/logs"
    if os.path.exists(path):
        with open(path, "rb") as handle:
            parsed = tomllib.load(handle)
        values.update(parsed.get("tts", {}))
        logs_dir = parsed.get("paths", {}).get("logs", logs_dir)
        source = path
    if not os.path.isabs(logs_dir):
        logs_dir = os.path.normpath(os.path.join(REPO_ROOT, logs_dir))

    # Environment always wins, matching the Bun server's precedence.
    values["host"] = os.environ.get("TTS_HOST") or values["host"]
    values["port"] = int(os.environ.get("TTS_PORT") or values["port"])
    values["model_path"] = os.environ.get("AUDIO8_MODEL") or values["model_path"]
    values["compile"] = _env_bool("TTS_COMPILE", bool(values["compile"]))
    values["enabled"] = _env_bool("TTS_ENABLED", bool(values["enabled"]))

    model_path = values["model_path"]
    if not os.path.isabs(model_path):
        model_path = os.path.normpath(os.path.join(REPO_ROOT, model_path))

    voices = tuple(
        Voice(
            id=v["id"],
            label=v.get("label", v["id"]),
            reference=v["reference"],
            transcript=v["transcript"],
            seed=int(v.get("seed", 42)),
            default=bool(v.get("default", False)),
        )
        for v in values["voices"]
    )
    if not voices:
        raise ValueError("config: [[tts.voices]] must define at least one voice")

    return TtsConfig(
        enabled=bool(values["enabled"]),
        host=str(values["host"]),
        port=int(values["port"]),
        model_path=model_path,
        compile=bool(values["compile"]),
        max_batch=int(values["max_batch"]),
        batch_buckets=tuple(int(b) for b in values["batch_buckets"]),
        batch_window=float(values["batch_window"]),
        chunk_chars=int(values["chunk_chars"]),
        max_new_tokens=int(values["max_new_tokens"]),
        gap_seconds=float(values["gap_seconds"]),
        locales=tuple(str(loc) for loc in values["locales"]),
        voices=voices,
        logs_dir=logs_dir,
        source=source,
    )
