#!/usr/bin/env bash
#
# Bring up the self-hosted Zotero stack:
#   - sync server  (Bun)    http://<sync.host>:<sync.port>
#   - TTS service  (Python) http://<tts.host>:<tts.port>   [if tts.enabled]
#
# Usage:
#   ./zsync-up.sh              start both, wait until healthy
#   ./zsync-up.sh --setup      one-time vendor setup (clone, venv, model), then start
#   ./zsync-up.sh --sync-only  start only the sync server (no GPU needed)
#   ./zsync-up.sh --stop       stop whatever is running
#   ./zsync-up.sh --status     show what's up
#   ./zsync-up.sh --check      lint + typecheck + python syntax, no services started
#   ./zsync-up.sh --foreground run the sync server in the foreground (Ctrl-C to quit)
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

DATA_DIR="$ROOT/.zsync"
LOG_DIR="$DATA_DIR/logs"
RUN_DIR="$DATA_DIR/run"
AUDIO8_DIR="$ROOT/vendor/Audio8_TTS"
VENV_PY="$AUDIO8_DIR/.venv/bin/python"
MODEL_REPO="https://huggingface.co/AutoArk-AI/Audio8-TTS-Preview-0.6b"
AUDIO8_REPO="https://github.com/Audio8-AI/Audio8_TTS.git"

mkdir -p "$LOG_DIR" "$RUN_DIR"

c_red()  { printf '\033[31m%s\033[0m\n' "$*"; }
c_grn()  { printf '\033[32m%s\033[0m\n' "$*"; }
c_dim()  { printf '\033[2m%s\033[0m\n' "$*"; }
c_bold() { printf '\033[1m%s\033[0m\n' "$*"; }
die()    { c_red "error: $*" >&2; exit 1; }

# --- read config (Bun parses the TOML; falls back to defaults if absent) -------
read_config() {
  bun -e '
    const f = Bun.file("config.toml");
    const c = (await f.exists()) ? Bun.TOML.parse(await f.text()) : {};
    const sync = c.sync ?? {}, tts = c.tts ?? {};
    const out = {
      SYNC_HOST: sync.host ?? "127.0.0.1",
      SYNC_PORT: sync.port ?? 24119,
      TTS_HOST: tts.host ?? "127.0.0.1",
      TTS_PORT: tts.port ?? 24130,
      TTS_ENABLED: (tts.enabled ?? true) ? "1" : "0",
      TTS_COMPILE: (tts.compile ?? true) ? "1" : "0",
      MODEL_PATH: tts.model_path ?? "vendor/Audio8_TTS/model/audio8_tts_0_6B_preview",
    };
    for (const [k, v] of Object.entries(out)) console.log(`${k}=${v}`);
  ' 2>/dev/null || true
}

port_pid() { ss -tlnp 2>/dev/null | grep ":$1 " | grep -oP 'pid=\K[0-9]+' | head -1; }
is_up()    { curl -sf -m 2 -o /dev/null "$1" 2>/dev/null; }

wait_until() { # wait_until <url> <label> <timeout-seconds>
  local url="$1" label="$2" timeout="${3:-600}" waited=0
  while ! is_up "$url"; do
    sleep 2; waited=$((waited + 2))
    if [ "$waited" -ge "$timeout" ]; then
      c_red "  $label did not come up within ${timeout}s — see $LOG_DIR"
      return 1
    fi
    [ $((waited % 30)) -eq 0 ] && c_dim "  still waiting on $label (${waited}s)…"
  done
  c_grn "  $label ready"
}

# ------------------------------------------------------------------ setup ----
do_setup() {
  c_bold "One-time setup"
  command -v bun >/dev/null || die "bun not found — install from https://bun.sh"
  command -v uv  >/dev/null || die "uv not found — install from https://astral.sh/uv"

  [ -f config.toml ] || { cp config.example.toml config.toml; c_grn "  created config.toml"; }

  if [ -d .git ] && [ "$(git config core.hooksPath || true)" != ".githooks" ]; then
    git config core.hooksPath .githooks && c_grn "  enabled pre-commit hook"
  fi

  c_dim "  installing Bun dependencies (dev types only)…"
  (cd server && bun install >/dev/null)

  if [ "${TTS_ENABLED:-1}" = "1" ]; then
    if [ ! -d "$AUDIO8_DIR/.git" ]; then
      c_dim "  cloning Audio8_TTS…"
      git clone --depth 1 "$AUDIO8_REPO" "$AUDIO8_DIR"
    fi
    if [ ! -x "$VENV_PY" ]; then
      c_dim "  creating isolated venv (python 3.12)…"
      (cd "$AUDIO8_DIR" && uv venv --python 3.12 .venv >/dev/null)
      c_dim "  installing torch + transformers (large, a few minutes)…"
      (cd "$AUDIO8_DIR" && uv pip install --python .venv/bin/python -r requirements.txt >/dev/null)
      c_dim "  installing ruff + pyright (python lint/types)…"
      (cd "$AUDIO8_DIR" && uv pip install --python .venv/bin/python ruff pyright >/dev/null)
    fi
    if [ ! -f "$ROOT/$MODEL_PATH/model.safetensors" ]; then
      c_dim "  downloading model weights (~3.6GB)…"
      git clone "$MODEL_REPO" "$ROOT/$MODEL_PATH"
    fi
  fi
  c_grn "Setup complete"
}

# ------------------------------------------------------------------ start ----
start_tts() {
  [ "${TTS_ENABLED}" = "1" ] || { c_dim "  tts disabled in config — skipping"; return 0; }
  [ -x "$VENV_PY" ] || { c_red "  tts venv missing — run ./zsync-up.sh --setup"; return 1; }
  if [ -n "$(port_pid "$TTS_PORT")" ]; then c_dim "  tts already running on $TTS_PORT"; return 0; fi

  c_dim "  starting TTS service…"
  nohup "$VENV_PY" server/tts/tts_service.py >>"$LOG_DIR/tts-service.out" 2>&1 &
  echo $! > "$RUN_DIR/tts.pid"
  [ "$TTS_COMPILE" = "1" ] && c_dim "  (compiling kernels — first start takes a few minutes)"
  wait_until "http://$TTS_HOST:$TTS_PORT/health" "TTS service" 900
}

start_sync() {
  if [ -n "$(port_pid "$SYNC_PORT")" ]; then c_dim "  sync already running on $SYNC_PORT"; return 0; fi
  c_dim "  starting sync server…"
  nohup bun run server/zotero-sync-server.ts >>"$LOG_DIR/sync-server.out" 2>&1 &
  echo $! > "$RUN_DIR/sync.pid"
  wait_until "http://$SYNC_HOST:$SYNC_PORT/keys/current" "Sync server" 60
}

do_stop() {
  local stopped=0
  for name in sync tts; do
    local pidfile="$RUN_DIR/$name.pid"
    [ -f "$pidfile" ] || continue
    local pid; pid=$(cat "$pidfile")
    if kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null && { c_grn "stopped $name (pid $pid)"; stopped=1; }; fi
    rm -f "$pidfile"
  done
  # Fall back to whatever owns the ports (e.g. started outside this script).
  for port in "$SYNC_PORT" "$TTS_PORT"; do
    local pid; pid=$(port_pid "$port")
    [ -n "$pid" ] && kill "$pid" 2>/dev/null && { c_grn "stopped process on port $port"; stopped=1; }
  done
  [ "$stopped" = 0 ] && c_dim "nothing running"
  return 0
}

do_status() {
  c_bold "Status"
  if is_up "http://$SYNC_HOST:$SYNC_PORT/keys/current"; then
    c_grn "  sync  http://$SYNC_HOST:$SYNC_PORT  up"
  else c_red "  sync  http://$SYNC_HOST:$SYNC_PORT  down"; fi
  if [ "$TTS_ENABLED" = "1" ]; then
    if is_up "http://$TTS_HOST:$TTS_PORT/health"; then
      c_grn "  tts   http://$TTS_HOST:$TTS_PORT  up"
    else c_red "  tts   http://$TTS_HOST:$TTS_PORT  down"; fi
  else c_dim "  tts   disabled in config"; fi
}

do_check() {
  c_bold "Checks"
  local failed=0
  c_dim "  biome (lint + format)…"
  (cd server && bunx biome check ..) || failed=1
  c_dim "  typescript…"
  (cd server && bunx tsc --noEmit) && c_grn "  types ok" || failed=1
  c_dim "  ruff (lint + format)…"
  local ruff="$AUDIO8_DIR/.venv/bin/ruff"
  if [ ! -x "$ruff" ] && command -v uvx >/dev/null; then ruff="uvx ruff"; fi
  if [ -x "${ruff%% *}" ] || command -v "${ruff%% *}" >/dev/null 2>&1; then
    $ruff check server/tts && c_grn "  ruff lint ok" || failed=1
    $ruff format --check server/tts >/dev/null && c_grn "  ruff format ok" || {
      c_red "  ruff format: run '$ruff format server/tts'"; failed=1; }
  else
    c_dim "  (ruff not installed — run --setup)"
  fi

  c_dim "  pyright (types)…"
  local pyright="$AUDIO8_DIR/.venv/bin/pyright"
  if [ -x "$pyright" ]; then
    "$pyright" >/dev/null 2>&1 && c_grn "  pyright ok" || { c_red "  pyright:"; "$pyright" 2>&1 | tail -15; failed=1; }
  else
    c_dim "  (pyright not installed — run --setup)"
  fi

  c_dim "  python syntax…"
  local py="${VENV_PY}"; [ -x "$py" ] || py="$(command -v python3 || true)"
  if [ -n "$py" ]; then
    "$py" -m compileall -q server/tts >/dev/null && c_grn "  python ok" || failed=1
  else
    c_dim "  (no python found — skipped)"
  fi
  c_dim "  shell syntax…"
  bash -n "$0" && c_grn "  shell ok" || failed=1
  [ "$failed" = 0 ] && c_grn "All checks passed" || c_red "Checks failed"
  return "$failed"
}

# ------------------------------------------------------------------- main ----
eval "$(read_config)"
: "${SYNC_HOST:=127.0.0.1}" "${SYNC_PORT:=24119}" "${TTS_HOST:=127.0.0.1}"
: "${TTS_PORT:=24130}" "${TTS_ENABLED:=1}" "${TTS_COMPILE:=1}"
: "${MODEL_PATH:=vendor/Audio8_TTS/model/audio8_tts_0_6B_preview}"

case "${1:---start}" in
  --setup)      do_setup; eval "$(read_config)"; start_tts || true; start_sync ;;
  --stop)       do_stop; exit 0 ;;
  --status)     do_status; exit 0 ;;
  --sync-only)  TTS_ENABLED=0; start_sync ;;
  --check)      do_check; exit $? ;;
  --foreground) exec bun run server/zotero-sync-server.ts ;;
  --start|"")
    command -v bun >/dev/null || die "bun not found — run ./zsync-up.sh --setup"
    [ -f config.toml ] || { cp config.example.toml config.toml; c_grn "created config.toml"; }
    c_bold "Starting self-hosted Zotero"
    start_tts || c_red "  (continuing without TTS)"
    start_sync
    ;;
  -h|--help)    sed -n '2,17p' "$0" | sed 's/^# \?//'; exit 0 ;;
  *)            die "unknown option: $1 (try --help)" ;;
esac

echo
do_status
echo
c_bold "Point Zotero at it"
echo "  Settings → Advanced → Config Editor:"
echo "    extensions.zotero.api.url            = http://$SYNC_HOST:$SYNC_PORT/"
echo "    extensions.zotero.streaming.enabled  = false"
echo
c_dim "  logs: $LOG_DIR   stop: ./zsync-up.sh --stop"
