import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, disk, FakeRecorder, media, openView, record, reviewed, settle, setup, textarea } from './harness';
import { FakeEl, notices } from './stubs/obsidian';
import { ScuttlebuttSettingTab } from '../src/settings-tab';

test('changed settings reach the next recording unless chosen in the sidebar', async () => {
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
	const reset = env.plugin.requestNewSession();
	click('Discard');
	await reset;
	s = env.plugin.session;
	assert.equal(s.stream, true);
});

test('a saved device that is not detected shows as unavailable', async () => {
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

test('a missing mic falls back to the default; a refusal does not', async () => {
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

test('a key in data.json is newer than the stored one', async () => {
	const secrets = vaultSecrets({ [STT]: 'old' });
	const env = await setup(undefined, { data: { sttApiKey: 'new' }, secrets });
	assert.equal(env.plugin.settings.sttApiKey, 'new');
	assert.equal(secrets.kept.get(STT), 'new');
	assert.equal(env.saved[env.saved.length - 1].sttApiKey, '');
});

test('one key failing neither erases it nor exposes the other', async () => {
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

test('falling back to data.json is announced once', async () => {
	// setup() clears notices before onload, so what is here came from this plugin.
	const env = await setup(undefined, { data: { sttApiKey: 'a', llmApiKey: 'b' }, secrets: vaultSecrets({}, [STT, LLM]) });
	env.plugin.setApiKey('stt', 'c');
	assert.equal(notices.filter((n) => /plain text/.test(n)).length, 1);
	assert.ok(!notices.join().match(/\b[abc]\b.*key/));
});

// ---- run options follow settings -------------------------------------------

const runOptions = (root: FakeEl) => {
	const [diarize, stream] = root.all((e) => e.tag === 'input' && e.attrs.type === 'checkbox');
	const thinking = root.all((e) => e.tag === 'select')[0];
	return { diarize, stream, thinking };
};

test('changing a setting updates the sidebar in place and reaches Regenerate on the open meeting', async () => {
	const env = await setup();
	reviewed(env);
	const { root } = openView(env);
	const before = runOptions(root);
	const area = textarea(root);

	Object.assign(env.plugin.settings, { sttDiarize: true, reasoningEffort: 'high', streamSummary: false });
	await env.plugin.saveSettings();
	assert.equal(textarea(root), area, 'no re-render');
	assert.deepEqual([before.diarize.checked, before.stream.checked, before.thinking.value], [true, false, 'high']);

	const run = env.plugin.regenerateSummary();
	await settle();
	assert.equal(env.ai.summaries[0].reasoning, 'high');
	assert.equal(env.ai.summaries[0].onDelta, undefined);
	env.ai.summaries[0].resolve({ summary: 'new', reasoning: '' });
	await run;
});

test('a recording and its pipeline keep the options they started with', async () => {
	const env = await setup();
	const { root } = openView(env);
	await record(env);
	Object.assign(env.plugin.settings, { sttDiarize: true, reasoningEffort: 'high', streamSummary: false });
	await env.plugin.saveSettings();
	const shown = () => {
		const o = runOptions(root);
		return [o.diarize.checked, o.stream.checked, o.thinking.value];
	};
	assert.deepEqual(shown(), [false, true, 'off']);

	await env.plugin.stopRecording();
	assert.equal(env.ai.transcriptions[0].diarize, false);
	assert.deepEqual(shown(), [false, true, 'off']);
	env.ai.transcriptions[0].resolve({ text: 'words', hasSpeakers: false });
	await settle();
	assert.equal(env.ai.summaries[0].reasoning, 'off');
	assert.ok(env.ai.summaries[0].onDelta);
	env.ai.summaries[0].resolve({ summary: 'done', reasoning: '' });
	await settle();
	// Finished: the sidebar is back to what the next run would use.
	assert.deepEqual(shown(), [true, false, 'high']);

	const again = env.plugin.retranscribe();
	await settle();
	assert.equal(env.ai.transcriptions[1].diarize, true);
	env.ai.transcriptions[1].resolve({ text: 'words', hasSpeakers: true });
	await again;
});

test('an unreadable key is reported once, without details, and is not erased', async () => {
	let writes = 0;
	const secrets = {
		getSecret: (): string | null => {
			throw new Error('keychain says sk-secret');
		},
		setSecret: () => void writes++,
	};
	const env = await setup(undefined, { secrets });
	await env.plugin.saveSettings();
	assert.equal(notices.filter((n) => /Could not read your API key from secure storage/.test(n)).length, 1);
	assert.doesNotMatch(notices.join(), /sk-secret/);
	assert.equal(writes, 0);
});
