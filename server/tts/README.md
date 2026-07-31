# Self-hosted Read Aloud (Audio8-TTS)

Gives Zotero's **Read Aloud** high-quality neural voices from the local
[Audio8-TTS-0.6B](https://github.com/Audio8-AI/Audio8_TTS) model instead of the
robotic OS voices — entirely on your machine, nothing sent to zotero.org.

## Pieces

- `tts_service.py` — a persistent Python HTTP service that loads the Audio8
  model **once** onto the GPU and synthesizes WAV audio (`POST /synthesize`).
- The sync server's `/tts/*` routes (`zotero-sync-server.ts`) proxy Zotero's
  Read Aloud calls to it and advertise the voices.

Two processes, because the model must stay resident (per-request loading would
make Read Aloud unusable).

## Run

```sh
# 1. the sync server (as usual)
bun run server/zotero-sync-server.ts

# 2. the Audio8 TTS service (uses the isolated uv venv + GPU)
vendor/Audio8_TTS/.venv/bin/python server/tts/tts_service.py
```

The service prints `[tts] ready ...` once the model is loaded (~15s). Env vars:
`AUDIO8_MODEL` (model dir), `TTS_HOST`/`TTS_PORT` (default `127.0.0.1:24130`),
and the sync server honors `TTS_URL` to reach it.

## Use it in Zotero

Open a PDF → **Read Aloud** → voice picker → **Standard** tier → pick
*Audio8 Warm / Clear / Soft (English)*.

## Setup (already done once)

```sh
cd vendor/Audio8_TTS
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -r requirements.txt huggingface_hub
git clone https://huggingface.co/AutoArk-AI/Audio8-TTS-Preview-0.6b \
    model/audio8_tts_0_6B_preview
```

## Performance

Read Aloud gives up on a segment after **30 seconds** and shows "an unknown error
occurred", so generation has to stay comfortably ahead. Four mechanisms, measured
on an RTX 4080:

| mechanism | why |
| --- | --- |
| `torch.compile` + output cloning | **3.7× faster** per clip (6.97s → 1.88s). Generation is autoregressive — one forward pass per ~1/21.5s frame — so it's bound by per-step overhead, not math. Outputs **must** be cloned or reused compiled buffers get overwritten. |
| Batch buckets (1,2,4,8,16) | Compiled kernels are shape-specialized; an unseen batch width recompiles mid-request (cost us 53s once). Batches pad to a bucket, all pre-compiled at startup. |
| Micro-batching | The client fires 2 requests at once but one GPU runs one `generate()` at a time. A worker thread merges them into one call — nearly free, since the model uses only ~3GB even at batch=18. |
| Chunking (~130 chars) | A long paragraph would otherwise generate past the 30s limit *and* block short segments behind it. Chunks batch across requests and are concatenated back. |

Startup compiles every bucket (a few minutes, one time); after that a short
sentence is ~2s and a full paragraph ~14s. Set `TTS_COMPILE=0` to skip
compilation for a fast start at ~3.7× slower generation.

## Voices

Audio8 is a **voice-cloning** model. With no reference clip it samples a *random*
speaker per generation — so a chunked paragraph came out in a different voice
every few sentences. Each voice therefore pins a reference recording plus its
transcript (`voices/`, taken from the upstream repo's English reference set) and
the model clones that speaker for every chunk:

| voice | reference | character |
| --- | --- | --- |
| `audio8-en-warm` (default) | `cross_enref_zh_01.mp3` | warm narration |
| `audio8-en-clear` | `cross_enref_zh_03.mp3` | brighter narration |
| `audio8-en-soft` | `chaos_schism_en_01.mp3` | lower, conversational |

The three references were chosen by measuring MFCC speaker similarity across the
upstream English reference set and picking clips that are both **neutral in
delivery** (an excited or emotional reference bleeds that style into the reading)
and **distinct from each other** — several of the upstream clips turn out to be
the same speaker.

References are encoded to codec codes once at startup and reused, so cloning adds
no per-request cost. To add your own voice, drop a clean 5–10s WAV/MP3 in
`voices/`, add an entry to `VOICES` with its exact transcript, and restart.

## Notes & limits

- Read Aloud never cancels in-flight audio requests when you jump to another
  section, so abandoned work still finishes on the GPU — chunking keeps that
  bounded to a few seconds rather than a minute-long stall.
- Audio is returned as WAV. If Zotero's player rejects it, transcode to MP3 in
  `ttsSynthesize` (ffmpeg) — trivial to add.
- The three voices are seed variations of the no-reference default. Audio8's real
  strength is **zero-shot voice cloning** from a reference clip — drop in
  reference audio+text per voice to add custom/cloned voices.
- English is the best-supported preview language (also fr/de/es/it/nl/pl/ja/ko/zh).
