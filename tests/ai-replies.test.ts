import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewed, settle, setup } from './harness';
import { http, noticeDurations, notices } from './stubs/obsidian';
import { AIService } from '../src/ai';
import { DEFAULT_SETTINGS } from '../src/types';
import { parseTranscriptResponse } from '../src/utils';

test('a transcription reply is never passed through as raw JSON or HTML', () => {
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

test('cancel stops waiting for the uncancellable fallback request', async () => {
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

test('a reply stopped at the token limit is flagged, including its last unterminated line', async () => {
	await setup();
	const streamed = await server([() => sse(delta('half a '), delta('summary', 'length'))]).summarize(true);
	assert.equal(streamed.summary, 'half a summary');
	assert.equal(streamed.truncated, true);
	const oneShot = await server([() => whole('half', 'length')]).summarize(false);
	assert.equal(oneShot.truncated, true);
});

test('an answer that is only thinking says where the budget went', async () => {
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

test('a streamed error event is a failure, not ignored and not retried', async () => {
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

test('the plugin keeps a cut-off summary and says so until dismissed', async () => {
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

test('rejected reasoning parameters are dropped once, streaming or not', async () => {
	await setup();
	for (const stream of [true, false]) {
		const s = server([rejected('unknown field'), () => (stream ? sse(delta('ok')) : whole('ok'))]);
		assert.equal((await s.summarize(stream)).summary, 'ok');
		assert.equal(s.sent.length, 2);
		assert.ok('chat_template_kwargs' in s.sent[0]);
		assert.ok(!('chat_template_kwargs' in s.sent[1]));
	}
});

test('a second rejection shows its own error, with no further requests', async () => {
	await setup();
	const oneShot = server([rejected('first', 422), rejected('second', 422)]);
	await assert.rejects(oneShot.summarize(false), /second/);
	assert.equal(oneShot.sent.length, 2);
	// Streaming also tries without streaming, and doesn't send the rejected parameters again.
	const streamed = server([rejected('first', 422), rejected('second', 422), rejected('third', 422)]);
	await assert.rejects(streamed.summarize(true), /third/);
	assert.equal(streamed.sent.length, 3);
	const down = server([rejected('boom', 500)]);
	await assert.rejects(down.summarize(true), /boom/);
	assert.equal(down.sent.length, 1);
});

test('a server that cannot stream still gets the one-shot fallback', async () => {
	await setup();
	const s = server([(body) => (body.stream ? new Response('Streaming is not supported', { status: 400 }) : whole('ok'))]);
	assert.equal((await s.summarize(true)).summary, 'ok');
	const plain = server([() => whole('ok')]); // ignores `stream`
	assert.equal((await plain.summarize(true)).summary, 'ok');
});

test('whether to try without streaming is decided by the status, not the wording', async () => {
	await setup();
	for (const status of [401, 403, 404, 408, 429, 500, 502, 503]) {
		const s = server([rejected('streaming is not supported', status)]);
		await assert.rejects(s.summarize(true), /not supported/, String(status));
		assert.equal(s.sent.length, 1, String(status));
	}
	for (const status of [405, 406, 415, 501]) {
		const s = server([rejected('no', status), () => whole('ok')]);
		assert.equal((await s.summarize(true)).summary, 'ok', String(status));
		assert.equal(s.sent.length, 2, String(status));
		assert.ok(!s.sent[1].stream);
	}
});

test('rejected reasoning parameters are not sent again without streaming', async () => {
	await setup();
	for (const status of [400, 422]) {
		const s = server([rejected('no', status), rejected('no', status), () => whole('ok')]);
		assert.equal((await s.summarize(true)).summary, 'ok');
		assert.deepEqual(
			s.sent.map((b) => [!!b.stream, 'chat_template_kwargs' in b]),
			[
				[true, true],
				[true, false],
				[false, false],
			]
		);
	}
});

test('a blank "text" field gives way to the words elsewhere in the reply', () => {
	assert.equal(parseTranscriptResponse('{"text":"","segments":[{"text":"a"},{"text":"b"}]}'), 'a b');
	assert.equal(parseTranscriptResponse('{"text":" ","transcript":"c"}'), 'c');
	assert.equal(
		parseTranscriptResponse('{"text":"","results":{"channels":[{"alternatives":[{"transcript":"deep"}]}]}}'),
		'deep'
	);
	assert.equal(parseTranscriptResponse('{"text":"d","segments":[{"text":" ","speaker":"SPEAKER_00"}]}'), 'd');
	assert.equal(parseTranscriptResponse('{"text":"","segments":[{"text":" "}],"transcript":""}'), '');
	assert.throws(() => parseTranscriptResponse('{"duration":3}'), /no text/);
});

test('a reply that is only thinking says so, shows it and keeps the previous summary', async () => {
	for (const stream of [true, false]) {
		const env = await setup();
		const s = reviewed(env);
		s.stream = env.plugin.settings.streamSummary = stream;
		server([
			() =>
				stream
					? sse(delta('', 'stop', { reasoning_content: 'all in here' }))
					: whole('', 'stop', { reasoning_content: 'all in here' }),
		]);
		env.plugin.ai = new AIService({ ...DEFAULT_SETTINGS, llmModel: 'm' });
		await env.plugin.regenerateSummary();
		assert.equal(s.summary, 'old summary');
		assert.equal(s.reasoning, 'all in here');
		assert.match(s.error ?? '', /only thinking and no summary/);
		assert.doesNotMatch(s.error ?? '', /budget/);
	}
});
