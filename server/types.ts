/*
 * Internal persistence types — the shape of what we keep on disk
 * (<data>/store.json) plus the identity this server presents.
 *
 * Anything that crosses the wire is defined in contracts.ts as a zod schema and
 * imported from there directly. This file deliberately re-exports nothing, so
 * every type has exactly one home: wire shapes in contracts.ts, stored shapes
 * here.
 */

import type {
	Access,
	FileMeta,
	ObjectType,
	StoredSetting,
	ZoteroData,
} from "./contracts.ts";

export interface StoredObject {
	data: ZoteroData;
	version: number;
	deleted: boolean;
}

export interface DeletionEntry {
	/** Settings are deleted by key too, but aren't one of the object types. */
	type: ObjectType | "setting";
	key: string;
	version: number;
}

/** The full persisted state — one user library. */
export interface Store {
	version: number;
	settings: Record<string, StoredSetting>;
	objects: Record<ObjectType, Record<string, StoredObject>>;
	deleteLog: DeletionEntry[];
	files: Record<string, FileMeta>;
}

/** The account this server reports to the client (from config.toml). */
export interface MockIdentity {
	apiKey: string;
	userID: number;
	username: string;
	displayName: string;
	email: string;
	access: Access;
}
