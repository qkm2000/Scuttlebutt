import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, Deferred, disk, record, reviewed, settle, setup, type Env } from './harness';
import { modals, notices, TFile } from './stubs/obsidian';
import { contentFingerprint } from '../src/session-guard';

const audioFiles = (env: Env) => [...env.vault.files.keys()].filter((p) => p.endsWith('.webm'));
const notes = (env: Env) => [...env.vault.files.keys()].filter((p) => p.endsWith('.md'));

test('audio is written once, even across a failed note write', async () => {
	const env = await setup();
	const s = reviewed(env);
	const create = env.vault.create.bind(env.vault);
	env.vault.create = async () => {
		throw new Error('disk full');
	};
	await env.plugin.saveNote();
	env.vault.create = create;
	await env.plugin.saveNote();
	await env.plugin.saveNote();
	assert.equal(audioFiles(env).length, 1);
	assert.match(env.vault.contents.get(s.savedNotePath!)!, new RegExp(`!\\[\\[${audioFiles(env)[0]}\\]\\]`));

	// Two clicks before the first save finishes are one save.
	const other = await setup();
	reviewed(other);
	await Promise.all([other.plugin.saveNote(), other.plugin.saveNote()]);
	assert.equal(other.plugin.session.error, null);
	assert.equal(audioFiles(other).length, 1);
	assert.equal(notes(other).length, 1);
});

test('the save command asks Replace or New, like the button', async () => {
	const env = await setup();
	const s = reviewed(env);
	await env.plugin.saveNote();
	const command = (env.plugin as unknown as { commands: { id: string; checkCallback(c: boolean): boolean }[] }).commands;
	command.find((c) => c.id === 'save-note')!.checkCallback(false);
	await settle();
	assert.equal(modals.length, 1);
	click('Replace');
	await settle();
	assert.equal(notes(env).length, 1);
	assert.equal(s.status, 'ready');
});

test('the generated heading follows the title; an edited heading is left alone', async () => {
	const env = await setup();
	const s = reviewed(env);
	const run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].resolve({ summary: 'overview', reasoning: '' });
	await run;
	s.title = 'Renamed';
	await env.plugin.saveNote();
	assert.match(env.vault.contents.get(s.savedNotePath!)!, /^# Renamed$/m);
	assert.match(s.summary, /^# Renamed\n/);
	assert.equal(s.generatedSummary, s.summary);
	assert.equal(s.savedFingerprint, contentFingerprint(s));

	s.summary = s.summary.replace('# Renamed', '# My heading');
	s.title = 'Third';
	await env.plugin.saveNote();
	assert.match(s.summary, /^# My heading\n/);
});

test('folders that differ only in case are reused, and files never collide', async () => {
	const env = await setup();
	env.vault.ignoreCase = true;
	await env.vault.createFolder('scuttlebutt');
	await env.vault.createFolder('scuttlebutt/notes');
	const s = reviewed(env);
	s.title = 'Sync';
	await env.plugin.saveNote();
	assert.equal(s.error, null);
	assert.match(s.savedNotePath!, /^scuttlebutt\/notes\//);
	assert.ok(env.vault.getAbstractFileByPath(s.savedNotePath!));

	s.title = 'SYNC';
	await env.plugin.saveNote('new');
	assert.equal(s.error, null);
	assert.match(s.savedNotePath!, / \(2\)\.md$/);
});

// ---- while the note is being written ---------------------------------------

/** Record, then start a save that stays open until the test settles it. */
async function savingRecording(env: Env) {
	await record(env);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	const s = env.plugin.session;
	s.transcript = 'typed by hand';
	const write = new Deferred<TFile>();
	env.vault.create = () => write.promise;
	const saving = env.plugin.saveNote();
	await settle();
	return { s, write, saving };
}

test('nothing replaces a meeting while its note is being saved, and a failed save loses nothing', async () => {
	const env = await setup();
	const { s, write, saving } = await savingRecording(env);
	await env.plugin.requestNewSession();
	await env.plugin.startRecording();
	await env.plugin.importFromDisk(disk());
	assert.equal(modals.length, 0);
	assert.equal(env.plugin.session, s);
	assert.match(notices.join(), /Wait for the note to finish saving/);
	write.reject(new Error('disk full'));
	await saving;
	assert.match(s.error!, /disk full/);
	assert.equal(s.transcript, 'typed by hand');
	assert.equal(env.store.recordings.size, 1);
	// Still unsaved, so "New" asks as usual.
	const reset = env.plugin.requestNewSession();
	await settle();
	assert.match(modals[0].contentEl.allText(), /not been saved/);
	click('Cancel');
	await reset;
	assert.equal(env.plugin.session, s);
});

test('the title and tags are not regenerated while the note is being saved', async () => {
	const env = await setup();
	const { s, write, saving } = await savingRecording(env);
	await env.plugin.regenerateTitle();
	await env.plugin.regenerateTags();
	assert.equal(s.status, 'saving');
	assert.equal(env.ai.titles.length, 0);
	write.resolve(Object.assign(new TFile(), { path: 'note.md' }));
	await saving;
	assert.equal(s.status, 'ready');
	assert.equal(env.store.recordings.size, 0);
});
