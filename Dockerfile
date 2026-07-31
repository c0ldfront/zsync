# syntax=docker/dockerfile:1.7
#
# Multi-stage build for the self-hosted Zotero stack. Two targets:
#
#   --target sync   Bun sync server        (small, no GPU)
#   --target tts    Audio8 TTS service     (CUDA, needs an NVIDIA GPU at runtime)
#
# Both run as a non-root user whose UID/GID you pass at build time, so files
# written into the mounted .zsync/ volume are owned by *you* on the host:
#
#   docker build --target sync --build-arg UID=$(id -u) --build-arg GID=$(id -g) .
#
# Neither image contains the model weights (3.6 GB) or your library — those are
# mounted at runtime; see docker-compose.yml.

# Pinned so a rebuild months from now produces the same stack.
ARG BUN_VERSION=1.3.14
ARG PYTHON_VERSION=3.12
ARG DEBIAN_RELEASE=bookworm

# =============================================================== sync (Bun) ===
FROM oven/bun:${BUN_VERSION}-slim AS sync-deps
WORKDIR /app/server
# Only the manifests, so dependency install caches independently of source edits.
COPY server/package.json server/bun.lock ./
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile --production

FROM oven/bun:${BUN_VERSION}-slim AS sync
ARG UID=1000
ARG GID=1000
ARG VERSION=dev
ARG REVISION=unknown

LABEL org.opencontainers.image.title="zotero-sync-server" \
      org.opencontainers.image.description="Self-hosted Zotero Web API v3 sync server" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="MIT"

# curl is only for HEALTHCHECK; drop the apt lists to keep the layer small.
RUN apt-get update \
    && apt-get install --no-install-recommends -y curl \
    && rm -rf /var/lib/apt/lists/*

# Run as the caller's UID/GID. The bun image already has uid 1000 ("bun"), so
# reuse that account when the ids match and create a new one otherwise.
RUN if [ "${GID}" != "1000" ]; then groupadd -g "${GID}" app; fi \
    && if [ "${UID}" != "1000" ]; then \
         useradd -u "${UID}" -g "${GID}" -m -s /bin/sh app; \
       else \
         usermod -u "${UID}" bun 2>/dev/null || true; \
       fi

WORKDIR /app
COPY --from=sync-deps /app/server/node_modules ./server/node_modules
COPY server/ ./server/
COPY config.example.toml ./

# The library and logs live on a mounted volume owned by the runtime user.
RUN mkdir -p /app/.zsync && chown -R "${UID}:${GID}" /app

USER ${UID}:${GID}
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=24119
EXPOSE 24119

# Bind inside the container to 0.0.0.0; publish narrowly on the host instead.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${PORT}/keys/current" >/dev/null || exit 1

# Exec form => the process is PID 1 and receives SIGTERM directly. Compose also
# sets init:true so a reaper handles orphaned children.
ENTRYPOINT ["bun", "run", "/app/server/zotero-sync-server.ts"]

# ============================================================= tts (CUDA) =====
# PyTorch's cu13 wheels bundle their own CUDA runtime, so a plain Python base is
# enough — the NVIDIA Container Toolkit injects the driver at runtime. That keeps
# this image far smaller than a full nvidia/cuda base.
FROM python:${PYTHON_VERSION}-slim-${DEBIAN_RELEASE} AS tts-deps
ENV UV_LINK_MODE=copy \
    UV_PYTHON_DOWNLOADS=never
COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv
WORKDIR /opt/venv-build
# Match vendor/Audio8_TTS/requirements.txt; kept inline so the build doesn't
# depend on the vendor checkout existing.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv venv /opt/venv --python "$(which python)" \
    && VIRTUAL_ENV=/opt/venv uv pip install \
        "torch>=2.5.0" "torchaudio>=2.5.0" "transformers>=4.57.0,<5" \
        "numpy>=1.26" "soundfile>=0.12" "safetensors>=0.4" "tqdm>=4.66"

FROM python:${PYTHON_VERSION}-slim-${DEBIAN_RELEASE} AS tts
ARG UID=1000
ARG GID=1000
ARG VERSION=dev
ARG REVISION=unknown

LABEL org.opencontainers.image.title="zotero-tts-service" \
      org.opencontainers.image.description="Audio8-TTS Read Aloud service for self-hosted Zotero" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="MIT"

# libsndfile: soundfile's native dependency. curl: healthcheck.
# gcc/g++: torch.compile's inductor backend generates C++ at RUNTIME and shells
# out to a compiler; without one it raises InductorError and silently falls back
# to eager, which is ~3.7x slower and risks the client's 30s request timeout.
RUN apt-get update \
    && apt-get install --no-install-recommends -y libsndfile1 curl gcc g++ \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -g "${GID}" app 2>/dev/null || true \
    && useradd -u "${UID}" -g "${GID}" -m -s /bin/sh app 2>/dev/null || true

COPY --from=tts-deps /opt/venv /opt/venv
ENV PATH="/opt/venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HF_HUB_OFFLINE=1

WORKDIR /app
COPY server/tts/ ./server/tts/
COPY config.example.toml ./

# Every cache this stack writes goes under the mounted volume, because the
# container runs with a read-only root filesystem. In particular
# `trust_remote_code=True` makes transformers write the model's custom modules
# into HF_MODULES_CACHE (derived from HF_HOME), which otherwise defaults to
# $HOME/.cache and fails with "Read-only file system". Keeping these on the
# volume also means the compile cache survives restarts.
ENV TORCHINDUCTOR_CACHE_DIR=/app/.zsync/cache/inductor \
    TRITON_CACHE_DIR=/app/.zsync/cache/triton \
    HF_HOME=/app/.zsync/cache/huggingface \
    XDG_CACHE_HOME=/app/.zsync/cache
RUN mkdir -p /app/.zsync/cache && chown -R "${UID}:${GID}" /app

USER ${UID}:${GID}
ENV TTS_HOST=0.0.0.0 \
    TTS_PORT=24130 \
    NVIDIA_VISIBLE_DEVICES=all \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility
EXPOSE 24130

# start-period is generous: the model loads and compiles every batch bucket
# before it starts serving.
HEALTHCHECK --interval=30s --timeout=5s --start-period=600s --retries=3 \
    CMD curl -fsS "http://127.0.0.1:${TTS_PORT}/health" >/dev/null || exit 1

ENTRYPOINT ["python", "/app/server/tts/tts_service.py"]
