import { test } from 'node:test';
import assert from 'node:assert/strict';
import './harness';
import { http } from './stubs/obsidian';
import { AIService, ThinkingOnlyError } from '../src/ai';
import { DEFAULT_SETTINGS } from '../src/types';
import { buildMultipart, sanitizeFileName, structureSummary } from '../src/utils';

type Init = { headers: Record<string, string>; body: string; signal: AbortSignal };

function fakeFetch(reply: (init: Init) => Response | Promise<Response>): Init[] {
	const sent: Init[] = [];
	(window as unknown as { fetch: unknown }).fetch = async (_url: string, init: Init) => {
		sent.push(init);
		return reply(init);
	};
	return sent;
}

const service = (extra = {}) => new AIService({ ...DEFAULT_SETTINGS, llmModel: 'm', sttModel: 's', ...extra });
const input = { transcript: 't', memo: '', participants: '', contextDocs: [] };
const event = (content: string, finish: string | null = null, extra = {}) =>
	`data: ${JSON.stringify({ choices: [{ delta: { content, ...extra }, finish_reason: finish }] })}\n\n`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A stream the test feeds by hand. */
function openStream() {
	const encoder = new TextEncoder();
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const state = { cancelled: false };
	const body = new ReadableStream<Uint8Array>({
		start: (c) => void (controller = c),
		cancel: () => void (state.cancelled = true),
	});
	return {
		response: new Response(body),
		send: (text: string) => controller.enqueue(encoder.encode(text)),
		close: () => controller.close(),
		state,
	};
}

test('a transcription upload always needs a preflight, even without an API key', async () => {
	const sent = fakeFetch(() => new Response('{"text":"hi"}'));
	await service().transcribe(new ArrayBuffer(1), 'a.webm', 'audio/webm', false);
	assert.equal(sent[0].headers['Cache-Control'], 'no-cache');
	assert.equal(sent[0].headers.Authorization, undefined);
});

test('a quote or line break in an uploaded file name is escaped', () => {
	const { body } = buildMultipart(
		{},
		{ field: 'file', filename: 'Call "final"\r\n.mp3', type: 'audio/mpeg', data: new ArrayBuffer(0) }
	);
	assert.ok(new TextDecoder().decode(body).includes('filename="Call %22final%22%0D%0A.mp3"\r\n'));
});

test('a "#" line inside a code block is not a heading', () => {
	for (const block of ['```bash\n# install\n```', '~~~~\n~~~\n# install\n~~~~', '   ```\r\n# install\r\n```\r']) {
		assert.equal(structureSummary(`Overview.\n${block}\n# Next`, 'T'), `# T\n\nOverview.\n${block}\n## Next`);
	}
	// An inline span is not a fence, so the heading after it still counts.
	assert.equal(structureSummary('```a``` b\n# Next', 'T'), '# T\n\n```a``` b\n## Next');
});

test('when there are several H1s none is lost', () => {
	assert.equal(structureSummary('# Decisions\na\n# Actions\nb', 'T'), '# T\n\n## Decisions\na\n## Actions\nb');
	// The title itself is not written twice.
	assert.equal(structureSummary('# T\na\n# Actions', 'T'), '# T\na\n## Actions');
});

test('a near miss of <EMPTY> is not used as a title', async () => {
	for (const reply of ['<EMPTY>', '"<EMPTY>"', '<EMPTY>.', 'empty', "'Empty'."]) {
		fakeFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: reply } }] })));
		assert.equal(await service().generateTitle('x'), '', reply);
	}
	fakeFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: 'Empty desks' } }] })));
	assert.equal(await service().generateTitle('x'), 'Empty desks');
});

test('file names are limited by bytes too, without splitting a character', () => {
	const bytes = (s: string) => new TextEncoder().encode(s).length;
	assert.equal(sanitizeFileName('会'.repeat(100)), '会'.repeat(66));
	assert.equal(sanitizeFileName('a' + '😀'.repeat(80)), 'a' + '😀'.repeat(49));
	assert.ok(bytes(sanitizeFileName('é'.repeat(300))) <= 200);
	assert.equal(sanitizeFileName('x'.repeat(119) + '😀'), 'x'.repeat(119));
	assert.equal(sanitizeFileName('x'.repeat(119) + ' y'), 'x'.repeat(119));
});

test('a stream that closes without [DONE] or a finish_reason is flagged', async () => {
	const run = async (body: string) => {
		fakeFetch(() => new Response(body));
		return service().summarize(input, { onDelta: () => {} });
	};
	assert.equal((await run(event('half'))).endedEarly, true);
	assert.equal((await run(event('all', 'stop'))).endedEarly, false);
	assert.equal((await run(event('all') + 'data: [DONE]')).endedEarly, false);
});

test('a stream that closes before any answer says so, and keeps the thinking', async () => {
	let sent = fakeFetch(() => new Response(event('')));
	await assert.rejects(service().summarize(input, { onDelta: () => {} }), /connection closed/);
	assert.equal(sent.length, 1);

	sent = fakeFetch(() => new Response(event('', null, { reasoning_content: 'hmm' })));
	await assert.rejects(service().summarize(input, { onDelta: () => {} }), (err) => {
		assert.ok(err instanceof ThinkingOnlyError);
		assert.equal(err.reasoning, 'hmm');
		assert.match(err.message, /connection closed/);
		return true;
	});
	assert.equal(sent.length, 1);
});

test('streaming updates are throttled, catch up in a pause and stop with the request', async () => {
	const stream = openStream();
	fakeFetch(() => stream.response);
	const calls: string[] = [];
	const run = service().summarize(input, { onDelta: (answer) => void calls.push(answer) });
	for (let i = 0; i < 30; i++) {
		stream.send(event('x'));
		await wait(1);
	}
	assert.ok(calls.length < 5, `${calls.length} calls`);
	await wait(150);
	assert.equal(calls[calls.length - 1], 'x'.repeat(30));
	// One is still pending when the stream ends.
	stream.send(event('y'));
	await wait(1);
	stream.send(event('z', 'stop'));
	await wait(1);
	stream.close();
	await run;
	const count = calls.length;
	assert.equal(calls[count - 1], 'x'.repeat(30) + 'yz');
	await wait(150);
	assert.equal(calls.length, count);
});

test('no streaming update arrives after the request fails', async () => {
	const stream = openStream();
	fakeFetch(() => stream.response);
	let calls = 0;
	const controller = new AbortController();
	const run = service().summarize(input, { signal: controller.signal, onDelta: () => void calls++ });
	await wait(1);
	stream.send(event('a'));
	await wait(1);
	stream.send(event('b')); // waits its turn
	await wait(1);
	stream.send('data: {"error":{"message":"out of memory"}}\n\n');
	await assert.rejects(run, /out of memory/);
	const count = calls;
	await wait(150);
	assert.equal(calls, count);
});

test('an error in the middle of a stream releases the connection', async () => {
	const stream = openStream(); // never closed by the server
	const sent = fakeFetch(() => stream.response);
	const run = service().summarize(input, { onDelta: () => {} });
	await wait(1);
	stream.send('data: {"error":{"message":"out of memory"}}\n\n');
	await assert.rejects(run, /out of memory/);
	assert.equal(sent[0].signal.aborted, true);
});

test('the timeout stops a stalled request, streaming or not', async () => {
	const stalled = (init: Init) =>
		new Promise<Response>((_, reject) =>
			init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
		);
	http.handler = () => assert.fail('a timed out request is not sent again');
	for (const onDelta of [undefined, () => {}]) {
		const sent = fakeFetch(stalled);
		await assert.rejects(service({ llmTimeout: 0.02 }).summarize(input, { onDelta }), /timed out/);
		assert.equal(sent.length, 1);
	}
});

test('the summary is told the date of the meeting', async () => {
	const sent = fakeFetch(() => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] })));
	await service().summarize({ ...input, date: new Date(2025, 0, 10) });
	assert.match(sent[0].body, /Current date: 2025-01-10/);
});
