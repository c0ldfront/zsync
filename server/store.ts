/*
 * The Zotero library domain: in-memory state plus the sync operations the API
 * needs, persisted via io.JsonFile. Pure data logic — no HTTP, no logging — so
 * it can be unit-tested in isolation.
 */

import type {
	ApiObject,
	DeletedResult,
	FileMeta,
	ObjectType,
	PluralType,
	StoredSetting,
	UploadResult,
	ZoteroData,
} from "./contracts.ts";
import { JsonFile } from "./io.ts";
import type { Store } from "./types.ts";

export const PLURAL: Record<ObjectType, PluralType> = {
	item: "items",
	collection: "collections",
	search: "searches",
};

export const TYPE_FROM_PLURAL: Record<string, ObjectType | undefined> = {
	items: "item",
	collections: "collection",
	searches: "search",
};

export interface LibraryOwner {
	userID: number;
	displayName: string;
}

function freshStore(): Store {
	return {
		version: 0,
		settings: {},
		objects: { item: {}, collection: {}, search: {} },
		deleteLog: [],
		files: {},
	};
}

function mergeStore(loaded: Partial<Store> | null): Store {
	const base = freshStore();
	if (!loaded) return base;
	return {
		version: loaded.version ?? base.version,
		settings: loaded.settings ?? base.settings,
		objects: { ...base.objects, ...loaded.objects },
		deleteLog: loaded.deleteLog ?? base.deleteLog,
		files: loaded.files ?? base.files,
	};
}

export class Library {
	private constructor(
		private readonly file: JsonFile<Store>,
		private store: Store,
		private readonly owner: LibraryOwner,
	) {}

	static async open(path: string, owner: LibraryOwner): Promise<Library> {
		const file = new JsonFile<Store>(path);
		return new Library(file, mergeStore(await file.read()), owner);
	}

	get version(): number {
		return this.store.version;
	}

	get state(): Store {
		return this.store;
	}

	get objectCount(): number {
		return Object.values(this.store.objects).reduce(
			(n, group) => n + Object.keys(group).length,
			0,
		);
	}

	/**
	 * True when nothing on the server is newer than `since`. Answering "unmodified"
	 * in this case both keeps re-syncs clean and prevents a reset/behind server
	 * from ever telling a client its already-synced objects were deleted.
	 */
	unmodifiedSince(since: number): boolean {
		return this.store.version <= since;
	}

	/**
	 * Ensure the version is at least `target`. The client's `libraryVersion` can
	 * never decrease, so if it declares a version ahead of ours (e.g. after the
	 * store was reset out from under it), we adopt it rather than hand back a lower
	 * number and trigger "_libraryVersion cannot decrease".
	 */
	async raiseVersion(target: number): Promise<void> {
		if (target > this.store.version) {
			this.store.version = target;
			await this.file.write(this.store);
		}
	}

	fileMeta(key: string): FileMeta | undefined {
		return this.store.files[key];
	}

	/** Record a stored attachment file's metadata and advance the version. */
	async putFile(key: string, meta: Omit<FileMeta, "version">): Promise<number> {
		const version = ++this.store.version;
		this.store.files[key] = { ...meta, version };
		await this.file.write(this.store);
		return version;
	}

	versions(type: ObjectType, since: number, top = false): Record<string, number> {
		const out: Record<string, number> = {};
		for (const [key, obj] of Object.entries(this.store.objects[type])) {
			if (obj.version <= since) continue;
			// Never advertise an item with no itemType — an incomplete record would
			// crash the client's download ("itemType property not provided"). It
			// reappears once a full upload restores it.
			if (type === "item" && !obj.data.itemType) continue;
			if (top && obj.data.parentItem) continue; // top-level items only
			out[key] = obj.version;
		}
		return out;
	}

	objects(type: ObjectType, keys: string[]): ApiObject[] {
		const out: ApiObject[] = [];
		for (const key of keys) {
			const obj = this.store.objects[type][key];
			if (!obj) continue;
			if (type === "item" && !obj.data.itemType) continue; // skip incomplete items
			out.push({
				key,
				version: obj.version,
				library: {
					type: "user",
					id: this.owner.userID,
					name: this.owner.displayName,
				},
				links: {},
				meta: {},
				data: obj.data,
			});
		}
		return out;
	}

	allKeys(type: ObjectType): string[] {
		return Object.keys(this.store.objects[type]);
	}

	settingsSince(since: number): Record<string, StoredSetting> {
		const out: Record<string, StoredSetting> = {};
		for (const [key, setting] of Object.entries(this.store.settings)) {
			if (setting.version > since)
				out[key] = { value: setting.value, version: setting.version };
		}
		return out;
	}

	deletedSince(since: number): DeletedResult {
		const out: DeletedResult = {
			collections: [],
			searches: [],
			items: [],
			tags: [],
			settings: [],
		};
		for (const entry of this.store.deleteLog) {
			if (entry.version <= since) continue;
			if (entry.type === "setting") out.settings.push(entry.key);
			else out[PLURAL[entry.type]].push(entry.key);
		}
		return out;
	}

	async upload(type: ObjectType, objs: ZoteroData[]): Promise<UploadResult> {
		const version = ++this.store.version;
		const result: UploadResult = {
			successful: {},
			success: {},
			unchanged: {},
			failed: {},
		};
		objs.forEach((obj, i) => {
			const prev = this.store.objects[type][obj.key];
			// Merge onto any existing object so a partial update (e.g. a lastRead-only
			// change when an attachment is opened) doesn't wipe itemType and the rest
			// of the item's fields.
			const data: ZoteroData = { ...(prev?.data ?? {}), ...obj, version };
			this.store.objects[type][obj.key] = {
				data,
				version,
				deleted: Boolean(data.deleted),
			};
			result.successful[i] = { key: obj.key, version, data };
			result.success[i] = obj.key;
		});
		await this.file.write(this.store);
		return result;
	}

	async uploadSettings(incoming: Record<string, unknown>): Promise<void> {
		const version = ++this.store.version;
		for (const [key, raw] of Object.entries(incoming)) {
			const value =
				raw && typeof raw === "object" && "value" in raw
					? (raw as { value: unknown }).value
					: raw;
			this.store.settings[key] = { value, version };
		}
		await this.file.write(this.store);
	}

	/** Delete synced settings by key, recording them in the delete log. */
	async removeSettings(keys: string[]): Promise<void> {
		const version = ++this.store.version;
		for (const key of keys) {
			delete this.store.settings[key];
			this.store.deleteLog.push({ type: "setting", key, version });
		}
		await this.file.write(this.store);
	}

	async remove(type: ObjectType, keys: string[]): Promise<void> {
		const version = ++this.store.version;
		for (const key of keys) {
			delete this.store.objects[type][key];
			this.store.deleteLog.push({ type, key, version });
		}
		await this.file.write(this.store);
	}
}
