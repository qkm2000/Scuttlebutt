import { test } from 'node:test';
import assert from 'node:assert/strict';
import './harness';
import { http } from './stubs/obsidian';
import { testEndpoint } from '../src/ai';
import { ScuttlebuttSettingTab } from '../src/settings-tab';

test('the endpoint test refuses cached replies', async () => {
	let headers: Record<string, string> = {};
	http.handler = async (o) => {
		headers = (o as { headers: Record<string, string> }).headers;
		return { status: 200, json: { data: [{ id: 'm' }] }, text: '' };
	};
	assert.equal((await testEndpoint('http://x/v1', 'key')).ok, true);
	assert.equal(headers['Cache-Control'], 'no-cache');
	assert.equal(headers.Pragma, 'no-cache');
	assert.equal(headers.Authorization, 'Bearer key');
});

test('a failed test keeps the saved model and model list', async () => {
	http.handler = async () => ({ status: 500, text: 'down' });
	const settings = { llmEndpoint: 'http://x/v1', llmApiKey: '', llmModel: 'm', llmModels: [{ id: 'm', name: 'm' }] };
	const tab = new ScuttlebuttSettingTab({} as never, { settings, saveSettings: async () => {} } as never);
	let press!: () => Promise<void>;
	const button = {
		setButtonText: () => button,
		setDisabled: () => button,
		onClick: (fn: () => Promise<void>) => {
			press = fn;
			return button;
		},
	};
	const setting = { controlEl: { prepend() {} }, addButton: (cb: (b: typeof button) => void) => cb(button) };
	(tab as unknown as { renderTest(s: unknown, o: unknown): void }).renderTest(setting, {
		endpointKey: 'llmEndpoint',
		apiKeyKey: 'llmApiKey',
		modelKey: 'llmModel',
		modelsKey: 'llmModels',
	});
	await press();
	assert.equal(settings.llmModel, 'm');
	assert.equal(settings.llmModels.length, 1);
});
