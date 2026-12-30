import { test } from 'node:test';
import assert from 'node:assert/strict';
import { button, Deferred, openView, record, reviewed, settle, setup, textarea } from './harness';
import { notices } from './stubs/obsidian';

test('boxes are read-only while their text is being generated', async () => {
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

test('nothing is generated, and the buttons are off, while recording or stopping', async () => {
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

test('clearing a finished progress bar leaves the rest of the view alone', async () => {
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
