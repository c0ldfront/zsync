/*
 * Typed HTTP layer. `Reply<T>` separates a route's typed payload from transport;
 * `route<TBody, TResult>()` wraps a typed handler into a Bun route handler that
 * reads/parses the body, logs the request (with status + any unhandled marker),
 * and stamps Zotero version headers on the way out. This is the generic
 * request/response plumbing routes are built on.
 */

import type { Logger } from "./logger.ts";

/** A route's outcome: a typed payload plus status, headers, and an optional
 * `warn` reason that flags the reply as unhandled/unimplemented for logging. */
export interface Reply<T> {
	readonly status: number;
	readonly data: T;
	readonly headers: Record<string, string>;
	readonly warn?: string;
}

export const reply = <T>(
	data: T,
	status = 200,
	headers: Record<string, string> = {},
): Reply<T> => ({ data, status, headers });
export const ok = <T>(data: T, headers: Record<string, string> = {}): Reply<T> =>
	reply(data, 200, headers);
export const created = <T>(data: T): Reply<T> => reply(data, 201);
export const notModified = (): Reply<null> => reply(null, 304);
export const noContent = (): Reply<null> => reply(null, 204);
export const fail = (status: number, message: string): Reply<{ message: string }> =>
	reply({ message }, status);

/**
 * A non-fatal stub for a route or object type we haven't implemented. Returns a
 * benign response (so the client keeps moving) but carries a `warn` reason, which
 * the router logs loudly and records in the dedicated unhandled log.
 */
export function unimplemented<T = Record<string, never>>(
	reason: string,
	data: T = {} as T,
	status = 200,
): Reply<T> {
	return { data, status, headers: {}, warn: reason };
}

/** Parse a JSON request body as `T`, falling back on empty/malformed input. */
export function parseJson<T>(text: string, fallback: T): T {
	try {
		return text ? (JSON.parse(text) as T) : fallback;
	} catch {
		return fallback;
	}
}

/** Read a request body as text, transparently decompressing gzip/deflate.
 * Zotero gzip-compresses larger upload bodies (Content-Encoding: gzip); without
 * this the JSON parse fails and an upload silently becomes empty. */
export async function readBody(req: Request): Promise<string> {
	if (req.method === "GET" || req.method === "HEAD") return "";
	let buffer: ArrayBuffer;
	try {
		buffer = await req.arrayBuffer();
	} catch {
		return "";
	}
	if (buffer.byteLength === 0) return "";
	const encoding = req.headers.get("content-encoding")?.toLowerCase();
	const decoder = new TextDecoder();
	try {
		if (encoding === "gzip") return decoder.decode(Bun.gunzipSync(buffer));
		if (encoding === "deflate") return decoder.decode(Bun.inflateSync(buffer));
	} catch {
		// corrupt/unknown encoding — fall through to a raw decode
	}
	return decoder.decode(buffer);
}

/** Everything a handler needs, with a typed, already-parsed body. */
export interface RouteContext<TBody> {
	readonly req: Request;
	readonly url: URL;
	readonly params: Record<string, string>;
	readonly query: URLSearchParams;
	readonly body: TBody;
	/** The undecoded request body text (for non-JSON bodies like form-urlencoded). */
	readonly rawBody: string;
}

/** A typed route handler: takes a `TBody` request, returns a `TResult` reply. */
export type RouteHandler<TBody, TResult> = (
	ctx: RouteContext<TBody>,
) => Reply<TResult> | Response | Promise<Reply<TResult> | Response>;

export interface RouterDeps {
	log: Logger;
	/** Current library version, stamped as `Last-Modified-Version`. */
	version: () => number;
	/** Told the version a request declares, so the server never returns a lower one. */
	observeVersion: (version: number) => void | Promise<void>;
}

/** The highest library version a request declares (upload/download headers, or `since`). */
function declaredVersion(req: Request, url: URL): number {
	const n = (v: string | null): number => Number.parseInt(v ?? "", 10) || 0;
	return Math.max(
		n(req.headers.get("if-unmodified-since-version")),
		n(req.headers.get("if-modified-since-version")),
		n(url.searchParams.get("since")),
	);
}

/** Turn a typed `Reply<T>` into a Response with Zotero version headers. */
export function toResponse<T>(r: Reply<T>, version: number): Response {
	const headers: Record<string, string> = {
		"Zotero-API-Version": "3",
		"Last-Modified-Version": String(version),
		"Access-Control-Allow-Origin": "*",
		...r.headers,
	};
	if (r.data === null || r.data === undefined) {
		return new Response(null, { status: r.status, headers });
	}
	headers["Content-Type"] = "application/json";
	return new Response(JSON.stringify(r.data), { status: r.status, headers });
}

/** The library version a download request is asking about (query or header). */
export function sinceOf(ctx: RouteContext<unknown>): number {
	const q = ctx.query.get("since");
	const h = ctx.req.headers.get("if-modified-since-version");
	return Number.parseInt(q ?? h ?? "0", 10) || 0;
}

/** Wrap a typed handler into a Bun route handler. */
export function route<TBody = unknown, TResult = unknown>(
	deps: RouterDeps,
	handler: RouteHandler<TBody, TResult>,
	note?: string,
): (req: Request) => Promise<Response> {
	return async (req: Request): Promise<Response> => {
		const url = new URL(req.url);
		let bodyText = "";
		if (req.method !== "GET" && req.method !== "HEAD") {
			try {
				bodyText = await readBody(req);
			} catch {
				bodyText = "";
			}
		}
		const ctx: RouteContext<TBody> = {
			req,
			url,
			params: (req as { params?: Record<string, string> }).params ?? {},
			query: url.searchParams,
			body: parseJson<TBody>(bodyText, undefined as TBody),
			rawBody: bodyText,
		};
		const declared = declaredVersion(req, url);
		if (declared > 0) await deps.observeVersion(declared);
		const result = await handler(ctx);
		if (result instanceof Response) {
			deps.log.request(req, url, bodyText, { note, status: result.status });
			return result;
		}
		// Every JSON response carries a self `Link` header. The client's paginated
		// reader (getGroups) does `link.match(...)` and throws on a null Link header,
		// which would crash the "Choose Libraries" dialog. A handler may override it.
		const linked: Reply<TResult> = {
			...result,
			headers: { Link: `<${ctx.url.href}>; rel="self"`, ...result.headers },
		};
		const response = toResponse(linked, deps.version());
		deps.log.request(req, url, bodyText, {
			note,
			status: result.status,
			warn: result.warn,
		});
		return response;
	};
}
