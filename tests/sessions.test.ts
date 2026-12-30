import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, Deferred, FakeRecorder, record, settle, setup, text, type Env } from './harness';
import { newSession } from '../src/types';
import { modals, notices } from './stubs/obsidian';

const disk = (name = 'clip.mp3') =>
	({ name, type: 'audio/mpeg', arrayBuffer: async () => new TextEncoder().encode('new clip').buffer }) as unknown as File;

/** A meeting with a reviewed transcript and summary that has not been saved. */
function unsaved({ plugin }: Env) {
	const s = plugin.session;
	s.status = 'ready';
	s.audioData = new ArrayBuffer(3);
	s.audioRecorded = true;
	s.transcript = 'old transcript';
	s.summary = 'old summary';
	// As generated, so nothing here counts as a hand edit.
	s.generatedTranscript = s.transcript;
	s.generatedSummary = s.summary;
	return s;
}

test('the hotkey during transcription leaves the run alone', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.toggleRecording();
	await settle();
	const s = env.plugin.session;
	assert.equal(s.status, 'transcribing');

	await env.plugin.toggleRecording();
	assert.equal(env.plugin.session, s);
	assert.equal(modals.length, 0);

	env.ai.transcriptions[0].resolve({ text: 'words', hasSpeakers: false });
	await settle();
	assert.equal(s.transcript, 'words');
});

test('"New" during a run: the late transcript is dropped and nothing is summarized', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.stopRecording();
	const old = env.plugin.session;

	const reset = env.plugin.requestNewSession();
	assert.match(modals[0].contentEl.allText(), /discarded/);
	click('Cancel run & start new');
	await reset;
	const next = env.plugin.session;
	assert.notEqual(next, old);
	notices.length = 0;
	let renders = 0;
	env.plugin.refreshViews = () => void renders++;

	// As if the uncancellable fallback request answered anyway.
	env.ai.transcriptions[0].resolve({ text: 'late words', hasSpeakers: false });
	await settle();
	assert.equal(env.ai.summaries.length, 0);
	assert.equal(next.status, 'idle');
	assert.equal(next.transcript, '');
	assert.deepEqual(notices, []);
	assert.equal(renders, 0);
});

test('"New" during a summary: late streaming deltas and the result miss the new session', async () => {
	const env = await setup();
	unsaved(env);
	void env.plugin.regenerateSummary();
	await settle();

	const reset = env.plugin.requestNewSession();
	click('Cancel run & start new');
	await reset;
	const next = env.plugin.session;
	notices.length = 0;

	env.ai.summaries[0].onDelta?.('late delta', 'late thought');
	env.ai.summaries[0].resolve({ summary: 'late', reasoning: '' });
	await settle();
	assert.equal(next.summary, '');
	assert.equal(next.reasoning, '');
	assert.equal(next.status, 'idle');
	assert.deepEqual(notices, []);
});

test('import over unsaved work keeps it unless the user agrees', async () => {
	const env = await setup();
	const old = unsaved(env);

	let importing = env.plugin.importFromDisk(disk());
	await settle();
	assert.match(modals[0].contentEl.allText(), /not been saved/);
	click('Cancel');
	await importing;
	assert.equal(env.plugin.session, old);

	// Esc or clicking outside just closes the modal.
	importing = env.plugin.importFromDisk(disk());
	await settle();
	modals[0].close();
	await importing;
	assert.equal(env.plugin.session, old);

	importing = env.plugin.importFromDisk(disk());
	await settle();
	click('Discard');
	await importing;
	assert.equal(text(env.plugin.session.audioData), 'new clip');
});

test('an unreadable import loses nothing and asks nothing', async () => {
	const env = await setup();
	const old = unsaved(env);
	env.vault.unreadable = true;
	await env.plugin.importFromVault({ name: 'x.mp3', extension: 'mp3', path: 'x.mp3' } as never);
	await env.plugin.importFromDisk({ name: 'y.mp3', arrayBuffer: async () => Promise.reject(new Error('no')) } as never);
	assert.equal(env.plugin.session, old);
	assert.equal(modals.length, 0);
});

test('an imported clip with nothing else is replaced without asking', async () => {
	const env = await setup();
	env.plugin.settings.autoSummarize = false;
	await env.plugin.importFromDisk(disk('a.mp3'));
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	await env.plugin.importFromDisk(disk('b.mp3'));
	assert.equal(env.plugin.session.audioName, 'b.mp3');
	assert.equal(modals.length, 0);
});

test('recording from "error" with a transcript asks first', async () => {
	const env = await setup();
	const old = unsaved(env);
	old.status = 'error';

	let starting = env.plugin.startRecording();
	await settle();
	assert.equal(modals.length, 1);
	click('Cancel');
	await starting;
	assert.equal(env.plugin.session, old);

	starting = env.plugin.startRecording();
	await settle();
	click('Discard');
	await starting;
	assert.equal(env.plugin.session.status, 'recording');
});

test('a denied mic keeps the old meeting', async () => {
	const env = await setup();
	const old = unsaved(env);
	const { media } = await import('./harness');
	media.deny = true;
	const starting = env.plugin.startRecording();
	await settle();
	click('Discard');
	await starting;
	assert.equal(env.plugin.session, old);
	assert.equal(old.summary, 'old summary');
});

test('a saved meeting is replaced without asking; editing it during the save counts as unsaved', async () => {
	const env = await setup();
	unsaved(env);
	await env.plugin.saveNote();
	await record(env);
	assert.equal(modals.length, 0);

	const other = await setup();
	const s = unsaved(other);
	other.vault.duringWrite = () => (s.memo = 'typed while saving');
	await other.plugin.saveNote();
	const reset = other.plugin.requestNewSession();
	await settle();
	assert.equal(modals.length, 1);
	click('Cancel');
	await reset;
	assert.equal(other.plugin.session, s);
});

test('a note cannot be saved mid-recording', async () => {
	const env = await setup();
	await record(env);
	env.plugin.session.transcript = 'typed during the call';
	await env.plugin.saveNote();
	assert.equal(env.plugin.session.savedNotePath, null);
	assert.equal(env.plugin.session.status, 'recording');
});

test('regenerate keeps the previous summary on cancel, error and a blank answer', async () => {
	const env = await setup();
	const s = unsaved(env);
	s.reasoning = 'old thinking';
	const kept = () => {
		assert.equal(s.summary, 'old summary');
		assert.equal(s.reasoning, 'old thinking');
	};

	let run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].onDelta?.('partial', 'partial');
	env.plugin.cancelActive();
	await run;
	kept();
	assert.equal(s.status, 'ready');

	run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[1].onDelta?.('partial', 'partial');
	env.ai.summaries[1].reject(new Error('boom'));
	await run;
	kept();
	assert.equal(s.status, 'error');

	notices.length = 0;
	run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[2].resolve({ summary: '  \n', reasoning: 'hmm' });
	await run;
	kept();
	assert.equal(s.status, 'error');
	assert.match(notices.join(), /empty summary/);
});

test('cancelling while naming keeps the new, structured summary', async () => {
	const env = await setup();
	env.plugin.settings.generateTitle = true;
	const s = unsaved(env);
	const run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].resolve({ summary: 'new overview', reasoning: '' });
	await settle();
	env.plugin.cancelActive();
	await run;
	assert.match(s.summary, /^# Summary/);
	assert.match(s.summary, /new overview/);
	assert.equal(s.status, 'ready');
	assert.deepEqual(s.tags, []);
});

test('a blank or cancelled re-transcription keeps the transcript', async () => {
	const env = await setup();
	const s = unsaved(env);
	let run = env.plugin.retranscribe();
	await settle();
	env.ai.transcriptions[0].resolve({ text: '  ', hasSpeakers: false });
	await run;
	assert.equal(s.transcript, 'old transcript');
	assert.equal(s.status, 'error');
	assert.match(s.error ?? '', /no text/);

	run = env.plugin.retranscribe();
	await settle();
	env.plugin.cancelActive();
	await run;
	assert.equal(s.transcript, 'old transcript');
});

// The guard only lets a session go mid-run after cancelling it. These replace it without a
// cancel, to check that the run is also bound to its own session.
test('a run whose session is gone stays silent, whether it succeeds or fails', async () => {
	const env = await setup();
	const replace = () => {
		env.plugin.session = newSession();
		notices.length = 0;
		let renders = 0;
		env.plugin.refreshViews = () => void renders++;
		return () => {
			assert.equal(env.plugin.session.status, 'idle');
			assert.deepEqual(notices, []);
			assert.equal(renders, 0);
		};
	};
	const restoreViews = env.plugin.refreshViews.bind(env.plugin);

	unsaved(env).diarize = true;
	let run = env.plugin.runPipeline();
	await settle();
	let untouched = replace();
	env.ai.transcriptions[0].resolve({ text: 'flat', hasSpeakers: false });
	await run;
	untouched();
	assert.equal(env.ai.summaries.length, 0);

	env.plugin.refreshViews = restoreViews;
	unsaved(env);
	run = env.plugin.regenerateSummary();
	await settle();
	untouched = replace();
	env.ai.summaries[0].reject(new Error('boom'));
	await run;
	untouched();
});

test('the hotkey during finalize cannot start a new recording', async () => {
	const env = await setup();
	await record(env);
	const s = env.plugin.session;
	const real = Blob.prototype.arrayBuffer;
	const held = new Deferred<void>();
	Blob.prototype.arrayBuffer = async function (this: Blob) {
		await held.promise;
		return real.call(this);
	};
	try {
		const stopping = env.plugin.stopRecording();
		await settle(); // the recorder is released; the audio is still being read
		await env.plugin.toggleRecording();
		assert.equal(FakeRecorder.all.length, 1);
		assert.equal(env.plugin.session, s);
		held.resolve();
		await stopping;
	} finally {
		Blob.prototype.arrayBuffer = real;
	}
});
