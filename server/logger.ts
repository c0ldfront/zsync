/*
 * The entire logging concern: colored console output, a persistent appended
 * operational log (<repo-root>/.logs/…), a per-run structured request capture
 * (server/data/capture.jsonl), and a persistent, append-only log of only the
 * unhandled/unimplemented requests so gaps are easy to find and fix. All disk
 * writes go through io.ts.
 */

import { appendLine, ensureDir, resetFile } from "./io.ts";

// ANSI escape (0x1B). Built from a char code so no control character appears in
// a string/regex literal (Biome: lint/suspicious/noControlCharactersInRegex).
const ESC = String.fromCharCode(27);

type Paint = (text: string) => string;
const paint =
	(code: number): Paint =>
	(text) =>
		`${ESC}[${code}m${text}${ESC}[0m`;

export const color = {
	dim: paint(2),
	bold: paint(1),
	green: paint(32),
	yellow: paint(33),
	cyan: paint(36),
	red: paint(31),
} as const;

const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const stripAnsi = (text: string): string => text.replace(ANSI_PATTERN, "");
const stamp = (line: string): string => `${new Date().toISOString()}  ${line}\n`;

/** Extra context for a request log line. `warn` marks it unhandled/unimplemented. */
export interface RequestLog {
	note?: string;
	status?: number;
	warn?: string;
}

export interface LoggerOptions {
	/** Persistent, appended human-readable log of all requests. */
	logPath: string;
	/** Per-run structured JSONL capture of every request. */
	capturePath: string;
	/** Persistent, append-only log of ONLY unhandled/unimplemented requests. */
	unhandledPath: string;
	/** Directories to create before writing. */
	dirs: string[];
}

export class Logger {
	private seq = 0;
	private readonly logPath: string;
	private readonly capturePath: string;
	private readonly unhandledPath: string;

	constructor(options: LoggerOptions) {
		this.logPath = options.logPath;
		this.capturePath = options.capturePath;
		this.unhandledPath = options.unhandledPath;
		for (const dir of options.dirs) ensureDir(dir);
		resetFile(this.capturePath);
	}

	/** A lifecycle/info line — printed (may be colored) and persisted (plain). */
	info(message: string): void {
		console.log(message);
		appendLine(this.logPath, stamp(stripAnsi(message)));
	}

	error(err: Error): void {
		const message = `[error] ${err.stack ?? err.message}`;
		console.log(color.red(message));
		appendLine(this.logPath, stamp(message));
	}

	/** Structured JSONL record of the raw request — one line per request. */
	private capture(
		n: number,
		req: Request,
		url: URL,
		body: string,
		info: RequestLog,
	): void {
		appendLine(
			this.capturePath,
			`${JSON.stringify({
				n,
				time: new Date().toISOString(),
				method: req.method,
				path: url.pathname,
				query: Object.fromEntries(url.searchParams.entries()),
				headers: Object.fromEntries(req.headers.entries()),
				body: body || null,
				status: info.status ?? null,
				warn: info.warn ?? null,
			})}\n`,
		);
	}

	/** Colored one-liner; unhandled requests are shouted in red so they stand out. */
	private echo(
		n: number,
		method: string,
		url: URL,
		statusText: string,
		info: RequestLog,
	): void {
		const search = url.search ? color.dim(url.search) : "";
		const status = statusText ? `  ${color.dim(statusText)}` : "";
		if (info.warn) {
			console.log(
				`${color.red("⚠")} ${color.dim(`#${n}`)}  ${color.bold(color.red(method))} ` +
					`${color.red(url.pathname)}${search}${status}  ` +
					`${color.bold(color.red("UNHANDLED"))} ${color.yellow(info.warn)}`,
			);
			return;
		}
		const note = info.note ? `  ${color.yellow(info.note)}` : "";
		console.log(
			`${color.dim(`#${n}`)}  ${color.bold(color.green(method))} ` +
				`${color.cyan(url.pathname)}${search}${status}${note}`,
		);
	}

	/**
	 * Log one HTTP request everywhere it belongs: the structured capture and the
	 * console/main log always, plus the dedicated unhandled log when `warn` is set
	 * so endpoints we don't implement are easy to find.
	 */
	request(req: Request, url: URL, body: string, info: RequestLog = {}): void {
		const n = ++this.seq;
		const method = req.method.padEnd(5);
		const statusText = info.status === undefined ? "" : String(info.status);

		this.capture(n, req, url, body, info);
		this.echo(n, method, url, statusText, info);

		const suffix = info.warn
			? `  [UNHANDLED] ${info.warn}`
			: info.note
				? `  ${info.note}`
				: "";
		const status = statusText ? `  ${statusText}` : "";
		appendLine(
			this.logPath,
			stamp(`#${n}  ${method} ${url.pathname}${url.search}${status}${suffix}`),
		);

		if (info.warn) {
			const bodyNote = body ? `  body=${body.slice(0, 500)}` : "";
			appendLine(
				this.unhandledPath,
				stamp(
					`${method} ${url.pathname}${url.search}  ` +
						`status=${info.status ?? ""}  reason=${info.warn}${bodyNote}`,
				),
			);
		}
	}
}
