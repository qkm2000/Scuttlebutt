// Keeps a copy of each recording outside memory until it is safely in the vault, so a crash,
// reload or quit doesn't lose the meeting. IndexedDB rather than vault files: nothing syncs
// and nothing shows up in the user's notes.

import type { SessionText } from './types';

export interface RecordingMeta {
	id: string;
	startedAt: number;
	mime: string;
	/** Missing on recordings that had none, or that an earlier version stored. */
	text?: SessionText;
}

export interface StoredRecording extends RecordingMeta {
	/** Number of chunks held. Chunks are 1s long, so this is also the approximate length. */
	chunks: number;
}

export interface RecoveryStore {
	/** Create the recording's record, or replace it. */
	begin(meta: RecordingMeta): Promise<void>;
	append(id: string, seq: number, data: Blob): Promise<void>;
	list(): Promise<StoredRecording[]>;
	/** Chunks in recording order. */
	load(id: string): Promise<Blob[]>;
	remove(id: string): Promise<void>;
	close(): void;
}

const RECORDINGS = 'recordings';
const CHUNKS = 'chunks';

export class IndexedDbRecoveryStore implements RecoveryStore {
	private db: Promise<IDBDatabase> | null = null;
	private closed = false;

	constructor(private name: string) {}

	private open(): Promise<IDBDatabase> {
		// A connection opened after close() would have nothing left to close it.
		if (this.closed) return Promise.reject(new Error('Recovery storage is closed.'));
		if (this.db) return this.db;
		const opening = new Promise<IDBDatabase>((resolve, reject) => {
			const req = window.indexedDB.open(this.name, 1);
			req.onupgradeneeded = () => {
				req.result.createObjectStore(RECORDINGS, { keyPath: 'id' });
				req.result.createObjectStore(CHUNKS, { keyPath: ['id', 'seq'] });
			};
			req.onsuccess = () => {
				const db = req.result;
				// The browser can drop the connection (e.g. its storage is cleared). Open a new one next time.
				db.onclose = () => this.forget(opening);
				db.onversionchange = () => {
					db.close();
					this.forget(opening);
				};
				resolve(db);
			};
			req.onerror = () => reject(req.error ?? new Error('Could not open recovery storage.'));
		});
		// A failed open must not be cached, or one transient error disables recovery for good.
		opening.catch(() => this.forget(opening));
		this.db = opening;
		return opening;
	}

	/** Drop a connection from the cache, unless a newer one has already taken its place. */
	private forget(connection: Promise<IDBDatabase>): void {
		if (this.db === connection) this.db = null;
	}

	private async transaction(mode: IDBTransactionMode): Promise<IDBTransaction> {
		const stores = [RECORDINGS, CHUNKS];
		const connection = this.open();
		const db = await connection;
		try {
			return db.transaction(stores, mode);
		} catch (err) {
			// Closed under us without an event yet. Reopen, once.
			if ((err as { name?: string }).name !== 'InvalidStateError') throw err;
			this.forget(connection);
			return (await this.open()).transaction(stores, mode);
		}
	}

	/** Run `work` in one transaction and resolve once it has actually committed. */
	private async run<T>(mode: IDBTransactionMode, work: (tx: IDBTransaction) => () => T): Promise<T> {
		const tx = await this.transaction(mode);
		return new Promise<T>((resolve, reject) => {
			const result = work(tx);
			tx.oncomplete = () => resolve(result());
			tx.onerror = () => reject(tx.error ?? new Error('Recovery storage failed.'));
			tx.onabort = () => reject(tx.error ?? new Error('Recovery storage was aborted.'));
		});
	}

	private range(id: string): IDBKeyRange {
		return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
	}

	begin(meta: RecordingMeta): Promise<void> {
		return this.run('readwrite', (tx) => {
			tx.objectStore(RECORDINGS).put(meta);
			return () => undefined;
		});
	}

	append(id: string, seq: number, data: Blob): Promise<void> {
		return this.run('readwrite', (tx) => {
			tx.objectStore(CHUNKS).put({ id, seq, data });
			return () => undefined;
		});
	}

	list(): Promise<StoredRecording[]> {
		return this.run('readonly', (tx) => {
			const found: StoredRecording[] = [];
			const all = tx.objectStore(RECORDINGS).getAll();
			all.onsuccess = () => {
				for (const meta of all.result as RecordingMeta[]) {
					const count = tx.objectStore(CHUNKS).count(this.range(meta.id));
					count.onsuccess = () => found.push({ ...meta, chunks: count.result });
				}
			};
			return () => found;
		});
	}

	load(id: string): Promise<Blob[]> {
		return this.run('readonly', (tx) => {
			// getAll returns records in key order, i.e. by seq.
			const req = tx.objectStore(CHUNKS).getAll(this.range(id));
			return () => (req.result as { data: Blob }[]).map((c) => c.data);
		});
	}

	remove(id: string): Promise<void> {
		return this.run('readwrite', (tx) => {
			tx.objectStore(RECORDINGS).delete(id);
			tx.objectStore(CHUNKS).delete(this.range(id));
			return () => undefined;
		});
	}

	close(): void {
		this.closed = true;
		void this.db?.then((db) => db.close()).catch(() => {});
		this.db = null;
	}
}

interface RecordingState {
	tail: Promise<void>; // last queued write; each new one chains onto it
	meta: RecordingMeta | null;
	pending: Blob[]; // chunks not stored yet, in order
	stored: number; // chunks stored by this journal, so also the next seq
	begun: boolean;
	textDirty: boolean;
	reported: boolean;
	removed: boolean;
}

export type RecoveryFailure = 'write' | 'delete';

/**
 * Orders the writes for each recording and keeps storage failures away from the caller.
 * A write that fails is kept and retried with the next one, so the stored audio is always an
 * unbroken prefix of the recording.
 */
export class RecoveryJournal {
	private recordings = new Map<string, RecordingState>();
	private closed = false;

	constructor(
		private store: RecoveryStore,
		private onError: (err: unknown, failure: RecoveryFailure) => void
	) {}

	private state(id: string): RecordingState {
		let state = this.recordings.get(id);
		if (!state) {
			state = {
				tail: Promise.resolve(),
				meta: null,
				pending: [],
				stored: 0,
				begun: false,
				textDirty: false,
				reported: false,
				removed: false,
			};
			this.recordings.set(id, state);
		}
		return state;
	}

	private report(err: unknown, failure: RecoveryFailure): void {
		console.warn('Scuttlebutt: recovery storage failed', err);
		// After close() the plugin is off and must stay quiet.
		if (!this.closed) this.onError(err, failure);
	}

	private queue(state: RecordingState): void {
		state.tail = state.tail.then(() => this.write(state));
	}

	private async write(state: RecordingState): Promise<void> {
		const meta = state.meta;
		if (!meta || state.removed) return;
		try {
			if (!state.begun || state.textDirty) {
				state.textDirty = false;
				try {
					await this.store.begin(meta);
				} catch (err) {
					state.textDirty = true;
					throw err;
				}
				state.begun = true;
			}
			while (state.pending.length > 0 && !state.removed) {
				await this.store.append(meta.id, state.stored, state.pending[0]);
				state.pending.shift();
				state.stored++;
			}
		} catch (err) {
			// Once per recording, or a full disk would raise a notice every second.
			if (state.reported) return;
			state.reported = true;
			this.report(err, 'write');
		}
	}

	/** Queue the next chunk. The recording's record is created along with its first chunk. */
	append(meta: RecordingMeta, data: Blob): void {
		const state = this.state(meta.id);
		if (this.closed || state.removed) return;
		state.meta = { ...meta, text: state.meta?.text };
		state.pending.push(data);
		this.queue(state);
	}

	/** Keep the meeting's text with its recording. Never brings back a removed one. */
	saveText(meta: RecordingMeta, text: SessionText): void {
		const state = this.state(meta.id);
		if (this.closed || state.removed) return;
		state.meta = { ...(state.meta ?? meta), text };
		state.textDirty = true;
		this.queue(state);
	}

	/** Delete a recording, after its queued writes so that no chunk reappears later. */
	remove(id: string): Promise<void> {
		const state = this.state(id);
		// The store is closing. Keeping the recording is the safe side.
		if (this.closed) return state.tail;
		state.removed = true;
		state.pending = [];
		state.tail = state.tail.then(async () => {
			try {
				await this.store.remove(id);
			} catch (err) {
				this.report(err, 'delete');
			}
		});
		return state.tail;
	}

	/** Stored recordings, counting what is still only held in memory. */
	async list(): Promise<StoredRecording[]> {
		const found = await this.store.list();
		for (const [id, state] of this.recordings) {
			if (!state.meta || state.removed || state.pending.length === 0) continue;
			const stored = found.find((r) => r.id === id);
			if (stored) stored.chunks += state.pending.length;
			else found.push({ ...state.meta, chunks: state.pending.length });
		}
		return found;
	}

	async load(id: string): Promise<Blob[]> {
		const state = this.recordings.get(id);
		await state?.tail;
		return [...(await this.store.load(id)), ...(state?.pending ?? [])];
	}

	/** Chunks of this recording that could not be stored yet. */
	unstored(id: string): number {
		return this.recordings.get(id)?.pending.length ?? 0;
	}

	/** Stop accepting writes and close the store once queued ones finish. Deletes nothing. */
	close(): void {
		this.closed = true;
		const states = [...this.recordings.values()];
		// One last try for anything that failed earlier.
		for (const s of states) if (s.pending.length > 0 || s.textDirty) this.queue(s);
		void Promise.all(states.map((s) => s.tail)).then(() => this.store.close());
	}
}
