# Self-hosted Zotero sync server (Bun + TypeScript)

A minimal, fully-typed implementation of the [Zotero Web API v3](https://www.zotero.org/support/dev/web_api/v3/start)
sync surface — enough for the Zotero desktop client (verified against **9.0.6**)
to log in and complete a full data sync against your own machine instead of
`api.zotero.org`. Native Bun, zero runtime dependencies.

## Run

```sh
bun install          # dev types only (@types/bun); no runtime deps
bun start            # or: bun run zotero-sync-server.ts   (PORT=… HOST=… to override)
bun run dev          # same, with --hot reload
bun run typecheck    # tsc --noEmit
```

Listens on `http://127.0.0.1:24119/`.

## Point Zotero at it

Zotero → **Settings → Advanced → Config Editor**:

| Preference | Value |
| --- | --- |
| `extensions.zotero.api.url` | `http://127.0.0.1:24119/` |
| `extensions.zotero.streaming.enabled` | `false` |

Restart Zotero, then **Settings → Sync → Sign in** (Unlink first if a zotero.org
account is linked). Login auto-approves; sync finishes with a normal checkmark.

## Layout

| File | Responsibility |
| --- | --- |
| `zotero-sync-server.ts` | Config, identity, `Bun.serve` route table, wiring |
| `store.ts` | `Library` domain — sync state + operations, persisted (pure, testable) |
| `http.ts` | Typed transport: `Reply<T>`, `route<TBody, TResult>()`, header stamping |
| `logger.ts` | The entire logger — console + `.zsync/logs/` + capture |
| `io.ts` | All filesystem I/O (nothing else touches disk) |
| `types.ts` | Shared domain types |

## What it handles

- **Data sync:** login, key info, groups, settings, collections/searches/items
  (versions, full-object fetch, upload, delete), deleted log. Upload bodies are
  gzip-decompressed; the version floor (`raiseVersion`) never hands the client a
  version below what it declares.
- **Attachment files:** the full ZFS protocol — upload (auth → POST bytes →
  register) and download (302 → bytes). File bytes are stored at
  `.zsync/files/<itemKey>`.
- **Full-text index:** upload accepted, nothing served (search index is a
  local-only nicety here).
- **Retractions:** `list` → `304`, `search` → `[]` (no Retraction-Watch service).
- **Anything unimplemented** is answered benignly and logged to
  `.zsync/logs/zotero-sync-unhandled.log` so gaps are easy to spot.

## Logs & data

- `.zsync/logs/zotero-sync-server.log` — persistent, appended, timestamped operational log (`tail -f` it).
- `.zsync/logs/zotero-sync-unhandled.log` — persistent log of only unhandled/unimplemented requests.
- `.zsync/store.json` — the synced library metadata (git-ignored).
- `.zsync/files/<itemKey>` — stored attachment bytes (git-ignored).
- `.zsync/capture.jsonl` — per-run structured dump of every request (git-ignored).

## Safety & scope

- **Never causes data loss:** the server answers `304 Not Modified` whenever its
  version isn't ahead of the client (`Library.unmodifiedSince`), so a
  reset/behind server can never tell a client its synced objects were deleted.
- Files falsely marked synced by an earlier build re-upload after
  **Settings → Sync → Reset → Reset File Sync History** in Zotero.
- A local proof-of-concept, **not durable infrastructure** — don't treat
  `.zsync/` as a backup. For production self-hosting, use a community
  `dataserver`/`zotprime` stack.
