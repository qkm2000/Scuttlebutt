import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, Deferred, FakeRecorder, FakeStream, media, MemoryStore, record, settle, reviewed, setup, text } from './harness';
import { modals, notices } from './stubs/obsidian';
import { webm } from './webm-fixture';
import { newSession } from '../src/types';
import { MeetingRecorder } from '../src/recorder';
import { RecoveryJournal } from '../src/recovery';

const opts = { captureSystemAudio: false };

test('the toggle command stops a paused recording', async () => {
	const env = await setup();
	await record(env);
	env.plugin.togglePause();
	await env.plugin.toggleRecording();
	assert.equal(env.plugin.session.status, 'transcribing');
	assert.equal(text(env.plugin.session.audioData), '[one][end]');
});

test('a disconnected mic keeps the audio and runs the pipeline once', async () => {
	const env = await setup();
	await record(env);
	media.mic.tracks[0].disconnect();
	await settle();
	const s = env.plugin.session;
	assert.equal(text(s.audioData), '[one][end]');
	assert.equal(s.status, 'transcribing');
	assert.equal(env.ai.transcriptions.length, 1);
	assert.equal(notices.filter((n) => /disconnected/.test(n)).length, 1);
});

test('losing the mic in a mixed recording warns and keeps recording', async () => {
	const env = await setup();
	env.plugin.settings.systemAudioDeviceId = 'loopback';
	await record(env);
	media.mic.tracks[0].disconnect();
	await settle();
	assert.equal(env.plugin.session.status, 'recording');
	assert.match(notices.join(), /Still recording/);
});

test('stop() on a recorder the browser already stopped returns every chunk', async () => {
	await setup();
	const recorder = new MeetingRecorder();
	let unexpected = 0;
	await recorder.start({ ...opts, onUnexpectedStop: () => unexpected++ });
	const fake = FakeRecorder.all[0];
	fake.emit('[one]');
	fake.stop(); // not through the wrapper: `stop` is still queued
	assert.equal(await (await recorder.stop()).text(), '[one][end]');
	assert.equal(unexpected, 0);

	// And it doesn't hang if the event has been and gone.
	await recorder.start(opts);
	FakeRecorder.all[1].emit('[two]');
	FakeRecorder.all[1].state = 'inactive';
	assert.equal(await (await recorder.stop()).text(), '[two]');
});

test('concurrent stops share one result and abort() is silent', async () => {
	await setup();
	const recorder = new MeetingRecorder();
	let unexpected = 0;
	await recorder.start({ ...opts, onUnexpectedStop: () => unexpected++ });
	FakeRecorder.all[0].emit('[one]');
	const [a, b] = await Promise.all([recorder.stop(), recorder.stop()]);
	assert.equal(await a.text(), '[one][end]');
	assert.equal(a, b);

	await recorder.start({ ...opts, onUnexpectedStop: () => unexpected++ });
	recorder.abort();
	await settle();
	assert.equal(unexpected, 0);
});

test('start() on a paused recording does nothing', async () => {
	await setup();
	const recorder = new MeetingRecorder();
	await recorder.start(opts);
	FakeRecorder.all[0].emit('[one]');
	recorder.pause();
	await recorder.start(opts);
	assert.equal(FakeRecorder.all.length, 1);
	assert.equal(await (await recorder.stop()).text(), '[one][end]');
});

test('stopping twice, or pressing the hotkey while stopping, finalizes once', async () => {
	const env = await setup();
	await record(env);
	const s = env.plugin.session;
	await Promise.all([env.plugin.stopRecording(), env.plugin.stopRecording(), env.plugin.toggleRecording()]);
	await settle();
	assert.equal(env.plugin.session, s);
	assert.equal(FakeRecorder.all.length, 1);
	assert.equal(env.ai.transcriptions.length, 1);
	assert.equal(modals.length, 0);
});

test('unloading while the mic prompt is open releases the mic and starts nothing', async () => {
	const env = await setup();
	let stopped = 0;
	media.mic.tracks[0].stop = () => void stopped++;
	const prompt = new Deferred<void>();
	media.prompt = prompt.promise;
	const starting = env.plugin.startRecording();
	await settle();
	env.plugin.onunload();
	prompt.resolve();
	await starting;
	assert.equal(stopped, 1);
	assert.equal(FakeRecorder.all.length, 0);
	assert.equal(env.plugin.session.status, 'idle');
});

// ---- recovery --------------------------------------------------------------

test('recovery is kept through failures and removed once the note is saved', async () => {
	const env = await setup();
	await record(env);
	assert.equal(env.store.recordings.size, 1);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	assert.equal(env.store.recordings.size, 1);

	env.plugin.session.transcript = 'typed by hand';
	env.vault.failWrites = true;
	await env.plugin.saveNote();
	await settle();
	assert.equal(env.store.recordings.size, 1);

	env.vault.failWrites = false;
	await env.plugin.saveNote();
	await settle();
	assert.equal(env.store.recordings.size, 0);
	assert.equal(env.store.chunks.size, 0);
});

test('discarding a recording removes it, unloading does not', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	const reset = env.plugin.requestNewSession();
	await settle();
	click('Discard');
	await reset;
	await settle();
	assert.equal(env.store.recordings.size, 0);

	await record(env);
	env.plugin.onunload();
	await settle();
	assert.equal(env.store.recordings.size, 1);
	assert.equal(env.store.closed, true);
});

function leftovers(): MemoryStore {
	const store = new MemoryStore();
	for (const [id, startedAt] of [['older', 1000], ['newer', 2000]] as const) {
		store.recordings.set(id, { id, startedAt, mime: 'audio/webm' });
		store.chunks.set(id, [new Blob([id]), new Blob(['!'])]);
	}
	return store;
}

test('leftovers are offered newest first; Later keeps, Delete removes', async () => {
	const env = await setup(leftovers());
	const offering = env.plugin.offerRecovery();
	await settle();
	assert.equal(modals.length, 1);
	assert.match(modals[0].contentEl.allText(), /about 0:02/);
	modals[0].close(); // Esc means Later
	await settle();
	click('Delete');
	await settle();
	click('Delete'); // confirm
	await offering;
	assert.deepEqual([...env.store.recordings.keys()], ['newer']);
});

test('Restore brings the audio back without transcribing and stops the queue', async () => {
	const env = await setup(leftovers());
	const offering = env.plugin.offerRecovery();
	await settle();
	click('Restore');
	await offering;
	const s = env.plugin.session;
	assert.equal(text(s.audioData), 'newer!');
	assert.equal(s.status, 'recorded');
	assert.equal(s.audioRecorded, true);
	assert.equal(s.recoveryId, 'newer');
	assert.equal(env.ai.transcriptions.length, 0);
	assert.equal(modals.length, 0);
	assert.equal(env.store.recordings.size, 2);

	// It is unsaved work like any other recording.
	const reset = env.plugin.requestNewSession();
	await settle();
	assert.equal(modals.length, 1);
	click('Cancel');
	await reset;
});

test('a storage failure warns once and recording carries on', async () => {
	const store = new MemoryStore();
	store.failing = true;
	const env = await setup(store);
	media.mic = new FakeStream();
	const recorder = await record(env);
	recorder.emit('[two]');
	await settle();
	assert.equal(notices.filter((n) => /crash-recovery/.test(n)).length, 1);
	await env.plugin.stopRecording();
	assert.equal(text(env.plugin.session.audioData), '[one][two][end]');

	// The delete fails too, and that stays within the one warning.
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	const reset = env.plugin.requestNewSession();
	await settle();
	click('Discard');
	await reset;
	await settle();
	assert.equal(notices.filter((n) => /crash-recovery/.test(n)).length, 1);
});

test('remove waits for queued writes, so no chunk reappears', async () => {
	const store = new MemoryStore();
	const slow = store.append.bind(store);
	store.append = async (...args) => {
		await new Promise((r) => setTimeout(r, 2));
		await slow(...args);
	};
	const journal = new RecoveryJournal(store, () => {});
	const meta = { id: 'a', startedAt: 1, mime: 'audio/webm' };
	journal.append(meta, new Blob(['1']));
	journal.append(meta, new Blob(['2']));
	const removed = journal.remove('a');
	journal.append(meta, new Blob(['3']));
	await removed;
	await settle();
	assert.equal(store.recordings.size, 0);
	assert.equal(store.chunks.size, 0);
});

test('recorded and restored audio gets a length; imported audio and stored chunks do not change', async () => {
	const bytes = webm();
	const env = await setup();
	const real = FakeRecorder.prototype.stop;
	FakeRecorder.prototype.stop = function (this: InstanceType<typeof FakeRecorder>) {
		this.state = 'inactive';
		setTimeout(() => this.onstop?.(), 0);
	};
	try {
		await env.plugin.startRecording();
		FakeRecorder.all[0].ondataavailable?.({ data: new Blob([bytes]) });
		await env.plugin.stopRecording();
	} finally {
		FakeRecorder.prototype.stop = real;
	}
	await settle();
	const length = bytes.length + 11;
	assert.equal(env.plugin.session.audioData!.byteLength, length);
	const [chunk] = [...env.store.chunks.values()][0];
	assert.equal(chunk.size, bytes.length);

	env.plugin.cancelActive();
	await settle();
	const id = env.plugin.session.recoveryId!;
	env.plugin.session = newSession();
	await env.plugin.restoreRecording({ id, startedAt: 1, mime: 'audio/webm', chunks: 1 });
	assert.equal(env.plugin.session.audioData!.byteLength, length);

	env.plugin.session = newSession();
	await env.plugin.importFromDisk({ name: 'a.webm', type: 'audio/webm', arrayBuffer: async () => bytes.slice().buffer } as never);
	assert.equal(env.plugin.session.audioData!.byteLength, bytes.length);
	assert.equal(text(env.plugin.session.audioData), new TextDecoder().decode(bytes));
});

test('text typed while the mic was opening stops the recording from replacing it', async () => {
	const env = await setup();
	const old = reviewed(env);
	await env.plugin.saveNote(); // saved, so the recording starts without a question
	let stopped = 0;
	media.mic.tracks[0].stop = () => void stopped++;
	const prompt = new Deferred<void>();
	media.prompt = prompt.promise;
	const starting = env.plugin.startRecording();
	await settle();
	old.memo = 'typed during the prompt';
	prompt.resolve();
	await starting;
	await settle();
	assert.equal(env.plugin.session, old);
	assert.ok(stopped > 0);
	assert.equal(env.plugin.recorder.hasRecording(), false);
	assert.equal(env.store.recordings.size, 0);
	assert.equal(modals.length, 0);
	assert.match(notices.join(), /Recording not started.*edited/);
});

test('a recorder error is not reported as a lost microphone', async () => {
	const env = await setup();
	const recorder = await record(env);
	notices.length = 0;
	recorder.onerror?.(new Error('encoder'));
	await settle();
	assert.equal(text(env.plugin.session.audioData), '[one][end]');
	assert.match(notices.join(), /recorder error\. The audio recorded so far was kept/);
	assert.doesNotMatch(notices.join(), /Microphone/);
});

test('a recording that ends with nothing captured says only that', async () => {
	for (const [cause, end] of [
		['Microphone disconnected', (r: FakeRecorder) => r.onstop?.()],
		['recorder error', (r: FakeRecorder) => (r.onerror?.(null), r.onstop?.())],
	] as const) {
		const env = await setup();
		await env.plugin.startRecording();
		notices.length = 0;
		const recorder = FakeRecorder.all[0];
		recorder.state = 'inactive';
		end(recorder);
		await settle();
		assert.equal(notices.length, 1, notices.join());
		assert.match(notices[0], new RegExp(`${cause}.*Nothing was recorded`));
		assert.equal(env.plugin.session.status, 'idle');
	}
});
