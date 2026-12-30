// Keeps a copy of each recording outside memory until it is safely in the vault, so a crash,
// reload or quit doesn't lose the meeting. IndexedDB rather than vault files: nothing syncs
// and nothing shows up in the user's notes.

export interface RecordingMeta {
	id: string;
	startedAt: number;
	mime: string;
}

export interface StoredRecording extends RecordingMeta {
	/** Number of chunks held. Chunks are 1s long, so this is also the approximate length. */
	chunks: number;
}

export interface RecoveryStore {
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
	seq: number;
	failed: boolean;
	removed: boolean;
}

/**
 * Orders the writes for each recording and keeps storage failures away from the caller:
 * a broken store is reported once per recording and never interrupts recording.
 */
export class RecoveryJournal {
	private recordings = new Map<string, RecordingState>();
	private reported = new Set<string>();
	private closed = false;

	constructor(
		private store: RecoveryStore,
		private onError: (err: unknown) => void
	) {}

	private state(id: string): RecordingState {
		let state = this.recordings.get(id);
		if (!state) {
			state = { tail: Promise.resolve(), seq: 0, failed: false, removed: false };
			this.recordings.set(id, state);
		}
		return state;
	}

	private report(id: string, err: unknown): void {
		console.warn('Scuttlebutt: recovery storage failed', err);
		if (this.reported.has(id)) return;
		this.reported.add(id);
		this.onError(err);
	}

	/** Queue the next chunk. The recording's entry is created along with its first chunk. */
	append(meta: RecordingMeta, data: Blob): void {
		const state = this.state(meta.id);
		if (this.closed || state.removed) return;
		const seq = state.seq++;
		state.tail = state.tail.then(async () => {
			// After one failure keep the unbroken prefix: audio with a hole may not play.
			if (state.failed) return;
			try {
				if (seq === 0) await this.store.begin(meta);
				await this.store.append(meta.id, seq, data);
			} catch (err) {
				state.failed = true;
				this.report(meta.id, err);
			}
		});
	}

	/** Delete a recording, after its queued writes so that no chunk reappears later. */
	remove(id: string): Promise<void> {
		const state = this.state(id);
		state.removed = true;
		state.tail = state.tail.then(async () => {
			try {
				await this.store.remove(id);
			} catch (err) {
				this.report(id, err);
			}
		});
		return state.tail;
	}

	list(): Promise<StoredRecording[]> {
		return this.store.list();
	}

	async load(id: string): Promise<Blob[]> {
		await this.recordings.get(id)?.tail;
		return this.store.load(id);
	}

	/** Stop accepting chunks and close the store once queued writes finish. Deletes nothing. */
	close(): void {
		this.closed = true;
		void Promise.all([...this.recordings.values()].map((s) => s.tail)).then(() => this.store.close());
	}
}
