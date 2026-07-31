# Self-hosted Zotero

A local replacement for `api.zotero.org`: your Zotero library syncs to **your own
machine** instead of Zotero's servers, and Read Aloud gets high-quality neural
voices generated locally on your GPU.

Two processes, both started by one script:

| service | what it does | default |
| --- | --- | --- |
| **sync server** (Bun + TypeScript) | Zotero Web API v3 — login, items, collections, settings, attachment files | `127.0.0.1:24119` |
| **TTS service** (Python + Audio8-TTS) | Read Aloud voices, generated on the GPU | `127.0.0.1:24130` |

Nothing leaves your machine. Verified against **Zotero 9.0.6**.

## Quick start

```sh
./zsync-up.sh --setup   # one time: deps, venv, model weights (~3.6 GB)
./zsync-up.sh           # every other time
```

Then point Zotero at it — **Settings → Advanced → Config Editor**:

| Preference | Value |
| --- | --- |
| `extensions.zotero.api.url` | `http://127.0.0.1:24119/` |
| `extensions.zotero.streaming.enabled` | `false` |

Restart Zotero, then **Settings → Sync → Sign in**. Login auto-approves (a local
page opens; close it) and sync runs against your server.

> Already signed into a zotero.org account? **Unlink Account** first — this server
> issues its own user ID, so Zotero would otherwise treat it as an account switch.

```sh
./zsync-up.sh --status      # what's up
./zsync-up.sh --stop        # stop both
./zsync-up.sh --sync-only   # sync server only (no GPU needed)
```

## Docker

```sh
HOST_UID=$(id -u) HOST_GID=$(id -g) docker compose up -d --build
docker compose logs -f
docker compose down          # SIGTERM, then waits out stop_grace_period
docker compose up -d sync    # sync only, no GPU needed
```

Notes on how it's set up:

- **UID/GID** are build args (named `HOST_UID`/`HOST_GID` because bash makes
  `UID` readonly), so files written into `.zsync/` are owned by *you* rather than
  by root. Put them in `.env` — see `.env.example` — and plain
  `docker compose up -d --build` picks them up.
- **GPU** passthrough uses the standard `deploy.resources.reservations.devices`
  block and needs the NVIDIA Container Toolkit
  (`sudo nvidia-ctk runtime configure --runtime=docker`). PyTorch's cu13 wheels
  ship their own CUDA runtime, so the image is a plain Python base rather than a
  multi-gigabyte `nvidia/cuda` one.
- **Shutdown** is graceful: both services trap `SIGTERM`, stop accepting, and let
  in-flight work finish (`stop_grace_period` is 30s for sync, 60s for TTS since a
  generation can be mid-flight). `init: true` reaps orphans.
- **Ports bind to `127.0.0.1` only.** There's no real authentication here — put it
  behind an authenticating TLS proxy before exposing it to a network.
- **Model weights and your library are never baked into an image**; both are
  mounted, so images stay small and rebuilds don't touch your data.
- The **compile cache** is persisted to `.zsync/cache/`, so only the first
  container start pays torch.compile's few-minute warmup.

## Requirements

- [Bun](https://bun.sh) — the sync server.
- For TTS only: [uv](https://astral.sh/uv), Python 3.12, and an NVIDIA GPU
  (~4 GB VRAM). Set `tts.enabled = false` in `config.toml` to skip it entirely.

## Configuration

Everything lives in **`config.toml`** at the repo root (copied from
`config.example.toml` on first run) and is read by *both* services — Bun parses it
with native `Bun.TOML`, Python with the stdlib `tomllib`.

Precedence is **defaults → `config.toml` → environment variables**, so
`PORT=9000 ./zsync-up.sh` overrides the file without editing it.

```toml
[paths]
data = ".zsync"   # all runtime state: store.json, files/, logs/, run/

[sync]
host = "127.0.0.1"
port = 24119

[tts]
enabled = true
compile = true    # ~3.7x faster generation, costs a few min at startup
```

See `config.example.toml` for every option, each documented inline.

## What syncs

- **Library data** — items, collections, saved searches, tags, notes, settings,
  and deletions, with the version bookkeeping Zotero's sync protocol requires.
- **Attachment files** — PDFs and snapshots upload and download via Zotero's file
  protocol; bytes are stored under `.zsync/files/`.
- **Full-text index** and **retraction checks** are answered so sync completes;
  neither is a real service here.

Read Aloud voices are cloned from reference clips so the whole document is read in
one consistent voice — see [`server/tts/README.md`](server/tts/README.md).

### Not covered

Group libraries, real-time streaming push (Zotero polls instead), and Read Aloud's
paid `tts/*` cloud endpoints. Note that **PDF metadata retrieval and open-access
lookups still contact `services.zotero.org`** — those use a different host that
`api.zotero.url` doesn't redirect. Disable them in Zotero's settings if you want
full network isolation.

## Layout

```
config.toml            # shared configuration (git-ignored; see config.example.toml)
zsync-up.sh           # start/stop/status
.zsync/                # ALL runtime state, git-ignored:
  store.json           #   library metadata
  files/               #   attachment bytes
  logs/                #   operational logs
  run/                 #   pid files
server/
  zotero-sync-server.ts  # config, identity, route table
  contracts.ts           # every wire shape, as zod schemas
  store.ts               # Library domain — sync state, persisted
  http.ts                # typed transport: Reply<T>, route<TBody,TResult>()
  config.ts              # ConfigService<T> — TOML + env
  io.ts                  # all filesystem access, path containment
  logger.ts              # console + .zsync/logs + request capture
  tts/                   # Audio8 TTS service, voices, its own README
vendor/                # Audio8_TTS (+ optional zotero source) — not modified
```

Two conventions worth knowing:

- **`io.ts` owns the filesystem.** Nothing else builds a path. Directories resolve
  their children and refuse anything that escapes the root, so attachment keys
  arriving from URLs can't reach outside `.zsync/`.
- **`contracts.ts` owns the wire.** The shapes Zotero actually requires are zod
  schemas, validated at runtime, rather than object literals scattered across
  handlers.

## Logs

```sh
tail -f .zsync/logs/zotero-sync-server.log     # every request
tail -f .zsync/logs/zotero-sync-unhandled.log  # only what we DON'T implement yet
tail -f .zsync/logs/tts-service.log            # model timing per batch
```

The **unhandled log** is the useful one: any endpoint Zotero calls that this server
doesn't implement is answered benignly and recorded there with a reason, so gaps
surface immediately instead of failing silently. Several features here were found
exactly that way.

## Vendored code

`vendor/` holds upstream projects, cloned unmodified — there are no patches to
apply. The Audio8 model's hot paths *are* wrapped at runtime for a ~3.7× speedup
(see `_compile_hot_paths` in `server/tts/tts_service.py`), but that happens in our
process, not on their files, and it skips itself if upstream renames those
internals.

## Caveats

This is a personal-scale proof of concept, not production infrastructure. It's a
single-user server with no authentication beyond a fixed key, and `.zsync/` is
**not a backup** — keep Zotero's own data directory backed up as usual. For a
multi-user deployment, use a community `dataserver`/`zotprime` stack instead.
