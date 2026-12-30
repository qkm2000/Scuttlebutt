import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, Deferred, FakeRecorder, media, record, settle, setup, text, type Env } from './harness';
import { FakeEl, http, modals, noticeDurations, notices, TFile } from './stubs/obsidian';
import { AIService } from '../src/ai';
import { ScuttlebuttSettingTab } from '../src/settings-tab';
import { DEFAULT_SETTINGS, newSession } from '../src/types';
import { mergeTags, normalizeTag, parseTranscriptResponse } from '../src/utils';
import { ScuttlebuttView } from '../src/view';

const disk = (name = 'clip.mp3') =>
	({ name, type: 'audio/mpeg', arrayBuffer: async () => new TextEncoder().encode('new clip').buffer }) as unknown as File;

/** A reviewed, unsaved meeting whose text is exactly as generated. */
function reviewed({ plugin }: Env) {
	const s = plugin.session;
	s.status = 'ready';
	s.audioData = new ArrayBuffer(3);
	s.audioRecorded = true;
	s.audioName = 'recording.webm';
	s.transcript = s.generatedTranscript = 'old transcript';
	s.summary = s.generatedSummary = 'old summary';
	return s;
}

/** Put a real sidebar view on the plugin. */
function openView({ plugin }: Env) {
	const view = new ScuttlebuttView({} as never, plugin);
	(view as unknown as { app: unknown }).app = plugin.app;
	plugin.app.workspace.getLeavesOfType = () => [{ view } as never];
	view.render();
	return { view, root: view.contentEl as unknown as FakeEl };
}

const textarea = (root: FakeEl) => root.all((e) => e.tag === 'textarea')[0];
/** The button carrying this label, as text, child text or aria-label. */
const button = (root: FakeEl, label: string) =>
	root.all(
		(e) => e.tag === 'button' && (e.attrs['aria-label'] === label || e.all((c) => c.text === label).length > 0)
	)[0];

// ---- A. model and server replies -------------------------------------------

test('1: a transcription reply is never passed through as raw JSON or HTML', () => {
	assert.equal(parseTranscriptResponse('{"text":""}'), '');
	assert.equal(parseTranscriptResponse('{"text":"","segments":[]}'), '');
	assert.equal(parseTranscriptResponse('{"text":"hi","segments":[]}'), 'hi');
	assert.equal(parseTranscriptResponse('plain words'), 'plain words');
	assert.throws(() => parseTranscriptResponse('<!DOCTYPE html><html><body>Log in</body></html>'), /web page/);
	assert.throws(() => parseTranscriptResponse('{"error":"no such model"}'), /no such model/);
});

type Body = Record<string, unknown>;

/** The real AIService against a scripted server. */
function server(replies: ((body: Body) => Response)[]) {
	const sent: Body[] = [];
	(window as unknown as { fetch: unknown }).fetch = async (_url: string, init: { body: string }) => {
		const body = JSON.parse(init.body) as Body;
		sent.push(body);
		const reply = replies[Math.min(sent.length, replies.length) - 1];
		return reply(body);
	};
	const ai = new AIService({ ...DEFAULT_SETTINGS, llmModel: 'm' });
	const summarize = (stream: boolean, signal?: AbortSignal) =>
		ai.summarize(
			{ transcript: 't', memo: '', participants: '', contextDocs: [] },
			{ signal, onDelta: stream ? () => {} : undefined }
		);
	return { sent, summarize };
}

const sse = (...events: unknown[]) =>
	new Response(events.map((e) => `data: ${JSON.stringify(e)}`).join('\n')); // no trailing newline
const delta = (content: string, finish?: string, extra: Body = {}) => ({
	choices: [{ delta: { content, ...extra }, finish_reason: finish ?? null }],
});
const whole = (content: string, finish = 'stop', extra: Body = {}) =>
	new Response(JSON.stringify({ choices: [{ message: { content, ...extra }, finish_reason: finish }] }));

test('2: cancel stops waiting for the uncancellable fallback request', async () => {
	await setup();
	const s = server([
		() => {
			throw new TypeError('CORS');
		},
	]);
	let fallbacks = 0;
	http.handler = () => {
		fallbacks++;
		return new Promise(() => {});
	};
	const controller = new AbortController();
	let outcome = 'pending';
	s.summarize(false, controller.signal).catch((e: Error) => (outcome = e.name));
	await settle();
	controller.abort();
	await settle();
	assert.equal(outcome, 'AbortError');
	assert.equal(fallbacks, 1);

	await assert.rejects(s.summarize(false, controller.signal), { name: 'AbortError' });
	assert.equal(fallbacks, 1);
});

test('3: a reply stopped at the token limit is flagged, including its last unterminated line', async () => {
	await setup();
	const streamed = await server([() => sse(delta('half a '), delta('summary', 'length'))]).summarize(true);
	assert.equal(streamed.summary, 'half a summary');
	assert.equal(streamed.truncated, true);
	const oneShot = await server([() => whole('half', 'length')]).summarize(false);
	assert.equal(oneShot.truncated, true);
});

test('3: an answer that is only thinking says where the budget went', async () => {
	await setup();
	for (const stream of [true, false]) {
		const reply = stream
			? () => sse(delta('', 'length', { reasoning_content: 'hmm' }))
			: () => whole('', 'length', { reasoning_content: 'hmm' });
		const s = server([reply]);
		await assert.rejects(s.summarize(stream), /budget on thinking/);
		assert.equal(s.sent.length, 1);
	}
});

test('3: a streamed error event is a failure, not ignored and not retried', async () => {
	await setup();
	const events = [
		() => sse(delta('part'), { error: { message: 'out of memory' } }),
		() => new Response('event: error\ndata: out of memory\n\n'),
	];
	for (const reply of events) {
		const s = server([reply]);
		await assert.rejects(s.summarize(true), /out of memory/);
		assert.equal(s.sent.length, 1);
	}
});

test('3: the plugin keeps a cut-off summary and says so until dismissed', async () => {
	const env = await setup();
	const s = reviewed(env);
	const run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].resolve({ summary: 'half', reasoning: '', truncated: true });
	await run;
	assert.match(s.summary, /half/);
	const at = notices.findIndex((n) => /cut off.*length limit.*settings/.test(n));
	assert.ok(at >= 0);
	assert.equal(noticeDurations[noticeDurations.length - notices.length + at], 0);
});

const rejected = (message: string, status = 400) => () => new Response(message, { status });

test('4: rejected reasoning parameters are dropped once, streaming or not', async () => {
	await setup();
	for (const stream of [true, false]) {
		const s = server([rejected('unknown field'), () => (stream ? sse(delta('ok')) : whole('ok'))]);
		assert.equal((await s.summarize(stream)).summary, 'ok');
		assert.equal(s.sent.length, 2);
		assert.ok('chat_template_kwargs' in s.sent[0]);
		assert.ok(!('chat_template_kwargs' in s.sent[1]));
	}
});

test('4: a second rejection shows its own error, with no further requests', async () => {
	await setup();
	for (const stream of [true, false]) {
		const s = server([rejected('first', 422), rejected('second', 422)]);
		await assert.rejects(s.summarize(stream), /second/);
		assert.equal(s.sent.length, 2);
	}
	const down = server([rejected('boom', 500)]);
	await assert.rejects(down.summarize(true), /boom/);
	assert.equal(down.sent.length, 1);
});

test('4: a server that cannot stream still gets the one-shot fallback', async () => {
	await setup();
	const s = server([(body) => (body.stream ? new Response('Streaming is not supported', { status: 400 }) : whole('ok'))]);
	assert.equal((await s.summarize(true)).summary, 'ok');
	const plain = server([() => whole('ok')]); // ignores `stream`
	assert.equal((await plain.summarize(true)).summary, 'ok');
});

// ---- B. user edits win -----------------------------------------------------

test('5: regenerating over a hand-edited summary asks first, and dismissing keeps it', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.summary = 'my own words';

	let run = env.plugin.regenerateSummary();
	await settle();
	assert.equal(modals.length, 1);
	modals[0].close();
	await run;
	assert.equal(env.ai.summaries.length, 0);
	assert.equal(s.summary, 'my own words');

	run = env.plugin.regenerateSummary();
	await settle();
	click('Replace');
	await settle();
	env.ai.summaries[0].resolve({ summary: 'fresh', reasoning: '' });
	await run;
	assert.match(s.summary, /fresh/);

	// Untouched since generation: no question.
	run = env.plugin.regenerateSummary();
	await settle();
	assert.equal(modals.length, 0);
	env.ai.summaries[1].resolve({ summary: 'again', reasoning: '' });
	await run;
});

test('5: re-transcribe and Transcribe ask before replacing an edited transcript', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.transcript = 'corrected by hand';
	for (const start of [() => env.plugin.retranscribe(), () => env.plugin.runPipeline()]) {
		const run = start();
		await settle();
		assert.equal(modals.length, 1);
		click('Cancel');
		await run;
		assert.equal(env.ai.transcriptions.length, 0);
		assert.equal(s.transcript, 'corrected by hand');
	}
});

test('5: a summary typed during transcription is not replaced without asking', async () => {
	const env = await setup();
	await record(env);
	await env.plugin.stopRecording();
	const s = env.plugin.session;
	s.summary = 'typed while waiting';
	env.ai.transcriptions[0].resolve({ text: 'words', hasSpeakers: false });
	await settle();
	click('Cancel');
	await settle();
	assert.equal(env.ai.summaries.length, 0);
	assert.equal(s.summary, 'typed while waiting');
	assert.equal(s.transcript, 'words');
	assert.equal(s.status, 'ready');
});

test('6: a blank title or tag list keeps the current one and does not claim an update', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.title = 'Kept';
	s.tags = ['kept'];
	let run = env.plugin.regenerateTitle();
	await settle();
	env.ai.titles[0].resolve('');
	await run;
	env.ai.holdTags = true;
	run = env.plugin.regenerateTags();
	await settle();
	env.ai.tags[0].resolve([]);
	await run;
	assert.equal(s.title, 'Kept');
	assert.deepEqual(s.tags, ['kept']);
	assert.equal(notices.filter((n) => /was kept|were kept/.test(n)).length, 2);
	assert.doesNotMatch(s.progressLabel, /updated/);
});

test('7: a title and tags typed during automatic naming survive', async () => {
	const env = await setup();
	env.plugin.settings.generateTitle = env.plugin.settings.generateTags = true;
	env.ai.holdTags = true;
	const s = reviewed(env);
	const run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].resolve({ summary: 'new', reasoning: '' });
	await settle();
	s.title = 'Mine';
	env.ai.titles[0].resolve('Generated');
	await settle();
	s.tags.push('Mine');
	env.ai.tags[0].resolve(['mine', 'a', 'b', 'c', 'd', 'e']);
	await run;
	assert.equal(s.title, 'Mine');
	assert.deepEqual(s.tags, ['Mine', 'a', 'b', 'c', 'd', 'e']);
	assert.deepEqual(mergeTags([], ['1', '2', '3', '4', '5', '6']).length, 5);
});

test('8: boxes are read-only while their text is being generated', async () => {
	const env = await setup();
	const s = reviewed(env);
	const { view, root } = openView(env);
	for (const stream of [true, false]) {
		s.stream = stream;
		s.status = 'summarizing';
		view.render();
		const area = textarea(root);
		assert.ok(area.readOnly || area.attrs.readonly);
	}
	s.activeTab = 'transcript';
	s.status = 'transcribing';
	view.render();
	assert.equal(textarea(root).readOnly, true);
	s.status = 'ready';
	view.render();
	assert.equal(textarea(root).readOnly, false);
});

test('9: nothing is generated, and the buttons are off, while recording or stopping', async () => {
	const env = await setup();
	const { view, root } = openView(env);
	await record(env);
	const s = env.plugin.session;
	s.transcript = 'typed during the call';
	view.render();
	for (const label of ['Regenerate title', 'Regenerate tags', 'Summarize']) {
		assert.equal(button(root, label).disabled, true, label);
	}
	notices.length = 0;
	// Not awaited: without the guard these start runs that never settle.
	void env.plugin.regenerateSummary();
	void env.plugin.regenerateTitle();
	void env.plugin.regenerateTags();
	await settle();
	assert.equal(env.ai.summaries.length + env.ai.titles.length, 0);
	assert.equal(s.status, 'recording');
	assert.equal(notices.filter((n) => /Stop the recording first/.test(n)).length, 3);

	// Stopping: the recorder is released but the audio is still being read.
	const real = Blob.prototype.arrayBuffer;
	const held = new Deferred<void>();
	Blob.prototype.arrayBuffer = async function (this: Blob) {
		await held.promise;
		return real.call(this);
	};
	try {
		const stopping = env.plugin.stopRecording();
		await settle();
		void env.plugin.regenerateSummary();
		await settle();
		assert.equal(env.ai.summaries.length, 0);
		held.resolve();
		await stopping;
	} finally {
		Blob.prototype.arrayBuffer = real;
	}
});

test('10: clearing a finished progress bar leaves the rest of the view alone', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.progressLabel = 'Summary ready.';
	const { root } = openView(env);
	const area = textarea(root);
	const bar = () => root.all((e) => e.cls === 'mh-progress').length;
	assert.equal(bar(), 1);
	(env.plugin as unknown as { clearProgressIfIdle(x: unknown): void }).clearProgressIfIdle(s);
	assert.equal(bar(), 0);
	assert.equal(textarea(root), area);
});

// ---- C. saving -------------------------------------------------------------

const audioFiles = (env: Env) => [...env.vault.files.keys()].filter((p) => p.endsWith('.webm'));
const notes = (env: Env) => [...env.vault.files.keys()].filter((p) => p.endsWith('.md'));

test('11: audio is written once, even across a failed note write', async () => {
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

test('12: the save command asks Replace or New, like the button', async () => {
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

test('13: the generated heading follows the title; an edited heading is left alone', async () => {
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
	assert.equal(s.savedFingerprint, (await import('../src/session-guard')).contentFingerprint(s));

	s.summary = s.summary.replace('# Renamed', '# My heading');
	s.title = 'Third';
	await env.plugin.saveNote();
	assert.match(s.summary, /^# My heading\n/);
});

test('14: folders that differ only in case are reused, and files never collide', async () => {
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

test('16: tags keep other scripts and emoji; numbers alone are not tags', () => {
	assert.equal(normalizeTag('#Réunion équipe'), 'Réunion-équipe');
	assert.equal(normalizeTag('会议/计划'), '会议/计划');
	assert.equal(normalizeTag('हिन्दी'), 'हिन्दी');
	assert.equal(normalizeTag('launch 🚀'), 'launch-🚀');
	assert.equal(normalizeTag('👩‍💻'), '👩‍💻');
	assert.equal(normalizeTag('2026'), '');
	assert.equal(normalizeTag('y2026'), 'y2026');
	assert.equal(normalizeTag('a#b.c!'), 'abc');
});

test('17: a save that fails after "New" is still reported', async () => {
	const env = await setup();
	const s = reviewed(env);
	const write = new Deferred<TFile>();
	env.vault.create = () => write.promise;
	const saving = env.plugin.saveNote();
	await settle();
	const reset = env.plugin.requestNewSession();
	click('Cancel run & start new');
	await reset;
	notices.length = 0;
	write.reject(new Error('disk full'));
	await saving;
	assert.notEqual(env.plugin.session, s);
	assert.match(notices.join(), /Could not save.*disk full/);
});

// ---- D. settings and devices ----------------------------------------------

test('18: changed settings reach the next recording unless chosen in the sidebar', async () => {
	const env = await setup();
	const { root } = openView(env);
	env.plugin.session.transcript = env.plugin.session.generatedTranscript = 'x';
	env.plugin.refreshViews();
	const stream = root.all((e) => e.tag === 'input' && e.attrs.type === 'checkbox')[1];
	stream.checked = false;
	(stream as unknown as { onchange(): void }).onchange();
	env.plugin.session.transcript = '';

	env.plugin.settings.sttDiarize = true;
	env.plugin.settings.reasoningEffort = 'high';
	env.plugin.settings.streamSummary = true;
	await env.plugin.importFromDisk(disk());
	let s = env.plugin.session;
	assert.deepEqual([s.diarize, s.reasoningEffort, s.stream], [true, 'high', false]);

	env.plugin.cancelActive();
	await settle();
	await env.plugin.requestNewSession();
	s = env.plugin.session;
	assert.equal(s.stream, true);
});

test('19: a saved device that is not detected shows as unavailable', async () => {
	const env = await setup();
	const tab = new ScuttlebuttSettingTab({} as never, env.plugin);
	env.plugin.settings.inputDeviceId = 'gone-device';
	const options: [string, string][] = [];
	let value = '';
	const dropdown = {
		selectEl: { empty() {} },
		addOption: (v: string, label: string) => options.push([v, label]),
		setValue: (v: string) => (value = v),
	};
	(tab as unknown as { populateDeviceDropdown(d: unknown, k: string, f: string): void }).populateDeviceDropdown(
		dropdown,
		'inputDeviceId',
		'System default'
	);
	assert.equal(value, 'gone-device');
	assert.match(options.find(([v]) => v === 'gone-device')![1], /unavailable/);
});

const mediaError = (name: string) => Object.assign(new Error(name), { name });

test('19: a missing mic falls back to the default; a refusal does not', async () => {
	for (const name of ['OverconstrainedError', 'NotFoundError']) {
		const env = await setup();
		env.plugin.settings.inputDeviceId = 'gone';
		media.failures = [mediaError(name)];
		await env.plugin.startRecording();
		assert.equal(env.plugin.session.status, 'recording', name);
		assert.match(notices.join(), /default microphone/);
		assert.equal(env.plugin.settings.inputDeviceId, 'gone');
	}
	const env = await setup();
	env.plugin.settings.inputDeviceId = 'gone';
	media.failures = [mediaError('NotAllowedError')];
	await env.plugin.startRecording();
	assert.equal(env.plugin.session.status, 'idle');
	assert.equal(FakeRecorder.all.length, 0);
});

const STT = 'scuttlebutt-stt-api-key';
const LLM = 'scuttlebutt-llm-api-key';

function vaultSecrets(initial: Record<string, string>, refuses: string[] = []) {
	const kept = new Map(Object.entries(initial));
	return {
		kept,
		getSecret: (id: string) => kept.get(id) ?? null,
		setSecret: (id: string, value: string) => {
			if (refuses.includes(id)) throw new Error('keychain locked');
			kept.set(id, value);
		},
	};
}

test('20: a key in data.json is newer than the stored one', async () => {
	const secrets = vaultSecrets({ [STT]: 'old' });
	const env = await setup(undefined, { data: { sttApiKey: 'new' }, secrets });
	assert.equal(env.plugin.settings.sttApiKey, 'new');
	assert.equal(secrets.kept.get(STT), 'new');
	assert.equal(env.saved[env.saved.length - 1].sttApiKey, '');
});

test('20: one key failing neither erases it nor exposes the other', async () => {
	const secrets = vaultSecrets({}, [STT]);
	const env = await setup(undefined, { data: { sttApiKey: 'stt-secret', llmApiKey: 'llm-secret' }, secrets });
	const last = () => env.saved[env.saved.length - 1];
	await env.plugin.saveSettings();
	assert.equal(last().sttApiKey, 'stt-secret');
	assert.equal(last().llmApiKey, '');
	assert.equal(env.plugin.settings.llmApiKey, 'llm-secret');

	env.plugin.setApiKey('stt', 'typed');
	env.plugin.setApiKey('llm', 'other');
	await env.plugin.saveSettings();
	assert.equal(last().sttApiKey, 'typed');
	assert.equal(last().llmApiKey, '');
});

test('20: falling back to data.json is announced once', async () => {
	// setup() clears notices before onload, so what is here came from this plugin.
	const env = await setup(undefined, { data: { sttApiKey: 'a', llmApiKey: 'b' }, secrets: vaultSecrets({}, [STT, LLM]) });
	env.plugin.setApiKey('stt', 'c');
	assert.equal(notices.filter((n) => /plain text/.test(n)).length, 1);
	assert.ok(!notices.join().match(/\b[abc]\b.*key/));
});

test('21: unloading while the mic prompt is open releases the mic and starts nothing', async () => {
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

// ---- E. recording length ---------------------------------------------------

test('24: recorded and restored audio gets a length; imported audio and stored chunks do not change', async () => {
	const { webm } = await import('./webm-fixture');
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
