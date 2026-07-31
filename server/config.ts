/*
 * Typed configuration loading from config.toml (parsed with Bun's native TOML).
 *
 * Precedence, lowest to highest: built-in defaults -> config.toml -> environment.
 * `ConfigService<T>` is generic so any service can define its own shape; this
 * project's shape is `AppConfig` and `loadAppConfig()` wires it up.
 */

/** Recursively make every property optional — the shape a config *file* may have. */
export type DeepPartial<T> = {
	[K in keyof T]?: T[K] extends readonly unknown[]
		? T[K]
		: T[K] extends object
			? DeepPartial<T[K]>
			: T[K];
};

/** One environment-variable override: which env var, and where it lands. */
export interface EnvOverride<T> {
	env: string;
	apply: (config: T, raw: string) => void;
}

export interface ConfigServiceOptions<T> {
	/** Absolute path to the TOML file. Missing file = defaults only. */
	path: string;
	/** Complete default configuration; also defines the shape. */
	defaults: T;
	/** Applied after the file, so env always wins. */
	env?: EnvOverride<T>[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Overlay `source` onto `target`. Arrays replace wholesale rather than merge. */
function merge<T>(target: T, source: unknown): T {
	if (!isPlainObject(source)) return target;
	const out: Record<string, unknown> = {
		...(target as Record<string, unknown>),
	};
	for (const [key, value] of Object.entries(source)) {
		const existing = out[key];
		out[key] =
			isPlainObject(value) && isPlainObject(existing) ? merge(existing, value) : value;
	}
	return out as T;
}

export class ConfigService<T extends object> {
	private constructor(
		readonly values: T,
		/** Path the config was read from, or null when defaults were used. */
		readonly source: string | null,
	) {}

	/** Read the TOML file (if present), merge over defaults, then apply env overrides. */
	static async load<T extends object>(
		options: ConfigServiceOptions<T>,
	): Promise<ConfigService<T>> {
		const file = Bun.file(options.path);
		let values = options.defaults;
		let source: string | null = null;
		if (await file.exists()) {
			const text = await file.text();
			try {
				values = merge(options.defaults, Bun.TOML.parse(text));
				source = options.path;
			} catch (err) {
				const detail = err instanceof Error ? err.message : String(err);
				throw new Error(`Invalid TOML in ${options.path}: ${detail}`);
			}
		}
		for (const override of options.env ?? []) {
			const raw = Bun.env[override.env];
			if (raw !== undefined && raw !== "") override.apply(values, raw);
		}
		return new ConfigService(values, source);
	}

	get<K extends keyof T>(key: K): T[K] {
		return this.values[key];
	}
}

// ------------------------------------------------------------------ app shape

export interface IdentityConfig {
	api_key: string;
	user_id: number;
	username: string;
	display_name: string;
	email: string;
}

export interface SyncConfig {
	host: string;
	port: number;
	identity: IdentityConfig;
}

export interface VoiceConfig {
	id: string;
	label: string;
	reference: string;
	transcript: string;
	seed: number;
	default?: boolean;
}

export interface TtsConfig {
	enabled: boolean;
	host: string;
	port: number;
	model_path: string;
	compile: boolean;
	max_batch: number;
	batch_buckets: number[];
	batch_window: number;
	chunk_chars: number;
	max_new_tokens: number;
	gap_seconds: number;
	locales: string[];
	voices: VoiceConfig[];
}

export interface PathsConfig {
	/** Library metadata + attachment bytes. Relative paths resolve from the repo root. */
	data: string;
	/** Operational logs. Defaults inside the data dir so runtime state is one folder. */
	logs: string;
}

export interface AppConfig {
	paths: PathsConfig;
	sync: SyncConfig;
	tts: TtsConfig;
}

export const DEFAULT_CONFIG: AppConfig = {
	paths: {
		data: ".zsync",
		logs: ".zsync/logs",
	},
	sync: {
		host: "127.0.0.1",
		port: 24119,
		identity: {
			api_key: "SELFHOSTMOCKKEY000000000000",
			user_id: 424242,
			username: "selfhosted",
			display_name: "Self Hosted",
			email: "selfhosted@localhost",
		},
	},
	tts: {
		enabled: true,
		host: "127.0.0.1",
		port: 24130,
		model_path: "vendor/Audio8_TTS/model/audio8_tts_0_6B_preview",
		compile: true,
		max_batch: 16,
		batch_buckets: [1, 2, 4, 8, 16],
		batch_window: 0.12,
		chunk_chars: 130,
		max_new_tokens: 1024,
		gap_seconds: 0.05,
		locales: ["en", "es", "fr", "de", "it", "nl", "pl", "ja", "ko", "zh"],
		voices: [
			{
				id: "audio8-en-warm",
				label: "Audio8 Warm",
				reference: "cross_enref_zh_01.mp3",
				transcript:
					"The bakery opened before sunrise, and the first trays of bread were " +
					"already cooling beside the window.",
				seed: 42,
				default: true,
			},
		],
	},
};

/** Load this project's config from <repo-root>/config.toml. */
export function loadAppConfig(repoRoot: string): Promise<ConfigService<AppConfig>> {
	return ConfigService.load<AppConfig>({
		path: `${repoRoot}/config.toml`,
		defaults: DEFAULT_CONFIG,
		env: [
			{
				env: "HOST",
				apply: (c, v) => {
					c.sync.host = v;
				},
			},
			{
				env: "PORT",
				apply: (c, v) => {
					c.sync.port = Number(v);
				},
			},
			{
				env: "TTS_HOST",
				apply: (c, v) => {
					c.tts.host = v;
				},
			},
			{
				env: "TTS_PORT",
				apply: (c, v) => {
					c.tts.port = Number(v);
				},
			},
			{
				env: "TTS_ENABLED",
				apply: (c, v) => {
					c.tts.enabled = v !== "0";
				},
			},
			{
				env: "ZOTERO_DATA_DIR",
				apply: (c, v) => {
					c.paths.data = v;
				},
			},
		],
	});
}

/** Resolve a possibly-relative config path against the repo root. */
export function resolvePath(repoRoot: string, value: string): string {
	return value.startsWith("/") ? value : `${repoRoot}/${value}`;
}
