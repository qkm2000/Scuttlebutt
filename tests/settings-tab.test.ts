import { test } from 'node:test';
import assert from 'node:assert/strict';
import { media, setup } from './harness';
import { FakeEl, fakeDocument, http, notices } from './stubs/obsidian';
import { Setting as Rows } from './stubs/setting';
import { ScuttlebuttSettingTab } from '../src/settings-tab';

const tab = (root: FakeEl, label: string) => root.all((e) => e.attrs.role === 'tab' && e.text === label)[0];

// ---- settings --------------------------------------------------------------

async function settingsTab() {
	const env = await setup();
	Rows.made.length = 0;
	const tabUi = new ScuttlebuttSettingTab(env.plugin.app, env.plugin);
	const host = new FakeEl();
	(tabUi as unknown as { renderTabbedUi(s: unknown): void }).renderTabbedUi(new Rows(host));
	const rows = (name: string) => Rows.made.filter((r) => r.name === name);
	return { env, host, rows };
}

test('an emptied number box keeps the saved value and shows it again', async () => {
	const { env, rows } = await settingsTab();
	const s = env.plugin.settings;
	const timeout = rows('Request timeout')[0].text!;
	const before = s.sttTimeout;
	await timeout.type('');
	assert.equal(s.sttTimeout, before);
	timeout.inputEl.onblur?.();
	assert.equal(timeout.inputEl.value, String(before));
	await timeout.type('0');
	assert.equal(s.sttTimeout, 0);

	const low = rows('Low')[0].text!;
	const budget = s.reasoningBudgets.low;
	await low.type('');
	assert.equal(s.reasoningBudgets.low, budget);
	low.inputEl.onblur?.();
	assert.equal(low.inputEl.value, String(budget));
	await low.type('700');
	assert.equal(s.reasoningBudgets.low, 700);
});

test('device detection keeps the saved list when refused, and drops blank entries', async () => {
	const { env } = await settingsTab();
	const saved = [{ deviceId: 'usb', label: 'USB mic' }];
	env.plugin.settings.audioDevices = saved;
	const devices = (navigator as unknown as { mediaDevices: Record<string, unknown> }).mediaDevices;
	devices.enumerateDevices = async () => [
		{ kind: 'audioinput', deviceId: '', label: '' },
		{ kind: 'audioinput', deviceId: 'new', label: 'New mic' },
		{ kind: 'videoinput', deviceId: 'cam', label: 'Camera' },
	];
	const tabUi = new ScuttlebuttSettingTab(env.plugin.app, env.plugin);
	const detect = () => (tabUi as unknown as { detectDevices(): Promise<void> }).detectDevices();
	media.deny = true;
	await detect();
	assert.equal(env.plugin.settings.audioDevices, saved);
	assert.equal(notices.filter((n) => /Found/.test(n)).length, 0);
	media.deny = false;
	await detect();
	assert.deepEqual(env.plugin.settings.audioDevices, [{ deviceId: 'new', label: 'New mic' }]);
});

test('settings tabs have roles and move with the arrow keys', async () => {
	fakeDocument.activeElement = null;
	const { host } = await settingsTab();
	const general = tab(host, 'General');
	const output = tab(host, 'Output');
	assert.equal(general.attrs['aria-selected'], 'true');
	general.onkeydown?.({ key: 'End', preventDefault() {} });
	assert.equal(output.attrs['aria-selected'], 'true');
	assert.equal(output.attrs.tabindex, '0');
	assert.equal(general.attrs.tabindex, '-1');
	assert.equal(fakeDocument.activeElement, output);
});

test('a model name can be typed, and survives a test that does not list it', async () => {
	const { env, rows } = await settingsTab();
	const s = env.plugin.settings;
	const row = rows('Model')[0];
	const press = async () => rows('Test connection')[0].button!.press();
	const list = (...ids: string[]) => {
		http.handler = async () => ({ status: 200, text: '', json: { data: ids.map((id) => ({ id })) } });
	};
	s.sttModel = '';
	s.sttModels = [];
	await row.text!.type(' my-model ');
	assert.equal(s.sttModel, 'my-model');

	list('a', 'b');
	await press();
	assert.equal(s.sttModel, 'my-model');
	assert.equal(row.text!.inputEl.value, 'my-model');
	assert.equal(row.dropdown!.inputEl.value, '');
	assert.equal(row.dropdown!.disabled, false);

	// The hint row is not a model.
	await row.dropdown!.type('');
	assert.equal(s.sttModel, 'my-model');
	await row.dropdown!.type('b');
	assert.equal(s.sttModel, 'b');
	assert.equal(row.text!.inputEl.value, 'b');

	// Picked from a list, so another server's list replaces it.
	list('c', 'd');
	await press();
	assert.equal(s.sttModel, 'c');
	assert.equal(row.text!.inputEl.value, 'c');
});

test('default tags are edited as a list and cleaned up', async () => {
	const { env, rows } = await settingsTab();
	await rows('Default tags')[0].text!.type('#Sales, user research, ,Sales,');
	assert.deepEqual(env.plugin.settings.defaultTags, ['Sales', 'user-research']);
	await rows('Default tags')[0].text!.type('');
	assert.deepEqual(env.plugin.settings.defaultTags, []);
});
