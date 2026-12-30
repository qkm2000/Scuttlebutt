// Full review fixes around capture, recovery and unload.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, Deferred, FakeRecorder, media, MemoryStore, openView, record, reviewed, settle, setup, text, type Env } from './harness';
import { FakeEl, modals, noticeDurations, notices } from './stubs/obsidian';
import { MeetingRecorder } from '../src/recorder';
import { RecoveryJournal } from '../src/recovery';
import { newSession } from '../src/types';
import { todayStamp } from '../src/utils';

const command = (env: Env, id: string) =>
	(env.plugin as unknown as { commands: { id: string; callback(): void }[] }).commands.find((c) => c.id === id)!;
const stored = (store: MemoryStore) => [...store.recordings.values()][0];
const meta = { id: 'a', startedAt: 1, mime: 'audio/webm' };
const texts = (over: Record<string, unknown> = {}) => {
	const s = newSession();
	return Object.assign(
		{
			transcript: s.transcript,
			memo: s.memo,
			summary: s.summary,
			title: s.title,
			tags: s.tags,
			participants: s.participants,
			contextFiles: s.contextFiles,
			generatedSummary: null,
			generatedTranscript: null,
			generatedHeading: null,
		},
		over
	);
};

/** A store holding one recording from an earlier session. */
function leftover(chunks = ['a', '!'], extra: Record<string, unknown> = {}, startedAt = 1000): MemoryStore {
	const store = new MemoryStore();
	store.recordings.set('a', { ...meta, startedAt, ...extra });
	store.chunks.set(
		'a',
		chunks.map((c) => new Blob([c]))
	);
	return store;
}

// ---- unload ----------------------------------------------------------------

test('unloading while a stop is in flight uploads nothing', async () => {
	const env = await setup();
	await record(env);
	const stopping = env.plugin.stopRecording();
	env.plugin.onunload();
	await stopping;
	await settle();
	assert.equal(env.ai.transcriptions.length, 0);
	assert.equal(env.store.recordings.size, 1);
});

test('unloading aborts the transcription and nothing follows it', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.stopRecording();
	notices.length = 0;
	env.plugin.onunload();
	await settle();
	assert.equal(env.ai.transcriptions[0].signal.aborted, true);
	assert.equal(env.ai.summaries.length, 0);
	assert.deepEqual(notices, []);
});

test('unloading mid-summary stores the previous summary, not the partial one', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].resolve({ text: 'words', hasSpeakers: false });
	await settle();
	env.ai.summaries[0].resolve({ summary: 'first', reasoning: '' });
	await settle();
	const first = env.plugin.session.summary;
	void env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[1].onDelta?.('half a', '');
	env.plugin.onunload();
	await settle();
	assert.equal(env.ai.summaries[1].signal.aborted, true);
	assert.equal(stored(env.store).text?.summary, first);
});

// ---- text kept with the recording ------------------------------------------

test('typed text survives a restart along with the audio', async () => {
	const env = await setup();
	await record(env);
	Object.assign(env.plugin.session, {
		memo: 'notes',
		title: 'Sync',
		tags: ['x'],
		participants: ['Alice'],
		contextFiles: ['ctx.md'],
	});
	env.plugin.onunload();
	await settle();

	const next = await setup(env.store);
	const offering = next.plugin.offerRecovery();
	await settle();
	click('Restore');
	await offering;
	const s = next.plugin.session;
	assert.deepEqual([s.memo, s.title, s.tags, s.participants, s.contextFiles], ['notes', 'Sync', ['x'], ['Alice'], ['ctx.md']]);
	assert.match(text(s.audioData), /^\[one\]/);
});

test('generated text is stored after a run and restored with what was generated', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].resolve({ text: 'words', hasSpeakers: false });
	await settle();
	assert.equal(stored(env.store).text?.transcript, 'words');
	env.ai.summaries[0].resolve({ summary: 'short', reasoning: '' });
	await settle();
	const kept = stored(env.store).text!;
	assert.equal(kept.generatedSummary, env.plugin.session.summary);
	assert.equal(kept.generatedTranscript, 'words');
});

test('a recording with text but no audio is offered, not deleted', async () => {
	const env = await setup(leftover([], { text: texts({ memo: 'only notes' }) }));
	const offering = env.plugin.offerRecovery();
	await settle();
	assert.equal(env.store.recordings.size, 1);
	assert.match(modals[0].contentEl.allText(), /notes only/);
	click('Restore');
	await offering;
	assert.equal(env.plugin.session.memo, 'only notes');
	assert.equal(env.plugin.session.audioData, null);
	await env.plugin.saveNote();
	await settle();
	// The note holds everything there was.
	assert.equal(env.store.recordings.size, 0);
});

test('a removed recording is not brought back by a later text write', async () => {
	const store = new MemoryStore();
	const journal = new RecoveryJournal(store, () => {});
	journal.append(meta, new Blob(['1']));
	await settle();
	const removed = journal.remove('a');
	journal.saveText(meta, texts({ memo: 'late' }));
	await removed;
	await settle();
	assert.equal(store.recordings.size, 0);
});

test('text saved before the first chunk is not overwritten by it', async () => {
	const store = new MemoryStore();
	const journal = new RecoveryJournal(store, () => {});
	journal.saveText(meta, texts({ memo: 'early' }));
	journal.append(meta, new Blob(['1']));
	journal.close();
	await settle();
	assert.equal(stored(store).text?.memo, 'early');
	assert.equal(store.chunks.get('a')?.length, 1);
});

// ---- storage failures ------------------------------------------------------

test('a chunk that failed to store is written with the next one, and reported once', async () => {
	const store = new MemoryStore();
	const failures: string[] = [];
	const journal = new RecoveryJournal(store, (_e, kind) => void failures.push(kind));
	journal.append(meta, new Blob(['1']));
	await settle();
	store.failing = true;
	journal.append(meta, new Blob(['2']));
	journal.append(meta, new Blob(['3']));
	await settle();
	// Not stored yet, but not lost either.
	assert.equal((await journal.list())[0].chunks, 3);
	assert.equal(await new Blob(await journal.load('a')).text(), '123');
	store.failing = false;
	journal.append(meta, new Blob(['4']));
	await settle();
	assert.equal(await new Blob(store.chunks.get('a')).text(), '1234');
	assert.deepEqual(failures, ['write']);
});

test('a failed delete says so, even after a failed write', async () => {
	const store = new MemoryStore();
	store.failing = true;
	const env = await setup(store);
	await record(env);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	const reset = env.plugin.requestNewSession();
	await settle();
	click('Discard');
	await reset;
	await settle();
	assert.equal(notices.filter((n) => /Could not delete the stored recording/.test(n)).length, 1);
});

// ---- unreadable audio ------------------------------------------------------

test('audio that cannot be read leaves an error, and recovery brings it into the same meeting', async () => {
	const env = await setup();
	await record(env);
	env.plugin.session.memo = 'typed';
	const real = Blob.prototype.arrayBuffer;
	Blob.prototype.arrayBuffer = async () => Promise.reject(new Error('out of memory'));
	try {
		await env.plugin.stopRecording();
	} finally {
		Blob.prototype.arrayBuffer = real;
	}
	const s = env.plugin.session;
	assert.equal(s.status, 'error');
	assert.match(s.error!, /Recover unsaved recordings/);

	command(env, 'recover-recordings').callback();
	await settle();
	click('Restore');
	await settle();
	assert.equal(env.plugin.session, s);
	assert.equal(modals.length, 0);
	assert.equal(s.memo, 'typed');
	assert.match(text(s.audioData), /^\[one\]/);
	assert.equal(s.status, 'recorded');
});

test('a note saved without the audio keeps the copy, and recovering it counts as unsaved', async () => {
	const env = await setup();
	await record(env);
	env.plugin.session.memo = 'typed';
	const real = Blob.prototype.arrayBuffer;
	Blob.prototype.arrayBuffer = async () => Promise.reject(new Error('out of memory'));
	try {
		await env.plugin.stopRecording();
	} finally {
		Blob.prototype.arrayBuffer = real;
	}
	await env.plugin.saveNote();
	await settle();
	assert.equal(env.store.recordings.size, 1);
	command(env, 'recover-recordings').callback();
	await settle();
	click('Restore');
	await settle();
	const reset = env.plugin.requestNewSession();
	await settle();
	assert.equal(modals.length, 1);
	click('Cancel');
	await reset;
	assert.equal(env.store.recordings.size, 1);
});

// ---- sources ---------------------------------------------------------------

test('system audio is captured without processing', async () => {
	await setup();
	await new MeetingRecorder().start({ captureSystemAudio: false, systemAudioDeviceId: 'loopback' });
	const asked = media.loopbackAudio!;
	assert.deepEqual(
		[asked.echoCancellation, asked.noiseSuppression, asked.autoGainControl],
		[false, false, false]
	);
});

test('losing system audio says so and carries on; losing the last source stops', async () => {
	const env = await setup();
	env.plugin.settings.systemAudioDeviceId = 'loopback';
	await record(env);
	media.loopback.tracks[0].disconnect();
	await settle();
	assert.equal(env.plugin.session.status, 'recording');
	assert.match(notices.join(), /System audio disconnected\. Still recording the microphone/);
	media.mic.tracks[0].disconnect();
	await settle();
	assert.match(notices.join(), /All audio sources disconnected/);
	assert.ok(env.plugin.session.audioData);
});

// ---- recovery prompts ------------------------------------------------------

test('Delete asks first, and cancelling returns to the prompt', async () => {
	const env = await setup(leftover());
	const offering = env.plugin.offerRecovery();
	await settle();
	click('Delete');
	await settle();
	assert.match(modals[0].contentEl.allText(), /cannot be undone/);
	click('Cancel');
	await settle();
	assert.equal(env.store.recordings.size, 1);
	click('Later');
	await offering;
	assert.equal(env.store.recordings.size, 1);
});

test('the recovery command offers what is left, one flow at a time, and says when there is nothing', async () => {
	const env = await setup(leftover());
	const recover = command(env, 'recover-recordings');
	recover.callback();
	await settle();
	assert.match(modals[0].contentEl.allText(), /Recover unsaved recordings/);
	recover.callback();
	await settle();
	assert.equal(modals.length, 1);
	click('Later');
	await settle();

	await env.store.remove('a');
	notices.length = 0;
	recover.callback();
	await settle();
	assert.deepEqual(notices, ['There are no unsaved recordings.']);
});

test('an unreadable recovery store is retried once, then reported', async () => {
	const env = await setup(leftover());
	let calls = 0;
	env.store.list = async () => {
		calls++;
		throw new Error('unavailable');
	};
	await env.plugin.offerRecovery();
	assert.equal(calls, 2);
	assert.match(notices.join(), /Could not check for unsaved recordings/);
});

test('a recovered meeting is filed and summarized under the day it was recorded', async () => {
	const when = new Date(2025, 0, 10, 12).getTime();
	const env = await setup(leftover(['a'], {}, when));
	await env.plugin.restoreRecording({ ...meta, startedAt: when, chunks: 1 });
	env.plugin.session.transcript = 'words';
	const run = env.plugin.regenerateSummary();
	await settle();
	assert.equal(todayStamp(env.ai.summaries[0].input!.date!), '2025-01-10');
	env.ai.summaries[0].resolve({ summary: 'done', reasoning: '' });
	await run;
	await env.plugin.saveNote();
	const files = [...env.vault.files.keys()].filter((p) => /\.(md|webm)$/.test(p));
	assert.equal(files.length, 2);
	for (const path of files) assert.match(path, /\/2025-01-10 /);
});

test('New and Save take in what was typed but not confirmed', async () => {
	const env = await setup();
	reviewed(env);
	const { view } = openView(env);
	view.commitPending = () => {
		if (!env.plugin.session.participants.length) env.plugin.session.participants.push('Alice');
	};
	await env.plugin.saveNote();
	assert.match(env.vault.contents.get(env.plugin.session.savedNotePath!)!, /participants: \["Alice"\]/);

	await env.plugin.requestNewSession();
	view.commitPending = () => void env.plugin.session.participants.push('Bob');
	env.plugin.session.memo = '';
	const reset = env.plugin.requestNewSession();
	await settle();
	assert.equal(modals.length, 1);
	click('Cancel');
	await reset;
});

test('a run does not switch tabs under someone who is typing', async () => {
	const env = await setup();
	reviewed(env).activeTab = 'memo';
	const { view } = openView(env);
	view.isEditing = () => true;
	const run = env.plugin.runPipeline();
	await settle();
	env.ai.transcriptions[0].resolve({ text: 'words', hasSpeakers: false });
	await settle();
	env.ai.summaries[0].resolve({ summary: 'done', reasoning: '' });
	await run;
	assert.equal(env.plugin.session.activeTab, 'memo');
});

test('a connection that closed early is announced and stays on screen', async () => {
	const env = await setup();
	reviewed(env);
	const run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].resolve({ summary: 'half', reasoning: '', endedEarly: true });
	await run;
	const i = notices.findIndex((n) => /connection closed/.test(n));
	assert.ok(i >= 0);
	assert.equal(noticeDurations.slice(-notices.length)[i], 0);
});

/** A meeting whose recording captured nothing, with a memo typed during it. */
async function emptyWithMemo(env: Env) {
	await env.plugin.startRecording();
	const s = env.plugin.session;
	s.memo = 'typed';
	FakeRecorder.all[0].state = 'inactive';
	FakeRecorder.all[0].onstop?.();
	await settle();
	return s;
}

test('a recording that ends empty keeps the typed text with its record', async () => {
	const env = await setup();
	await emptyWithMemo(env);
	assert.equal(stored(env.store).text?.memo, 'typed');
});

test('a mic prompt answered after the old meeting got its audio does not replace it', async () => {
	const env = await setup();
	const old = env.plugin.session;
	const prompt = new Deferred<void>();
	media.prompt = prompt.promise;
	const starting = env.plugin.startRecording();
	await settle();
	old.audioData = new ArrayBuffer(3);
	prompt.resolve();
	await starting;
	assert.equal(env.plugin.session, old);
});

test('discarding a meeting whose recording came out empty also discards its notes', async () => {
	const env = await setup();
	const s = await emptyWithMemo(env);
	const id = s.recoveryId!;
	assert.equal(env.store.recordings.has(id), true);
	const reset = env.plugin.requestNewSession();
	await settle();
	click('Discard');
	await reset;
	await settle();
	assert.equal(env.store.recordings.has(id), false);
});

test('the status bar timer opens the sidebar from the keyboard', async () => {
	const { plugin } = await setup();
	let opened = 0;
	plugin.activateView = async () => void opened++;
	const el = (plugin as unknown as { statusBarEl: FakeEl }).statusBarEl;
	assert.equal(el.attrs.tabindex, '0');
	const press = (key: string) => el.onkeydown?.({ key, preventDefault() {} });
	press('a');
	assert.equal(opened, 0);
	press('Enter');
	press(' ');
	assert.equal(opened, 2);
});
