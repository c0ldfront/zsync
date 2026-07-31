/*
 * Zotero Web API v3 wire contracts.
 *
 * Everything that crosses the wire between the Zotero client and this server is
 * described here as a zod schema, with the TypeScript types inferred from it.
 * Keeping them in one place means the shapes the client actually requires are
 * documented and *checked* rather than implied by scattered object literals.
 *
 * Schemas are intentionally permissive on the way IN (the client sends far more
 * item fields than we model, and unknown keys must survive a round-trip) and
 * exact on the way OUT (where the client's parser is strict and a wrong shape
 * silently breaks sync — see the notes on individual schemas).
 */

import { z } from "zod";

// ------------------------------------------------------------------ objects

/** Object types this server stores. */
export const ObjectTypeSchema = z.enum(["item", "collection", "search"]);
export type ObjectType = z.infer<typeof ObjectTypeSchema>;

export const PluralTypeSchema = z.enum(["items", "collections", "searches"]);
export type PluralType = z.infer<typeof PluralTypeSchema>;

/**
 * A Zotero object's `data` payload. Loose: the client sends dozens of item-type
 * specific fields, and partial updates (e.g. only `lastRead`) must round-trip
 * without losing anything, so unknown keys are preserved.
 */
export const ZoteroDataSchema = z.looseObject({
	key: z.string(),
	version: z.number(),
	itemType: z.string().optional(),
	parentItem: z.string().optional(),
	deleted: z.boolean().optional(),
});
export type ZoteroData = z.infer<typeof ZoteroDataSchema>;

/** Upload request body: the client always POSTs an array of objects. */
export const UploadRequestSchema = z.array(ZoteroDataSchema);
export type UploadRequest = z.infer<typeof UploadRequestSchema>;

/**
 * Upload response. The client indexes `successful`/`unchanged` by the object's
 * position in the batch it sent and throws "Key mismatch" if a key doesn't line
 * up, so the index keys here are batch positions as strings.
 */
export const UploadResultSchema = z.object({
	successful: z.record(
		z.string(),
		z.object({ key: z.string(), version: z.number(), data: ZoteroDataSchema }),
	),
	success: z.record(z.string(), z.string()),
	unchanged: z.record(z.string(), z.never()),
	failed: z.record(z.string(), z.never()),
});
export type UploadResult = z.infer<typeof UploadResultSchema>;

/** A full object as returned by GET .../items?itemKey=… */
export const ApiObjectSchema = z.object({
	key: z.string(),
	version: z.number(),
	library: z.object({
		type: z.literal("user"),
		id: z.number(),
		name: z.string(),
	}),
	links: z.record(z.string(), z.unknown()),
	meta: z.record(z.string(), z.unknown()),
	data: ZoteroDataSchema,
});
export type ApiObject = z.infer<typeof ApiObjectSchema>;

/** GET .../{items,collections,…}?format=versions -> { key: version }. */
export const VersionsMapSchema = z.record(z.string(), z.number());
export type VersionsMap = z.infer<typeof VersionsMapSchema>;

/** GET .../deleted?since=N. Every bucket must be present, even when empty. */
export const DeletedResultSchema = z.object({
	collections: z.array(z.string()),
	searches: z.array(z.string()),
	items: z.array(z.string()),
	tags: z.array(z.string()),
	settings: z.array(z.string()),
});
export type DeletedResult = z.infer<typeof DeletedResultSchema>;

// ----------------------------------------------------------------- settings

export const StoredSettingSchema = z.object({
	value: z.unknown(),
	version: z.number(),
});
export type StoredSetting = z.infer<typeof StoredSettingSchema>;

/** POST .../settings body: { key: {value: …} } (a bare value is tolerated). */
export const SettingsUploadSchema = z.record(z.string(), z.unknown());
export type SettingsUpload = z.infer<typeof SettingsUploadSchema>;

// ------------------------------------------------------------------- access

export const AccessSchema = z.object({
	user: z.object({
		library: z.boolean(),
		notes: z.boolean(),
		write: z.boolean(),
		files: z.boolean(),
	}),
	groups: z.record(z.string(), z.object({ library: z.boolean(), write: z.boolean() })),
});
export type Access = z.infer<typeof AccessSchema>;

/**
 * GET /keys/current. `emails` must be an array of STRINGS — the sync pane renders
 * each with `label.value = email`, so objects show up as "[object Object]".
 */
export const KeyInfoSchema = z.object({
	key: z.string(),
	userID: z.number(),
	username: z.string(),
	displayName: z.string(),
	email: z.string(),
	emails: z.array(z.string()),
	access: AccessSchema,
});
export type KeyInfo = z.infer<typeof KeyInfoSchema>;

/** POST /keys/sessions -> the client opens `loginURL`, then polls the token. */
export const LoginSessionStartSchema = z.object({
	sessionToken: z.string(),
	loginURL: z.string(),
});
export type LoginSessionStart = z.infer<typeof LoginSessionStartSchema>;

/** GET /keys/sessions/:token — all four fields are required on "completed". */
export const LoginSessionStatusSchema = z.object({
	status: z.enum(["completed", "cancelled", "pending"]),
	apiKey: z.string(),
	userID: z.number(),
	username: z.string(),
	displayName: z.string(),
});
export type LoginSessionStatus = z.infer<typeof LoginSessionStatusSchema>;

// -------------------------------------------------------------------- files

/**
 * POST .../items/:key/file — form-urlencoded. Either an upload authorization
 * request (md5/filename/filesize/mtime) or the post-upload registration
 * (`upload=<key>`).
 */
export const FileAuthFormSchema = z.object({
	upload: z.string().optional(),
	md5: z.string().optional(),
	filename: z.string().optional(),
	filesize: z.coerce.number().optional(),
	mtime: z.coerce.number().optional(),
});
export type FileAuthForm = z.infer<typeof FileAuthFormSchema>;

/** Upload authorization response: a ticket, or "we already have this file". */
export const FileUploadTicketSchema = z.object({
	uploadKey: z.string(),
	url: z.string(),
	contentType: z.string(),
	prefix: z.string(),
	suffix: z.string(),
});
export const FileExistsSchema = z.object({ exists: z.literal(1) });
export type FileUploadTicket = z.infer<typeof FileUploadTicketSchema>;

/** Metadata stored for an attachment whose bytes we hold. */
export const FileMetaSchema = z.object({
	md5: z.string(),
	mtime: z.number(),
	filename: z.string(),
	contentType: z.string(),
	size: z.number(),
	version: z.number(),
});
export type FileMeta = z.infer<typeof FileMetaSchema>;

// ---------------------------------------------------------------------- tts

/**
 * GET /tts/voices — the reader's "format=2" shape. Grouped by tier, and each
 * locale lists voice ids; the client builds one picker entry per voice×locale,
 * so locales should use primary subtags only ("en", not en-US *and* en-GB).
 */
export const TtsVoicesSchema = z.object({
	standard: z.array(
		z.object({
			creditsPerMinute: z.number(),
			segmentGranularity: z.string(),
			sentenceDelay: z.number(),
			locales: z.record(
				z.string(),
				z.object({ default: z.array(z.string()), other: z.array(z.string()) }),
			),
			voices: z.record(z.string(), z.object({ label: z.string() })),
		}),
	),
});
export type TtsVoices = z.infer<typeof TtsVoicesSchema>;

/** POST /tts/speak body. */
export const TtsSpeakRequestSchema = z.object({
	voice: z.string().optional(),
	text: z.string(),
});
export type TtsSpeakRequest = z.infer<typeof TtsSpeakRequestSchema>;

export const TtsCreditsSchema = z.object({
	standardCreditsRemaining: z.number(),
	premiumCreditsRemaining: z.number(),
});
export type TtsCredits = z.infer<typeof TtsCreditsSchema>;

// ------------------------------------------------------------------ helpers

/**
 * Parse untrusted input, returning `null` instead of throwing.
 * Wire data from the client is best-effort: a malformed body should degrade to
 * "nothing to do", never take the server down mid-sync.
 */
export function safeParse<T>(schema: z.ZodType<T>, value: unknown): T | null {
	const result = schema.safeParse(value);
	return result.success ? result.data : null;
}
