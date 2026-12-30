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

/** Serve each path from `routes`, and 404 for the rest. Returns the paths asked for. */
function serve(routes: Record<string, { status?: number; json?: unknown; text?: string }>): string[] {
	const asked: string[] = [];
	http.handler = async (o) => {
		const path = new URL((o as { url: string }).url).pathname;
		asked.push(path);
		return { status: 200, text: '', ...(routes[path] ?? { status: 404, text: 'no route' }) };
	};
	return asked;
}
const ids = (r: { models: { id: string }[] }) => r.models.map((m) => m.id);

test('a server without /v1/models is asked for its own list, with its default first', async () => {
	const asked = serve({
		'/models/catalog': { json: { models: ['tiny', 'large-v3'], default: 'large-v3', loaded: [] } },
	});
	const r = await testEndpoint('http://x/v1/', '');
	assert.equal(r.ok, true);
	assert.deepEqual(ids(r), ['large-v3', 'tiny']);
	assert.deepEqual(asked, ['/v1/models', '/models/catalog']);

	// Older versions of that server have only the list of loaded models.
	serve({ '/models/list': { json: { models: ['small'] } } });
	assert.deepEqual(ids(await testEndpoint('http://x/v1', '')), ['small']);
	serve({ '/models/list': { json: { models: [] } } });
	assert.match((await testEndpoint('http://x/v1', '')).message, /type the name/);
});

test('other routes are tried only when the first is missing, and the first is the one reported', async () => {
	const asked = serve({ '/v1/models': { status: 401, text: 'bad key' }, '/models/catalog': { json: { models: ['a'] } } });
	assert.match((await testEndpoint('http://x/v1', 'k')).message, /401/);
	assert.deepEqual(asked, ['/v1/models']);

	serve({ '/models/catalog': { status: 500, text: 'boom' } });
	assert.match((await testEndpoint('http://x/v1', '')).message, /404: no route/);

	// Without /v1 there is no server root to go back to.
	const plain = serve({ '/models/catalog': { json: { models: ['a'] } } });
	assert.equal((await testEndpoint('http://x/api', '')).ok, false);
	assert.deepEqual(plain, ['/api/models']);
});

test('model lists come in several shapes', async () => {
	for (const json of [{ data: [{ id: 'a' }, { id: 'b' }] }, { models: [{ name: 'a' }, { name: 'b' }] }, ['a', 'b', 'a', '', null]]) {
		serve({ '/v1/models': { json } });
		assert.deepEqual(ids(await testEndpoint('http://x/v1', '')), ['a', 'b']);
	}
});
