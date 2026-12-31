import { test } from 'node:test';
import assert from 'node:assert/strict';
import { button, openView, reviewed, settle, setup, textarea, type Env } from './harness';
import { Component, FakeEl, fakeDocument, modals, TFile } from './stubs/obsidian';
import { newSession } from '../src/types';

const byId = (root: FakeEl, suffix: string) => root.all((e) => !!e.attrs.id?.endsWith(suffix))[0];
const chipBox = (root: FakeEl, list: 'participants' | 'tags') => byId(root, `-${list}`);
const audio = (root: FakeEl) => root.all((e) => e.tag === 'audio')[0];
const tab = (root: FakeEl, label: string) => root.all((e) => e.attrs.role === 'tab' && e.text === label)[0];
const enter = { key: 'Enter', isComposing: false, preventDefault() {} };
const click = (el: FakeEl, detail = 1) => (el.onclick as unknown as (e: { detail: number }) => void)({ detail });

async function open(change?: (env: Env) => void) {
	fakeDocument.activeElement = null;
	const env = await setup();
	const s = reviewed(env);
	change?.(env);
	return { env, s, ...openView(env) };
}

test('a meeting with only audio, or only a memo, can be saved', async () => {
	const { view, root, s } = await open();
	s.transcript = s.summary = '';
	view.render();
	assert.equal(button(root, 'Save note').disabled, false);
	s.audioData = null;
	view.render();
	assert.equal(button(root, 'Save note').disabled, true);
	s.activeTab = 'memo';
	view.render();
	const area = textarea(root);
	area.value = 'agenda';
	area.oninput?.();
	assert.equal(button(root, 'Save note').disabled, false);
});

test('a memo left after an empty recording is still shown', async () => {
	const { view, root, env } = await open();
	env.plugin.session = Object.assign(newSession(), { memo: 'notes from the call', activeTab: 'memo' as const });
	view.render();
	assert.equal(textarea(root).value, 'notes from the call');
});

test('the same audio element carries on playing across renders', async () => {
	const { view, root, s } = await open();
	const player = audio(root);
	player.paused = false;
	s.activeTab = 'transcript';
	view.render();
	assert.equal(audio(root), player);
	// A browser that pauses a moved element is told to carry on.
	const append = FakeEl.prototype.appendChild;
	FakeEl.prototype.appendChild = function (this: FakeEl, el: FakeEl) {
		el.pause();
		append.call(this, el);
	};
	try {
		view.render();
	} finally {
		FakeEl.prototype.appendChild = append;
	}
	assert.equal(player.plays, 1);
	player.paused = true;
	view.render();
	assert.equal(player.plays, 1, 'paused audio stays paused');
});

test('the audio of a cleared meeting is released', async () => {
	const { view, root, env } = await open();
	const player = audio(root);
	player.paused = false;
	const real = URL.revokeObjectURL;
	const revoked: string[] = [];
	URL.revokeObjectURL = (u) => void revoked.push(u);
	try {
		env.plugin.session = newSession();
		view.render();
	} finally {
		URL.revokeObjectURL = real;
	}
	assert.deepEqual(revoked, [player.src]);
	assert.equal(player.paused, true);
});

test('a render keeps focus, caret, scroll and unconfirmed chip text', async () => {
	const { view, root } = await open();
	const box = chipBox(root, 'participants');
	box.value = 'Ali';
	box.focus();
	box.setSelectionRange(1, 2);
	textarea(root).scrollTop = 40;
	(view.contentEl as unknown as FakeEl).scrollTop = 90;
	view.render();
	const after = chipBox(root, 'participants');
	assert.notEqual(after, box);
	assert.equal(fakeDocument.activeElement, after);
	assert.equal(after.value, 'Ali');
	assert.deepEqual([after.selectionStart, after.selectionEnd], [1, 2]);
	assert.equal(textarea(root).scrollTop, 40);
	assert.equal((view.contentEl as unknown as FakeEl).scrollTop, 90);
});

test('nothing typed carries from one meeting into another', async () => {
	const { view, root, env, s } = await open();
	const box = chipBox(root, 'tags');
	box.value = 'secret';
	box.focus();
	env.plugin.session = Object.assign(newSession(), { transcript: 'other meeting' });
	view.render();
	assert.equal(chipBox(root, 'tags').value, '');
	assert.equal(fakeDocument.activeElement, null);
	assert.deepEqual(s.tags, []);
	assert.deepEqual(env.plugin.session.tags, []);
});

test('isEditing is true only while a writable text field has focus', async () => {
	const { view, root, s } = await open();
	assert.equal(view.isEditing(), false);
	textarea(root).focus();
	assert.equal(view.isEditing(), true);
	button(root, 'Save note').focus();
	assert.equal(view.isEditing(), false);
	s.status = 'summarizing';
	view.render();
	textarea(root).focus();
	assert.equal(view.isEditing(), false);
});

test('a typed chip is added on blur and by commitPending, but not by a render', async () => {
	const { view, root, s } = await open();
	const box = chipBox(root, 'participants');
	box.focus();
	box.value = 'Alice';
	view.render();
	assert.deepEqual(s.participants, []);
	const after = chipBox(root, 'participants');
	button(root, 'Save note').focus();
	assert.deepEqual(s.participants, ['Alice']);
	assert.equal(after.value, '');

	chipBox(root, 'tags').value = '#budget';
	view.commitPending();
	view.commitPending();
	assert.deepEqual(s.tags, ['budget']);
});

test('switching to another window does not add a half-typed chip', async () => {
	const { root, s } = await open();
	const box = chipBox(root, 'participants');
	box.focus();
	box.value = 'Al';
	box.onblur?.(); // the window lost focus: the box is still the active element
	assert.deepEqual(s.participants, []);
});

test('Enter during input-method composition does not add a chip', async () => {
	const { root, s } = await open();
	const box = chipBox(root, 'tags');
	box.value = 'ni';
	box.onkeydown?.({ ...enter, isComposing: true });
	assert.deepEqual(s.tags, []);
	box.onkeydown?.(enter);
	assert.deepEqual(s.tags, ['ni']);
});

test('the × controls are named buttons, and keyboard removal keeps focus nearby', async () => {
	const { root, s } = await open((env) => {
		Object.assign(env.plugin.session, { participants: ['Ann', 'Bo'], tags: ['x'], contextFiles: ['a/n.md'] });
	});
	for (const label of ['Remove participant Ann', 'Remove tag x', 'Remove context file a/n.md']) {
		assert.ok(button(root, label), label);
	}
	const ann = button(root, 'Remove participant Ann');
	ann.focus();
	click(ann, 0);
	assert.deepEqual(s.participants, ['Bo']);
	assert.equal(fakeDocument.activeElement, chipBox(root, 'participants'));
	const bo = button(root, 'Remove participant Bo');
	bo.focus();
	click(bo, 1);
	assert.equal(fakeDocument.activeElement, null, 'a mouse click does not pull focus into the box');
	const file = button(root, 'Remove context file a/n.md');
	file.focus();
	click(file, 0);
	assert.deepEqual(s.contextFiles, []);
	const focused = fakeDocument.activeElement as FakeEl | null;
	assert.ok(focused?.all((e) => e.text === 'Add').length);
});

test('a chosen context file is listed and can be removed', async () => {
	const { env, root, s } = await open();
	const file = Object.assign(new TFile(), { path: 'notes/agenda.md' });
	(env.plugin.app.vault as unknown as { getMarkdownFiles(): TFile[] }).getMarkdownFiles = () => [file];
	button(root, 'Add').onclick?.();
	(modals[0] as unknown as { onChooseItem(f: TFile): void }).onChooseItem(file);
	assert.deepEqual(s.contextFiles, ['notes/agenda.md']);
	click(button(root, 'Remove context file notes/agenda.md'));
	assert.deepEqual(s.contextFiles, []);
});

test('fields are named, and the review tabs work from the keyboard', async () => {
	const { root, s } = await open();
	const labels = root.all((e) => e.tag === 'label' && !!e.attrs.for);
	assert.deepEqual(
		labels.map((l) => root.all((e) => e.attrs.id === l.attrs.for).length),
		[1, 1, 1]
	);
	assert.ok(root.all((e) => e.tag === 'select' && e.attrs['aria-label'] === 'Thinking').length);
	assert.equal(tab(root, 'Summary').attrs['aria-selected'], 'true');
	assert.equal(tab(root, 'Memo').attrs.tabindex, '-1');
	tab(root, 'Summary').focus();
	tab(root, 'Summary').onkeydown?.({ key: 'ArrowLeft', preventDefault() {} });
	assert.equal(s.activeTab, 'memo');
	assert.equal(tab(root, 'Memo').attrs['aria-selected'], 'true');
	assert.equal(fakeDocument.activeElement, tab(root, 'Memo'));
});

test('status and errors are announced once, from a region that stays put', async () => {
	const { view, root, s } = await open();
	const live = root.all((e) => e.attrs['aria-live'] === 'polite')[0];
	assert.equal(live.text, 'Ready');
	let announcements = 0;
	live.setText = (t: string) => {
		announcements++;
		live.text = t;
	};
	view.render();
	view.render();
	assert.equal(announcements, 0);
	assert.equal(root.all((e) => e.attrs['aria-live'] === 'polite')[0], live);
	s.status = 'error';
	s.error = 'Server down';
	view.render();
	assert.equal(live.text, 'Error: Server down');
	assert.equal(announcements, 1);
});

test('each preview is unloaded before the next and on close', async () => {
	const { view } = await open((env) => {
		env.plugin.session.previewSummary = true;
	});
	const before = Component.live;
	view.render();
	view.render();
	assert.equal(Component.live, before);
	await (view as unknown as { onClose(): Promise<void> }).onClose();
	assert.equal(Component.live, before - 1);
});

const stream = (env: Env) =>
	Object.assign(env.plugin.session, { status: 'summarizing', stream: true, reasoningEffort: 'low' });

test('a streaming summary updates in place and follows the end', async () => {
	const { view, root, s } = await open(stream);
	const area = textarea(root);
	Object.assign(area, { scrollHeight: 500, clientHeight: 100, scrollTop: 400 });
	s.summary = 'more text';
	view.updateStreaming();
	assert.equal(textarea(root), area);
	assert.equal(area.value, 'more text');
	assert.equal(area.scrollTop, 500);
});

test('returning to a running stream starts at the bottom, and a scrolled-up one stays put', async () => {
	const { view, root, s } = await open(stream);
	// Every element made from here on has text below the fold.
	const real = FakeEl.prototype.createEl;
	FakeEl.prototype.createEl = function (this: FakeEl, ...args: Parameters<FakeEl['createEl']>) {
		return Object.assign(real.apply(this, args), { scrollHeight: 500, clientHeight: 100 });
	};
	try {
		s.activeTab = 'memo';
		view.render();
		s.activeTab = 'summary';
		view.render();
		assert.equal(textarea(root).scrollTop, 500);
		textarea(root).scrollTop = 30;
		view.render();
		assert.equal(textarea(root).scrollTop, 30);
		view.updateStreaming();
		assert.equal(textarea(root).scrollTop, 30);
	} finally {
		FakeEl.prototype.createEl = real;
	}
});

test('a box that only turns read-only for a title keeps its place', async () => {
	const { view, root, s } = await open();
	Object.assign(textarea(root), { scrollTop: 20 });
	s.status = 'summarizing';
	s.stream = true;
	view.render();
	assert.equal(textarea(root).scrollTop, 20);
});

test('Cancel acts on press, since a render before the release would lose the click', async () => {
	const { env, root } = await open();
	const run = env.plugin.retranscribe();
	await settle();
	const { signal } = env.ai.transcriptions[0];
	button(root, 'Cancel').onpointerdown!({ button: 2 });
	assert.equal(signal.aborted, false);
	button(root, 'Cancel').onpointerdown!({ button: 0 });
	assert.equal(signal.aborted, true);
	await run;
	assert.equal(env.plugin.session.status, 'ready');
});
