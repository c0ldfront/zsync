# vendor/

Third-party code, fetched rather than committed — the contents here run to several
gigabytes (model weights, a Python venv, a full Zotero source clone), so only this
file is tracked. It exists so the directory is present on a fresh clone and the
relative paths in `config.toml` resolve the same way everywhere.

Populate it with:

```sh
./zsync-up.sh --setup
```

which fetches:

| path | what | why |
| --- | --- | --- |
| `Audio8_TTS/` | [Audio8-AI/Audio8_TTS](https://github.com/Audio8-AI/Audio8_TTS) (Apache-2.0) | the TTS model code |
| `Audio8_TTS/.venv/` | isolated Python 3.12 env (uv) | torch + transformers |
| `Audio8_TTS/model/audio8_tts_0_6B_preview/` | [Audio8-TTS-Preview-0.6b](https://huggingface.co/AutoArk-AI/Audio8-TTS-Preview-0.6b) weights (~3.6 GB) | Read Aloud voices |

Optionally, the Zotero client source is useful for reading the sync protocol:

```sh
git clone https://github.com/zotero/zotero.git vendor/zotero
```

**Nothing here is modified.** There are no patches to apply. The one behavioral
change we make to Audio8 — compiling its hot paths for a ~3.7× speedup — happens
at runtime inside our own process (`_compile_hot_paths` in
`server/tts/tts_service.py`) and skips itself if upstream renames those internals.
