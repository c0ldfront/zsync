/*
 * Filesystem I/O — the project's entire disk surface.
 *
 * Nothing outside this file builds a path or touches the filesystem. Callers get
 * a `Directory` rooted at an absolute path and ask it to resolve children; the
 * resolution refuses to escape its root, so untrusted input (attachment keys
 * arrive in URLs and query strings) can never reach outside the data directory.
 *
 * Whole-file JSON reads/writes go through Bun.file/Bun.write per Bun conventions;
 * line-appends and mkdir use node:fs, which Bun provides.
 */

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

/** Raised when a path would resolve outside its Directory. */
export class PathEscapeError extends Error {
	constructor(segment: string, root: string) {
		super(`refusing path outside ${root}: ${segment}`);
		this.name = "PathEscapeError";
	}
}

/**
 * An absolute directory that owns every path beneath it.
 *
 * `path()` resolves children and verifies containment, so a caller passing
 * `../../etc/passwd` (or an absolute path) gets an error rather than an escape.
 */
export class Directory {
	readonly root: string;

	constructor(root: string) {
		this.root = resolve(root);
	}

	/** Create the directory (and parents) if it doesn't exist. */
	ensure(): this {
		mkdirSync(this.root, { recursive: true });
		return this;
	}

	/** A subdirectory, resolved and contained the same way as `path()`. */
	child(name: string): Directory {
		return new Directory(this.path(name));
	}

	/**
	 * Resolve `segments` inside this directory.
	 * @throws {PathEscapeError} if the result would leave the root.
	 */
	path(...segments: string[]): string {
		for (const segment of segments) {
			if (isAbsolute(segment)) throw new PathEscapeError(segment, this.root);
		}
		const full = resolve(this.root, ...segments);
		if (full !== this.root && !full.startsWith(this.root + sep)) {
			throw new PathEscapeError(segments.join("/"), this.root);
		}
		return full;
	}

	/** Like `path()`, but returns null instead of throwing on an escape. */
	safePath(...segments: string[]): string | null {
		try {
			return this.path(...segments);
		} catch {
			return null;
		}
	}

	jsonFile<T>(name: string): JsonFile<T> {
		return new JsonFile<T>(this.path(name));
	}
}

export function ensureDir(dir: string): void {
	mkdirSync(dir, { recursive: true });
}

/** Append a single line to a file (created if absent), surviving restarts. */
export function appendLine(path: string, line: string): void {
	appendFileSync(path, line);
}

/** Truncate/create a file — used to start a fresh per-run capture. */
export function resetFile(path: string): void {
	writeFileSync(path, "");
}

/** Write binary data to a file (parent dirs are created). */
export function writeBytes(
	path: string,
	data: ArrayBuffer | Uint8Array,
): Promise<number> {
	return Bun.write(path, data);
}

/** Read a file's bytes, or null if it doesn't exist. */
export async function readBytes(path: string | null): Promise<ArrayBuffer | null> {
	if (!path) return null;
	const file = Bun.file(path);
	return (await file.exists()) ? file.arrayBuffer() : null;
}

/** A JSON-backed file with parsed reads and serialized (non-interleaving) writes. */
export class JsonFile<T> {
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly filePath: string) {}

	async read(): Promise<T | null> {
		try {
			return JSON.parse(await Bun.file(this.filePath).text()) as T;
		} catch {
			return null;
		}
	}

	/** Writes are queued so concurrent callers can't interleave on disk. */
	write(value: T): Promise<void> {
		this.chain = this.chain.then(() =>
			Bun.write(this.filePath, JSON.stringify(value, null, 2)),
		);
		return this.chain as Promise<void>;
	}
}
