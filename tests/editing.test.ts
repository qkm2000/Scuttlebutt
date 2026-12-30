import { test } from 'node:test';
import assert from 'node:assert/strict';
import { click, record, reviewed, settle, setup } from './harness';
import { modals, notices } from './stubs/obsidian';
import { mergeTags } from '../src/utils';

test('regenerating over a hand-edited summary asks first, and dismissing keeps it', async () => {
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

test('re-transcribe and Transcribe ask before replacing an edited transcript', async () => {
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

test('a summary typed during transcription is not replaced without asking', async () => {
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

test('a blank title or tag list keeps the current one and does not claim an update', async () => {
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

test('a title and tags typed during automatic naming survive', async () => {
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

test('a title or tags changed while regenerating are kept, and the user is told', async () => {
	const env = await setup();
	const s = reviewed(env);
	s.title = 'Old';
	s.tags = ['stays', 'Dropped'];

	let run = env.plugin.regenerateTitle();
	await settle();
	s.title = 'Typed';
	env.ai.titles[0].resolve('Generated');
	await run;
	assert.equal(s.title, 'Typed');
	assert.match(notices.join(), /Kept the title you typed/);
	assert.doesNotMatch(s.progressLabel, /updated/);

	env.ai.holdTags = true;
	run = env.plugin.regenerateTags();
	await settle();
	s.tags = ['stays', 'mine'];
	env.ai.tags[0].resolve(['dropped', 'fresh', 'Mine']);
	await run;
	assert.deepEqual(s.tags, ['fresh', 'Mine']);
	assert.match(notices.join(), /Kept the tag changes/);
});
