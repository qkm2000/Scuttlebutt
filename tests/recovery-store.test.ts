// One contract for both stores, so the in-memory one the other tests use stays honest.
import 'fake-indexeddb/auto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forceCloseDatabase } from 'fake-indexeddb';
import { MemoryStore } from './harness';
import { IndexedDbRecoveryStore, type RecoveryStore } from '../src/recovery';

(window as unknown as { indexedDB: IDBFactory }).indexedDB = indexedDB;

interface Subject {
	store: RecoveryStore;
	/** A store on the same data, as after a restart. */
	reopen(): RecoveryStore;
	/** Drop the connection the way the browser can, without the store asking. */
	forceClose(): Promise<void>;
}

let databases = 0;
const connection = (store: RecoveryStore) => (store as unknown as { db: Promise<IDBDatabase> | null }).db;
const indexedDbStore = () => new IndexedDbRecoveryStore(`contract-${++databases}`);

const subjects: Record<string, () => Subject> = {
	memory: () => {
		const store = new MemoryStore();
		return { store, reopen: () => store, forceClose: async () => {} };
	},
	IndexedDB: () => {
		const name = `contract-${++databases}`;
		const store = new IndexedDbRecoveryStore(name);
		return {
			store,
			reopen: () => {
				store.close();
				return new IndexedDbRecoveryStore(name);
			},
			forceClose: async () => forceCloseDatabase((await connection(store)) as never),
		};
	},
};

const meta = (id: string) => ({ id, startedAt: 1, mime: 'audio/webm' });

async function fill(store: RecoveryStore, id: string, count: number): Promise<void> {
	await store.begin(meta(id));
	for (let seq = 0; seq < count; seq++) await store.append(id, seq, new Blob([`${id}${seq};`]));
}

const contents = async (store: RecoveryStore, id: string) => new Blob(await store.load(id)).text();
const expected = (id: string, count: number) => Array.from({ length: count }, (_, i) => `${id}${i};`).join('');
const counts = async (store: RecoveryStore) =>
	(await store.list()).map((r) => [r.id, r.chunks]).sort();

for (const [kind, subject] of Object.entries(subjects)) {
	test(`${kind} store: chunks stay in order past ten`, async () => {
		const { store } = subject();
		await fill(store, 'a', 12);
		assert.equal(await contents(store, 'a'), expected('a', 12));
	});

	test(`${kind} store: recordings are kept apart, counted and removed one at a time`, async () => {
		const { store } = subject();
		await fill(store, 'a', 3);
		await fill(store, 'ab', 2);
		assert.equal(await contents(store, 'a'), expected('a', 3));
		assert.deepEqual(await counts(store), [
			['a', 3],
			['ab', 2],
		]);
		await store.remove('a');
		assert.deepEqual(await counts(store), [['ab', 2]]);
		assert.equal(await contents(store, 'a'), '');
		assert.equal(await contents(store, 'ab'), expected('ab', 2));
	});

	test(`${kind} store: recordings survive a reopen`, async () => {
		const { store, reopen } = subject();
		await fill(store, 'a', 2);
		const again = reopen();
		assert.deepEqual(await counts(again), [['a', 2]]);
		assert.equal(await contents(again, 'a'), expected('a', 2));
		again.close();
	});

	test(`${kind} store: recording carries on after a forced close`, async () => {
		const { store, forceClose } = subject();
		await fill(store, 'a', 2);
		await forceClose();
		await new Promise((r) => setTimeout(r, 5)); // the close event is delivered later
		await store.append('a', 2, new Blob(['a2;']));
		assert.equal(await contents(store, 'a'), expected('a', 3));
	});
}

test('IndexedDB store: a dropped connection is forgotten as soon as the browser says so', async () => {
	const store = indexedDbStore();
	await fill(store, 'a', 1);
	forceCloseDatabase((await connection(store)) as never);
	await new Promise((r) => setTimeout(r, 5));
	assert.equal(connection(store), null);
});

test('IndexedDB store: a connection closed without an event is reopened', async () => {
	const store = indexedDbStore();
	await fill(store, 'a', 1);
	(await connection(store))!.close();
	await store.append('a', 1, new Blob(['a1;']));
	assert.equal(await contents(store, 'a'), expected('a', 2));
});

test('IndexedDB store: it gets out of the way of a version change', async () => {
	const name = `contract-${++databases}`;
	const store = new IndexedDbRecoveryStore(name);
	await fill(store, 'a', 1);
	let blocked = false;
	await new Promise<void>((resolve, reject) => {
		const req = indexedDB.deleteDatabase(name);
		req.onblocked = () => {
			blocked = true;
			reject(new Error('blocked'));
		};
		req.onsuccess = () => resolve();
	});
	assert.equal(blocked, false);
	assert.equal(connection(store), null);
	await fill(store, 'b', 1);
	assert.deepEqual(await counts(store), [['b', 1]]);
});

test('IndexedDB store: nothing reconnects after close()', async () => {
	const store = indexedDbStore();
	await fill(store, 'a', 1);
	store.close();
	await assert.rejects(store.list(), /closed/);
	assert.equal(connection(store), null);
});
