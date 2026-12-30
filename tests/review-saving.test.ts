// Full review fixes around saving, settings and requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openView, record, reviewed, settle, setup, type Env } from './harness';
import { http, notices, TFile } from './stubs/obsidian';
import { HttpError } from '../src/ai';

const notes = (env: Env) => [...env.vault.files.keys()].filter((p) => p.endsWith('.md'));
const audio = (env: Env) => [...env.vault.files.keys()].filter((p) => p.endsWith('.webm'));

test('audio that was never transcribed is saved, even with "Save audio" off', async () => {
	const env = await setup();
	env.plugin.settings.saveAudio = false;
	await record(env);
	await env.plugin.stopRecording();
	env.ai.transcriptions[0].reject(new Error('offline'));
	await settle();
	const save = (env.plugin as unknown as { commands: { id: string; checkCallback(c: boolean): boolean }[] }).commands.find(
		(c) => c.id === 'save-note'
	)!;
	assert.equal(save.checkCallback(true), true);
	await env.plugin.saveNote();
	await settle();
	assert.equal(audio(env).length, 1);
	assert.match(env.vault.contents.get(notes(env)[0])!, /!\[\[.*\.webm\]\]/);
	assert.match(notices.join(), /"Save audio" is off/);
	assert.equal(env.store.recordings.size, 0);
});

test('an old error is cleared by a save and by a new title', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.error = 'Could not save note: disk full';
	await env.plugin.saveNote();
	assert.equal(s.error, null);
	s.error = 'earlier';
	const run = env.plugin.regenerateTitle();
	assert.equal(s.error, null);
	env.ai.titles[0].resolve('Name');
	await run;
});

test('generated text is made safe as it arrives; typed text is left alone', async () => {
	const env = await setup();
	Object.assign(env.plugin.settings, { generateTitle: true, generateTags: true });
	env.ai.holdTags = true;
	const s = reviewed(env);
	s.transcript = s.generatedTranscript = '';
	s.memo = '![mine](x)';
	const run = env.plugin.runPipeline();
	await settle();
	env.ai.transcriptions[0].resolve({ text: '![t](u)', hasSpeakers: false });
	await settle();
	assert.equal(s.transcript, '! [t](u)');
	env.ai.summaries[0].onDelta?.('![d](u)', '');
	assert.equal(s.summary, '! [d](u)');
	env.ai.summaries[0].resolve({ summary: '![s](u)', reasoning: '' });
	await settle();
	env.ai.titles[0].resolve('<% title %>');
	await settle();
	env.ai.tags[0].resolve(['<%tag']);
	await run;
	assert.match(s.summary, /! \[s\]\(u\)/);
	assert.equal(s.title, '< % title %>');
	assert.deepEqual(s.tags, ['< %tag']);
	assert.equal(s.memo, '![mine](x)');
});

test('speaker identification is only dropped for errors it can cause', async () => {
	for (const [error, attempts] of [
		[new HttpError('boom', 500), 2],
		[new HttpError('bad parameter', 422), 2],
		[new HttpError('bad key', 401), 1],
		[new Error('Transcription timed out after 300s'), 1],
	] as const) {
		const env = await setup();
		reviewed(env);
		env.plugin.settings.sttDiarize = true;
		const run = env.plugin.retranscribe();
		await settle();
		env.ai.transcriptions[0].reject(error);
		await settle();
		assert.equal(env.ai.transcriptions.length, attempts, error.message);
		env.plugin.cancelActive();
		await run;
	}
});

test('settings synced from another device are reloaded into the same object', async () => {
	const kept = new Map([['scuttlebutt-stt-api-key', 'secret']]);
	const env = await setup(undefined, {
		secrets: { getSecret: (id) => kept.get(id) ?? null, setSecret: (id, v) => void kept.set(id, v) },
	});
	const settings = env.plugin.settings;
	const { root } = openView(env);
	reviewed(env);
	env.plugin.refreshViews();
	let redisplayed = 0;
	Object.assign((env.plugin as unknown as { settingTab: object }).settingTab, {
		containerEl: { isShown: () => true },
		update: () => redisplayed++,
	});
	env.plugin.loadData = async () => ({ summaryPrompt: 'from the laptop', sttDiarize: true });
	await env.plugin.onExternalSettingsChange();
	assert.equal(env.plugin.settings, settings);
	assert.equal(settings.summaryPrompt, 'from the laptop');
	assert.equal(settings.sttApiKey, 'secret');
	assert.equal(root.all((e) => e.tag === 'input' && e.attrs.type === 'checkbox')[0].checked, true);
	assert.equal(redisplayed, 1);
	await env.plugin.saveSettings();
	assert.equal(env.saved[env.saved.length - 1].summaryPrompt, 'from the laptop');
});

test('a cleared key that secure storage kept does not come back', async () => {
	const kept = new Map([['scuttlebutt-stt-api-key', 'old']]);
	let locked = true;
	const secrets = {
		getSecret: (id: string) => kept.get(id) ?? null,
		setSecret: (id: string, v: string) => {
			if (locked) throw new Error('locked');
			kept.set(id, v);
		},
	};
	const env = await setup(undefined, { secrets });
	env.plugin.setApiKey('stt', '');
	await env.plugin.saveSettings();
	const data = env.saved[env.saved.length - 1];
	assert.doesNotMatch(notices.join(), /plain text/);

	// setup() makes a new device id, so carry this one over to the "restart".
	const restart = async () => {
		env.plugin.loadData = async () => data;
		await env.plugin.loadSettings();
	};
	await restart();
	assert.equal(env.plugin.settings.sttApiKey, '');
	locked = false;
	await restart();
	assert.equal(env.plugin.settings.sttApiKey, '');
	assert.equal(kept.get('scuttlebutt-stt-api-key'), '');
	assert.deepEqual(env.plugin.settings.clearedKeys, []);
});

test('renaming or moving files keeps the meeting pointing at them', async () => {
	const env = await setup();
	const s = reviewed(env);
	await env.plugin.saveNote();
	s.audioSourcePath = 'Calls/a.mp3';
	s.contextFiles = ['Calls/notes.md', 'Callsign.md'];
	env.vault.rename(s.savedNotePath!, 'Moved.md');
	env.vault.rename(s.savedAudioPath!, 'sound.webm');
	env.vault.rename('Calls', 'Meetings');
	assert.equal(s.savedNotePath, 'Moved.md');
	assert.equal(s.savedAudioPath, 'sound.webm');
	assert.equal(s.audioSourcePath, 'Meetings/a.mp3');
	assert.deepEqual(s.contextFiles, ['Meetings/notes.md', 'Callsign.md']);
});

test('vault audio is linked where it is, but copied when "#" in its path rules out an embed', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.audioRecorded = false;
	const save = async (path: string) => {
		s.audioSourcePath = path;
		await env.plugin.saveNote();
		return env.vault.contents.get(s.savedNotePath!)!;
	};
	assert.match(await save('Calls/a.m4a'), /!\[\[Calls\/a\.m4a\]\]/);
	assert.equal(s.savedAudioPath, null);
	env.plugin.settings.saveAudio = false;
	assert.match(await save('Calls/Client #3.m4a'), /Audio: `Calls\/Client #3\.m4a`/);
	env.plugin.settings.saveAudio = true;
	const note = await save('Calls/Client #3.m4a');
	const copy = String(s.savedAudioPath);
	assert.doesNotMatch(copy, /#|null/);
	assert.ok(note.includes(`![[${copy}]]`));
});

test('Replace keeps the creation date and properties the plugin did not write', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.tags = ['a'];
	await env.plugin.saveNote();
	const path = s.savedNotePath!;
	env.vault.contents.set(path, '---\ndate created: "Monday"\nmine: "yes"\ntags: ["a"]\n---\n\nold body\n');
	s.tags = [];
	s.participants = ['Bo'];
	await env.plugin.saveNote('replace');
	const note = env.vault.contents.get(path)!;
	assert.match(note, /^---\ndate created: "Monday"\nmine: "yes"\nparticipants: \["Bo"\]\n---\n\n/);
	assert.doesNotMatch(note, /old body|tags/);

	env.vault.contents.set(path, '---\nbroken: [\n---\nbody\n');
	await env.plugin.saveNote('replace');
	assert.equal(s.error, null);
	assert.match(env.vault.contents.get(path)!, /^---\ndate created: "some date"\n/);
	assert.ok(env.vault.getAbstractFileByPath(path) instanceof TFile);
});

test('each new version is announced once', async () => {
	const env = await setup();
	let version = '9.0.0';
	http.handler = async () => ({ json: { tag_name: version } });
	const check = async () => {
		env.plugin.settings.lastUpdateCheck = 0;
		await env.plugin.maybeCheckForUpdate();
	};
	// createFragment is only needed to build the notice.
	(globalThis as unknown as { createFragment: () => string }).createFragment = () => 'update';
	await check();
	await check();
	assert.equal(notices.filter((n) => n === 'update').length, 1);
	version = '9.1.0';
	await check();
	assert.equal(notices.filter((n) => n === 'update').length, 2);
});
