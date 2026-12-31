// Where a meeting is saved: a picked folder, or an existing note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { button, click, MemoryStore, openView, record, reviewed, settle, setup, type Env } from './harness';
import { FuzzySuggestModal, MarkdownView, modals, TFile, TFolder } from './stubs/obsidian';

const OWN = '---\ntitle: "Apollo"\n---\n# Apollo\n\nMy words, $& and $1.';

async function noted(content = OWN) {
	const env = await setup();
	const note = await env.vault.create('Apollo.md', content);
	const s = Object.assign(reviewed(env), {
		title: 'Launch',
		summary: '# Launch\n\nWe ship for $& and $1.',
		participants: ['Alice', 'Bob'],
		tags: ['Product', 'Launch'],
	});
	const read = () => env.vault.contents.get(note.path)!;
	return { env, note, s, read };
}

const picker = () => modals[modals.length - 1] as FuzzySuggestModal<TFile>;

/** Choose "Record meeting in this folder" on a folder. False if it isn't offered. */
async function recordIn(env: Env, path: string): Promise<boolean> {
	let run: (() => void) | null = null;
	const item = { setTitle: () => item, setIcon: () => item, onClick: (fn: () => void) => ((run = fn), item) };
	const menu = { addItem: (fn: (i: typeof item) => void) => fn(item) };
	env.events.get('file-menu')!(menu, Object.assign(new TFolder(), { path }));
	(run as (() => void) | null)?.();
	await settle();
	return run !== null;
}

test('a meeting recorded in a folder is saved there, even if the folder moves', async () => {
	const env = await setup();
	assert.ok(await recordIn(env, 'Projects/Apollo'));
	assert.equal(await recordIn(env, 'Other'), false, 'not offered while recording');
	await env.plugin.stopRecording();
	await settle();
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	env.vault.rename('Projects', 'Work');
	const { root } = openView(env);
	assert.match(root.allText(), /Saves to folder: Work\/Apollo/);
	await env.vault.createFolder('Work/Apollo').catch(() => env.vault.files.set('Work/Apollo', new TFile()));
	await env.plugin.saveNote();
	assert.match(env.plugin.session.savedNotePath!, /^Work\/Apollo\/[^/]+\.md$/);
	assert.match(env.plugin.session.savedAudioPath!, /^Scuttlebutt\/Audio\//);

	// The next meeting follows the setting again.
	await env.plugin.startRecording();
	assert.equal(env.plugin.session.noteFolder, null);
});

test('the picked folder survives a crash, with or without typed text', async () => {
	for (const memo of ['', 'typed']) {
		const store = new MemoryStore();
		const before = await setup(store);
		await recordIn(before, 'Projects');
		before.plugin.session.memo = memo;
		before.plugin.recoveryFlow.saveDraft();
		await settle();
		(await record(before)).emit('[two]');
		await settle();

		const after = await setup(store);
		const [rec] = await store.list();
		assert.ok(await after.plugin.restoreRecording(rec));
		assert.equal(after.plugin.session.noteFolder, 'Projects');
		assert.equal(after.plugin.session.memo, memo);
	}
});

test('adding to a note keeps everything in it and appends the meeting', async () => {
	const { env, note, s, read } = await noted();
	await env.plugin.saveNote(note as never);
	assert.equal(s.error, null);
	assert.ok(read().startsWith(OWN + '\n\n# Launch\n\n**Date:** some date · **Participants:** Alice, Bob · #Product #Launch\n\n![['));
	assert.ok(read().includes('We ship for $& and $1.'));
	assert.match(read(), /> \[!note\]- Transcript/);
	assert.equal(s.savedNotePath, 'Apollo.md');
	assert.equal([...env.vault.files.keys()].filter((p) => p.endsWith('.md')).length, 1);
	const { hasUnsavedWork } = await import('../src/session-guard');
	assert.equal(hasUnsavedWork(s), false);
});

test('an empty note, and a summary without a heading', async () => {
	const { env, note, s, read } = await noted('');
	s.summary = 'plain';
	await env.plugin.saveNote(note as never);
	assert.ok(read().startsWith('# Launch\n\n**Date:**'));
	assert.match(read(), /\n\nplain\n/);
});

test('saving again updates only the section, wherever it is now', async () => {
	const { env, note, s, read } = await noted();
	await env.plugin.saveNote(note as never);
	env.vault.contents.set(note.path, `New top line\n${read()}\nWritten below.`);
	const [before] = read().split('# Launch');
	s.summary = '# Launch\n\nMoved to $& May.';
	env.plugin.requestSaveNote();
	await settle();
	click('Update');
	await settle();
	assert.ok(read().startsWith(before));
	assert.ok(read().endsWith('\nWritten below.'));
	assert.ok(read().includes('Moved to $& May.'));
	assert.ok(!read().includes('We ship'));
	assert.equal(read().match(/# Launch\n/g)!.length, 1);
});

test('a section edited by hand is never overwritten', async () => {
	const { env, note, s, read } = await noted();
	await env.plugin.saveNote(note as never);
	const edited = read().replace('We ship', 'We hope to ship');
	env.vault.contents.set(note.path, edited);
	s.summary = '# Launch\n\nSecond version.';

	await env.plugin.saveNote('replace');
	assert.match(s.error!, /just edited/);
	assert.equal(read(), edited);

	env.plugin.requestSaveNote();
	await settle();
	click('Add again');
	await settle();
	assert.equal(s.error, null);
	assert.ok(read().startsWith(edited));
	assert.match(read(), /Second version\./);
});

test('the picker lists the open note first, and does not add a meeting twice', async () => {
	const { env, note, read } = await noted();
	const old = await env.vault.create('Old.md', '');
	const recent = await env.vault.create('Recent.md', '');
	note.stat.mtime = 5;
	recent.stat.mtime = 9;
	env.plugin.app.workspace.getActiveFile = () => old as never;
	const { root } = openView(env);
	button(root, 'Add to note…').onclick!();
	assert.deepEqual(picker().getItems().map((f) => f.path), ['Old.md', 'Recent.md', 'Apollo.md']);
	let modal = picker();
	modal.close();
	modal.onChooseItem(note);
	await settle();
	const once = read();
	env.plugin.requestAddToNote();
	modal = picker();
	modal.close();
	modal.onChooseItem(note);
	await settle();
	assert.equal(read(), once);
	click('Cancel');

	// "New file" goes back to a note of its own.
	env.plugin.requestSaveNote();
	await settle();
	click('New file');
	await settle();
	assert.equal(env.plugin.session.addedSection, null);
	assert.match(env.plugin.session.savedNotePath!, /^Scuttlebutt\/Notes\//);
	assert.equal(read(), once);
});

test('words just typed into the open note are written out first', async () => {
	const { env, note, read } = await noted();
	const view = Object.assign(new MarkdownView(), {
		file: note,
		save: async () => void env.vault.contents.set(note.path, OWN + ' Just typed.'),
	});
	env.plugin.app.workspace.getLeavesOfType = (type: string) => (type === 'markdown' ? [{ view }] : []) as never;
	await env.plugin.saveNote(note as never);
	assert.ok(read().startsWith(OWN + ' Just typed.\n\n# Launch'));
});

test('a failed write leaves the note and the meeting as they were', async () => {
	const { env, note, s, read } = await noted();
	env.vault.failWrites = true;
	s.audioData = null;
	await env.plugin.saveNote(note as never);
	assert.match(s.error!, /disk full/);
	assert.equal(read(), OWN);
	assert.equal(s.savedNotePath, null);
});
