#!/usr/bin/env bun

/*
 * Minimal self-hosted Zotero sync server — native Bun, zero runtime dependencies.
 *
 * Implements just enough of the Zotero Web API v3 for the desktop client
 * (verified against Zotero 9.0.6) to log in and complete a full data sync
 * cleanly against your own machine instead of api.zotero.org. State persists to
 * <data>/store.json (see config.toml [paths]); store.ts holds the safety rules.
 *
 * Anything the client calls that isn't implemented (unknown path, method, or
 * object type) is answered benignly, logged loudly as UNHANDLED, and recorded in
 * .logs/zotero-sync-unhandled.log so gaps are easy to find and fill.
 *
 * Point Zotero at it:
 *     extensions.zotero.api.url           = http://127.0.0.1:24119/
 *     extensions.zotero.streaming.enabled = false
 */

import { loadAppConfig, resolvePath } from "./config.ts";
import {
	FileAuthFormSchema,
	type ObjectType,
	SettingsUploadSchema,
	safeParse,
	TtsSpeakRequestSchema,
	UploadRequestSchema,
} from "./contracts.ts";
import type { Reply, RouteContext, RouteHandler, RouterDeps } from "./http.ts";
import {
	created,
	fail,
	noContent,
	notModified,
	ok,
	readBody,
	route,
	sinceOf,
	toResponse,
	unimplemented,
} from "./http.ts";
import { Directory, readBytes, writeBytes } from "./io.ts";
import { color, Logger } from "./logger.ts";
import { Library, PLURAL, TYPE_FROM_PLURAL } from "./store.ts";
import type { MockIdentity } from "./types.ts";

// ------------------------------------------------------------------- config
const REPO_ROOT: string = new URL("../", import.meta.url).pathname.replace(/\/$/, "");
const config = await loadAppConfig(REPO_ROOT);
const HOST: string = config.values.sync.host;
const PORT: number = config.values.sync.port;
const TTS = config.values.tts;
const TTS_URL: string = `http://${TTS.host}:${TTS.port}`; // Audio8 inference service
const dataDir = new Directory(resolvePath(REPO_ROOT, config.values.paths.data)).ensure();
const logDir = new Directory(resolvePath(REPO_ROOT, config.values.paths.logs)).ensure();
// Attachment bytes live at <data>/files/<itemKey>. Item keys arrive from URLs and
// query strings, so every lookup is resolved through this Directory, which
// refuses anything that would escape it.
const filesDir = dataDir.child("files").ensure();
const STORE_PATH: string = dataDir.path("store.json");
const CAPTURE_PATH: string = dataDir.path("capture.jsonl");
const LOG_PATH: string = logDir.path("zotero-sync-server.log");
const UNHANDLED_LOG: string = logDir.path("zotero-sync-unhandled.log");

const identity = config.values.sync.identity;
const MOCK: MockIdentity = {
	apiKey: identity.api_key,
	userID: identity.user_id,
	username: identity.username,
	displayName: identity.display_name,
	email: identity.email,
	access: {
		user: { library: true, notes: true, write: true, files: true },
		groups: { all: { library: true, write: true } },
	},
};

// ------------------------------------------------------------------- wiring
const log = new Logger({
	logPath: LOG_PATH,
	capturePath: CAPTURE_PATH,
	unhandledPath: UNHANDLED_LOG,
	dirs: [logDir.root, dataDir.root],
});
const lib = await Library.open(STORE_PATH, {
	userID: MOCK.userID,
	displayName: MOCK.displayName,
});

const deps: RouterDeps = {
	log,
	version: () => lib.version,
	observeVersion: (v) => lib.raiseVersion(v),
};
const R = <TBody = unknown, TResult = unknown>(
	handler: RouteHandler<TBody, TResult>,
	note?: string,
) => route<TBody, TResult>(deps, handler, note);

/** In-flight uploads: uploadKey -> file metadata, between auth and registration. */
interface PendingUpload {
	itemKey: string;
	md5: string;
	mtime: number;
	filename: string;
	size: number;
}
const pendingUploads = new Map<string, PendingUpload>();

// ------------------------------------------------------------------- helpers
const splitKeys = (csv: string): string[] =>
	csv
		.split(",")
		.map((k) => k.trim())
		.filter(Boolean);
const resolveType = (ctx: RouteContext<unknown>): ObjectType | undefined =>
	TYPE_FROM_PLURAL[ctx.params.type ?? ""];

/** Flag a request for an object type we don't implement (fulltext, tags, …). */
const unknownType = (ctx: RouteContext<unknown>, status = 200): Reply<unknown> =>
	unimplemented(
		`unknown-type:${ctx.params.type}`,
		status === 200 ? {} : { message: "Not found" },
		status,
	);

/**
 * Optimistic-concurrency guard for writes (`If-Unmodified-Since-Version`).
 * This is a single-client self-host, so we accept every write and let the
 * version advance instead of returning 412 on a mismatch — a 412 would otherwise
 * send the client into a download/upload conflict loop after any out-of-band
 * change (e.g. a server reset). Data-loss safety still lives in the download path
 * (`Library.unmodifiedSince`).
 */
function precondition(_ctx: RouteContext<unknown>): Reply<{ message: string }> | null {
	return null;
}

function versionsReply(ctx: RouteContext<unknown>, type: ObjectType, top: boolean) {
	const since = sinceOf(ctx);
	return lib.unmodifiedSince(since) ? notModified() : ok(lib.versions(type, since, top));
}

// ------------------------------------------------------------------- handlers
const keyInfo: RouteHandler<unknown, unknown> = () =>
	ok({
		key: MOCK.apiKey,
		userID: MOCK.userID,
		username: MOCK.username,
		displayName: MOCK.displayName,
		email: MOCK.email,
		// Array of strings — the sync pane renders each via `label.value = email`,
		// so objects here show up as "[object Object]".
		emails: [MOCK.email],
		access: MOCK.access,
	});

const startSession: RouteHandler<unknown, unknown> = () => {
	const token = `sess-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
	return created({
		sessionToken: token,
		loginURL: `http://${HOST}:${PORT}/mock-login?token=${token}`,
	});
};

const completeSession: RouteHandler<unknown, unknown> = () =>
	ok({
		status: "completed",
		apiKey: MOCK.apiKey,
		userID: MOCK.userID,
		username: MOCK.username,
		displayName: MOCK.displayName,
	});

const loginPage: RouteHandler<unknown, unknown> = () =>
	new Response(
		`<!doctype html><meta charset=utf-8><title>Self-hosted Zotero</title>
     <body style="font-family:system-ui;max-width:34rem;margin:4rem auto;line-height:1.5">
     <h2>&#9989; Connected to your self-hosted Zotero server</h2>
     <p>Login was auto-approved. Close this tab and return to Zotero — it will sync
     against <code>${HOST}:${PORT}</code>.</p></body>`,
		{ headers: { "Content-Type": "text/html; charset=utf-8" } },
	);

const groups: RouteHandler<unknown, unknown> = (ctx) =>
	ok(ctx.query.get("format") === "versions" ? {} : []);

const getSettings: RouteHandler<unknown, unknown> = (ctx) => {
	const since = sinceOf(ctx);
	return lib.unmodifiedSince(since) ? notModified() : ok(lib.settingsSince(since));
};

const putSettings: RouteHandler<unknown, unknown> = async (ctx) => {
	const bad = precondition(ctx);
	if (bad) return bad;
	await lib.uploadSettings(safeParse(SettingsUploadSchema, ctx.body) ?? {});
	return noContent();
};

/** DELETE /users/:id/settings?settingKey=a,b — the client expects 204. */
const deleteSettings: RouteHandler<unknown, unknown> = async (ctx) => {
	const bad = precondition(ctx);
	if (bad) return bad;
	await lib.removeSettings(splitKeys(ctx.query.get("settingKey") ?? ""));
	return noContent();
};

const deleted: RouteHandler<unknown, unknown> = (ctx) =>
	ok(lib.deletedSince(sinceOf(ctx)));

// --- Attachment file storage (ZFS protocol) ---------------------------------
// Auth (POST): "already here" ({exists:1}) or an upload ticket; also the
// post-upload registration step (body `upload=<key>`).
const fileAuth: RouteHandler<unknown, unknown> = async (ctx) => {
	const form = FileAuthFormSchema.parse(
		Object.fromEntries(new URLSearchParams(ctx.rawBody)),
	);
	const itemKey = ctx.params.key ?? "";

	const uploadKey = form.upload;
	if (uploadKey) {
		const pending = pendingUploads.get(uploadKey);
		if (!pending) return fail(400, "Unknown upload key");
		pendingUploads.delete(uploadKey);
		await lib.putFile(pending.itemKey, {
			md5: pending.md5,
			mtime: pending.mtime,
			filename: pending.filename,
			contentType: "application/octet-stream",
			size: pending.size,
		});
		return noContent();
	}

	const md5 = form.md5 ?? "";
	const existing = lib.fileMeta(itemKey);
	if (existing?.md5 === md5 && (await readBytes(filesDir.safePath(itemKey)))) {
		return ok({ exists: 1 });
	}
	const key = `up-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
	pendingUploads.set(key, {
		itemKey,
		md5,
		mtime: form.mtime ?? 0,
		filename: form.filename ?? "file",
		size: form.filesize ?? 0,
	});
	return ok({
		uploadKey: key,
		url: `http://${HOST}:${PORT}/upload?key=${key}`,
		contentType: "application/octet-stream",
		prefix: "",
		suffix: "",
	});
};

// Download (GET): 302 to the byte endpoint with the metadata headers the client's
// redirect handler requires, or 404 when we don't have the file.
const fileDownload: RouteHandler<unknown, unknown> = async (ctx) => {
	const itemKey = ctx.params.key ?? "";
	const meta = lib.fileMeta(itemKey);
	if (!meta || !(await readBytes(filesDir.safePath(itemKey)))) {
		return new Response(null, { status: 404 });
	}
	return new Response(null, {
		status: 302,
		headers: {
			Location: `http://${HOST}:${PORT}/file-content?key=${itemKey}`,
			"Zotero-File-Modification-Time": String(meta.mtime),
			"Zotero-File-MD5": meta.md5,
			"Zotero-File-Compressed": "No",
		},
	});
};

// Raw byte upload (client POSTs the file to the ticket URL). Not R-wrapped — the
// body is binary, so read the ArrayBuffer directly rather than decoding text.
async function fileUpload(req: Request): Promise<Response> {
	const url = new URL(req.url);
	const key = url.searchParams.get("key") ?? "";
	const pending = pendingUploads.get(key);
	const buffer = await req.arrayBuffer();
	const dest = pending ? filesDir.safePath(pending.itemKey) : null;
	if (dest) await writeBytes(dest, buffer);
	log.request(req, url, `<${buffer.byteLength} bytes>`, {
		note: pending ? `file bytes -> ${pending.itemKey}` : "file bytes (stale key)",
		status: 201,
	});
	return new Response(null, { status: 201 });
}

// Raw byte download (the 302 target).
async function fileContent(req: Request): Promise<Response> {
	const url = new URL(req.url);
	const key = url.searchParams.get("key") ?? "";
	const bytes = await readBytes(filesDir.safePath(key));
	log.request(req, url, "", {
		note: `file content ${key}`,
		status: bytes ? 200 : 404,
	});
	if (!bytes) return new Response(null, { status: 404 });
	return new Response(bytes, {
		status: 200,
		headers: { "Content-Type": "application/octet-stream" },
	});
}

// Full-text index. We report nothing to download (200 {} — must not be 304, the
// client's versions request has no 304 success code) and acknowledge uploads.
const fulltextVersions: RouteHandler<unknown, unknown> = () => ok({});
const fulltextUpload: RouteHandler<unknown, unknown> = () => ok({});
const fulltextForItem: RouteHandler<unknown, unknown> = () =>
	new Response(null, { status: 404 });

// Retraction-Watch check. 304 = "list unchanged since your ETag", so the client
// treats it as up to date and skips retraction processing cleanly.
const retractionList: RouteHandler<unknown, unknown> = () =>
	new Response(null, { status: 304 });
const retractionSearch: RouteHandler<unknown, unknown> = () => ok([]);

/** GET /users/:id/:type/:key — a single object, or the items/top version list. */
const getByKey: RouteHandler<unknown, unknown> = (ctx) => {
	const type = resolveType(ctx);
	if (!type) return unknownType(ctx, 404);
	const key = ctx.params.key ?? "";
	if (key === "top") return versionsReply(ctx, type, true);
	const obj = lib.objects(type, [key])[0];
	return obj ? ok(obj) : fail(404, "Not found");
};

/** GET /users/:id/:type — versions map, full-object fetch by key, or full list. */
const getCollection: RouteHandler<unknown, unknown> = (ctx) => {
	const type = resolveType(ctx);
	if (!type) return unknownType(ctx);
	const keyParam = ctx.query.get(`${type}Key`);
	if (keyParam) return ok(lib.objects(type, splitKeys(keyParam)));
	if (ctx.query.get("format") === "versions") return versionsReply(ctx, type, false);
	return ok(lib.objects(type, lib.allKeys(type)));
};

const uploadObjects: RouteHandler<unknown, unknown> = async (ctx) => {
	const bad = precondition(ctx);
	if (bad) return bad;
	const type = resolveType(ctx);
	if (!type) return unknownType(ctx, 404);
	const objs = safeParse(UploadRequestSchema, ctx.body) ?? [];
	const result = await lib.upload(type, objs);
	log.info(
		color.dim(
			`  stored ${objs.length} ${PLURAL[type]} -> library version ${lib.version}`,
		),
	);
	return ok(result);
};

const removeObjects: RouteHandler<unknown, unknown> = async (ctx) => {
	const bad = precondition(ctx);
	if (bad) return bad;
	const type = resolveType(ctx);
	if (!type) return unknownType(ctx, 404);
	await lib.remove(type, splitKeys(ctx.query.get(`${type}Key`) ?? ""));
	return noContent();
};

// --- Read Aloud (TTS) via the local Audio8 service --------------------------
// Audio8 is ONE multilingual model, so the same voices are offered for every
// supported language. This keeps Read Aloud on Audio8 no matter how Zotero
// auto-detects a paragraph's language — otherwise it flip-flops to the robotic
// OS voices (e.g. Spanish) and aborts the in-flight audio ("unknown" error).
const TTS_VOICES = {
	standard: [
		{
			creditsPerMinute: 0,
			segmentGranularity: "sentence",
			sentenceDelay: 0,
			// One entry per language using the PRIMARY SUBTAG only: the client matches
			// by base language ("en" covers en-US/en-GB/…), so listing region variants
			// too would duplicate every voice in the picker.
			locales: Object.fromEntries(
				TTS.locales.map((l) => [
					l,
					{
						default: TTS.voices.filter((v) => v.default).map((v) => v.id),
						other: TTS.voices.filter((v) => !v.default).map((v) => v.id),
					},
				]),
			),
			voices: Object.fromEntries(TTS.voices.map((v) => [v.id, { label: v.label }])),
		},
	],
};

/** Proxy a synthesis request to the local Audio8 service and return the audio. */
async function ttsSynthesize(voice: string | undefined, text: string): Promise<Response> {
	const started = Date.now();
	try {
		const res = await fetch(`${TTS_URL}/synthesize`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ voice, text }),
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			log.info(
				color.red(
					`[tts] upstream ${res.status} after ${Date.now() - started}ms: ${detail.slice(0, 200)}`,
				),
			);
			return new Response(null, { status: 502 });
		}
		const audio = await res.arrayBuffer();
		log.info(
			color.dim(
				`[tts] speak ${text.length}ch -> ${audio.byteLength}B in ${Date.now() - started}ms`,
			),
		);
		return new Response(audio, {
			status: 200,
			headers: { "Content-Type": "audio/wav" },
		});
	} catch (err) {
		log.info(
			color.red(
				`[tts] proxy error after ${Date.now() - started}ms: ${err instanceof Error ? err.message : String(err)}`,
			),
		);
		return new Response('{"error":"tts service unavailable"}', {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	}
}

const ttsVoices: RouteHandler<unknown, unknown> = () =>
	ok(TTS_VOICES, {
		"Zotero-TTS-Standard-Credits-Remaining": "999999",
		"Zotero-TTS-Premium-Credits-Remaining": "0",
	});
const ttsCredits: RouteHandler<unknown, unknown> = () =>
	ok({ standardCreditsRemaining: 999999, premiumCreditsRemaining: 0 });
const ttsSpeak: RouteHandler<unknown, unknown> = (ctx) => {
	const body = safeParse(TtsSpeakRequestSchema, ctx.body);
	if (!body?.text) return fail(400, "no text");
	return ttsSynthesize(body.voice, body.text);
};
const ttsSample: RouteHandler<unknown, unknown> = (ctx) =>
	ttsSynthesize(
		ctx.query.get("voice") ?? undefined,
		"This is a preview of the Audio8 self hosted voice.",
	);

// ------------------------------------------------------------------- server
const server = Bun.serve({
	hostname: HOST,
	port: PORT,
	routes: {
		"/mock-login": { GET: R(loginPage, "login page") },
		"/favicon.ico": { GET: () => new Response(null, { status: 204 }) },
		"/__state": { GET: R(() => ok(lib.state)) },
		"/upload": { POST: fileUpload },
		"/file-content": { GET: fileContent },

		"/keys": { POST: R(keyInfo, "create key") },
		"/keys/current": { GET: R(keyInfo, "key info"), DELETE: R(() => ok({})) },
		"/keys/sessions": { POST: R(startSession, "start login session") },
		"/keys/sessions/:token": {
			GET: R(completeSession, "login complete"),
			DELETE: R(() => ok({ status: "cancelled" })),
		},

		"/users/:id/groups": { GET: R(groups, "groups") },
		"/users/:id/settings": {
			GET: R(getSettings, "settings"),
			POST: R(putSettings, "upload settings"),
			PUT: R(putSettings, "upload settings"),
			PATCH: R(putSettings, "upload settings"),
			DELETE: R(deleteSettings, "delete settings"),
		},
		"/users/:id/deleted": { GET: R(deleted, "deleted") },
		"/users/:id/fulltext": {
			GET: R(fulltextVersions, "fulltext versions"),
			POST: R(fulltextUpload, "fulltext upload"),
		},
		"/users/:id/:type/:key/file": {
			GET: R(fileDownload, "file download"),
			POST: R(fileAuth, "file upload-auth"),
		},
		"/users/:id/:type/:key/fulltext": {
			GET: R(fulltextForItem, "item fulltext"),
		},
		"/users/:id/:type/:key": { GET: R(getByKey) },
		"/users/:id/:type": {
			GET: R(getCollection),
			POST: R(uploadObjects, "upload"),
			PUT: R(uploadObjects, "upload"),
			PATCH: R(uploadObjects, "upload"),
			DELETE: R(removeObjects, "delete"),
		},

		"/groups/:id": { GET: R(() => fail(404, "Not found"), "group meta") },
		"/retractions/list": { GET: R(retractionList, "retractions list") },
		"/retractions/search": { POST: R(retractionSearch, "retractions search") },

		"/tts/voices": { GET: R(ttsVoices, "tts voices") },
		"/tts/speak": { POST: R(ttsSpeak, "tts speak") },
		"/tts/sample": { GET: R(ttsSample, "tts sample") },
		"/tts/credits": { GET: R(ttsCredits, "tts credits") },
		"/tts/reset": { POST: R(ttsCredits, "tts reset") },
	},
	async fetch(req: Request): Promise<Response> {
		const url = new URL(req.url);
		const body = await readBody(req);
		log.request(req, url, body, { warn: "no-matching-route", status: 200 });
		return toResponse(ok({}), lib.version);
	},
	error(err: Error): Response {
		log.error(err);
		return toResponse(fail(500, err.message), lib.version);
	},
});

log.info(
	color.bold(color.cyan("Zotero self-hosted sync server")) +
		` — ${color.bold(`http://${server.hostname}:${server.port}/`)}`,
);
log.info(
	`pref  ${color.yellow("extensions.zotero.api.url")}            = http://${HOST}:${PORT}/`,
);
log.info(`pref  ${color.yellow("extensions.zotero.streaming.enabled")}  = false`);
log.info(
	`store     ${STORE_PATH}  (library version ${lib.version}, ${lib.objectCount} objects)`,
);
log.info(`logs      ${LOG_PATH}`);
log.info(`unhandled ${UNHANDLED_LOG}  ${color.dim("(gaps to implement)")}`);
log.info(`captures  ${CAPTURE_PATH}`);
log.info(color.dim("waiting for Zotero...\n"));

// Graceful shutdown: stop accepting, let in-flight requests finish (a sync may be
// mid-upload), then exit. Docker sends SIGTERM and waits `stop_grace_period`.
const DRAIN_TIMEOUT_MS = 5000;
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
	process.on(signal, () => {
		if (shuttingDown) return; // a second signal shouldn't interrupt the drain
		shuttingDown = true;
		log.info(color.dim(`\n${signal} — draining requests…`));
		// Drain in-flight requests, but don't wait on idle keep-alive connections
		// forever: force-close after DRAIN_TIMEOUT_MS so `docker stop` is quick.
		const forced = setTimeout(() => {
			log.info(color.dim("drain timed out — closing connections"));
			void server.stop(true);
		}, DRAIN_TIMEOUT_MS);
		server
			.stop()
			.then(() => {
				clearTimeout(forced);
				log.info(color.dim("stopped"));
				process.exit(0);
			})
			.catch((err: unknown) => {
				clearTimeout(forced);
				log.error(err instanceof Error ? err : new Error(String(err)));
				process.exit(1);
			});
	});
}
