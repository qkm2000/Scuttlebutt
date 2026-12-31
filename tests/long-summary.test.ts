import { test } from 'node:test';
import assert from 'node:assert/strict';
import './harness';
import { AIService } from '../src/ai';
import { DEFAULT_SETTINGS, ScuttlebuttSettings } from '../src/types';
import { splitText } from '../src/utils';

interface Ask {
	system: string;
	user: string;
	stream: boolean;
}

/** A model that can read `limit` characters, and answers `reply`. */
function model(limit: number, reply: (a: Ask) => string | Response, refusal?: () => Response): Ask[] {
	const asked: Ask[] = [];
	(window as unknown as { fetch: unknown }).fetch = async (_url: string, init: { body: string }) => {
		const body = JSON.parse(init.body) as { messages: { content: string }[]; stream?: boolean };
		const ask = { system: body.messages[0].content, user: body.messages[1].content, stream: !!body.stream };
		asked.push(ask);
		if (ask.system.length + ask.user.length > limit) {
			return refusal?.() ?? new Response(`{"error":{"message":"This model's maximum context length is ${limit} tokens."}}`, { status: 400 });
		}
		const out = reply(ask);
		if (out instanceof Response) return out;
		return ask.stream
			? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: out }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
			: new Response(JSON.stringify({ choices: [{ message: { content: out }, finish_reason: 'stop' }] }));
	};
	return asked;
}
const service = (over: Partial<ScuttlebuttSettings> = {}) =>
	new AIService({ ...DEFAULT_SETTINGS, llmEndpoint: 'http://x/v1', llmModel: 'm', summaryPrompt: 'SUMMARY', ...over });
const lines = (n: number) => Array.from({ length: n }, (_, i) => `Speaker ${(i % 2) + 1}: this is line number ${i}.`).join('\n');
const input = (transcript: string, contextDocs: { path: string; content: string }[] = []) => ({ transcript, memo: 'my memo', participants: 'Bo', contextDocs });
const isPart = (a: Ask) => /# Part \d+ of/.test(a.user);

test('a meeting that fits is sent once, whole, with its context notes', async () => {
	const doc = { path: 'a.md', content: 'x'.repeat(5000) };
	const asked = model(1e6, () => 'done');
	const r = await service().summarize(input(lines(500), [doc]));
	assert.deepEqual([r.summary, r.docs, r.parts], ['done', 'full', 0]);
	assert.equal(asked.length, 1);
	assert.ok(asked[0].user.includes(doc.content) && asked[0].user.includes('line number 499'));
});

test('context notes give way before the transcript does', async () => {
	const docs = [{ path: 'long.md', content: 'x'.repeat(9000) }, { path: 'short.md', content: 'brief' }];
	const text = lines(100);
	let asked = model(text.length + 4000, () => 'done');
	let r = await service().summarize(input(text, docs));
	assert.deepEqual([r.docs, r.parts, asked.length], ['shortened', 0, 2]);
	assert.match(asked[1].user, /\[shortened\][\s\S]*brief/);

	asked = model(text.length + 300, () => 'done');
	r = await service().summarize(input(text, docs));
	assert.deepEqual([r.docs, r.parts, asked.length], ['none', 0, 3]);
	assert.ok(asked[2].user.includes('line number 99'));
});

test('a long transcript is read in parts, losing nothing, and then summarized', async () => {
	for (const onDelta of [undefined, () => {}]) {
		const text = lines(1000);
		const progress: string[] = [];
		const asked = model(9000, (a) => (isPart(a) ? `- noted ${/line number \d+/.exec(a.user)![0]}` : 'final'));
		const r = await service().summarize(input(text), { onDelta, onPart: (i, n) => progress.push(`${i}/${n}`) });
		const parts = asked.filter((a) => isPart(a) && a.system.length + a.user.length <= 9000);
		assert.equal(r.summary, 'final');
		assert.equal(r.parts, parts.length);
		// Only the last part may be small.
		assert.ok(parts.slice(0, -1).every((p) => p.user.length > 3000), parts.map((p) => p.user.length).join());
		const seen = parts.map((a) => a.user).join('\n');
		for (let i = 0; i < 1000; i++) assert.ok(seen.includes(`line number ${i}.`), `line ${i}`);
		const last = asked[asked.length - 1];
		assert.equal(last.system, 'SUMMARY');
		assert.ok(last.user.includes('my memo') && last.user.includes('- noted line number 0'));
		assert.equal(progress[progress.length - 1], `${parts.length}/${parts.length}`);
	}
});

test('notes that are still too long together are condensed again', async () => {
	const asked = model(6000, (a) => (isPart(a) ? '- ' + 'n'.repeat(a.user.includes('Speaker') ? 1500 : 200) : 'final'));
	const r = await service().summarize(input(lines(1000)));
	assert.equal(r.summary, 'final');
	assert.ok(asked.some((a) => isPart(a) && a.user.includes('nnn')));
	assert.ok(r.parts > 5);
});

test('a part that fails ends the run instead of leaving a gap', async () => {
	let n = 0;
	model(9000, (a) => (isPart(a) && ++n === 3 ? new Response('down', { status: 503 }) : '- ok'));
	await assert.rejects(service().summarize(input(lines(1000))), /503/);
	n = 0;
	model(9000, (a) => (isPart(a) && ++n === 3 ? '' : '- ok'));
	await assert.rejects(service().summarize(input(lines(1000))), /nothing for part 3/);
});

test('it gives up when splitting cannot help', async () => {
	const none = model(10, () => 'x');
	await assert.rejects(service().summarize(input(lines(1000))), /larger context/);
	assert.ok(none.length < 12, `${none.length} requests`);
	const parrot = model(9000, (a) => (isPart(a) ? a.user : 'x'));
	await assert.rejects(service().summarize(input(lines(1000))), /larger context/);
	assert.ok(parrot.length < 30, `${parrot.length} requests`);
});

test('cancelling between parts stops the run', async () => {
	const c = new AbortController();
	const asked = model(9000, () => '- ok');
	(window as unknown as { fetch: unknown }).fetch = ((inner) => async (u: string, i: { body: string; signal: AbortSignal }) => {
		if (i.signal.aborted) throw new DOMException('x', 'AbortError');
		return inner(u, i);
	})((window as unknown as { fetch: (u: string, i: unknown) => Promise<Response> }).fetch);
	const run = service().summarize(input(lines(1000)), { signal: c.signal, onPart: (i, n) => i === 2 && n > 4 && c.abort() });
	await assert.rejects(run, { name: 'AbortError' });
	assert.ok(asked.length < 8);
});

test('only a refusal for length splits the transcript', async () => {
	const refuse = (status: number, text: string) => () => new Response(text, { status });
	const tooLong: [number, string][] = [
		[400, '{"error":{"code":"context_length_exceeded"}}'],
		[400, 'prompt is too long: 210000 tokens > 200000 maximum'],
		[400, 'the request exceeds the available context size, try increasing it'],
		[500, 'the request exceeds the available context size'],
		[413, 'Request Entity Too Large'],
	];
	for (const [status, text] of tooLong) {
		model(9000, () => '- ok', refuse(status, text));
		assert.ok((await service().summarize(input(lines(1000)))).parts > 1, text);
	}
	const other: [number, string][] = [
		[429, 'Rate limit exceeded: 30000 tokens per minute'],
		[413, 'Request too large for model on tokens per minute (TPM)'],
		[400, 'unknown model'],
		[401, 'context length'],
	];
	for (const [status, text] of other) {
		const asked = model(9000, () => '- ok', refuse(status, text));
		await assert.rejects(service().summarize(input(lines(1000))), new RegExp(String(status)));
		assert.ok(!asked.some(isPart), text);
	}
});

test('splitText cuts at lines, sentences or words, and repeats the speaker', () => {
	assert.deepEqual(splitText('a\nb', 10), ['a\nb']);
	assert.deepEqual(splitText('', 10), []);
	assert.deepEqual(splitText('one line\ntwo line\nthree', 18), ['one line\ntwo line', 'three']);
	assert.deepEqual(splitText('First one. Second one here', 16), ['First one.', 'Second one here']);
	assert.deepEqual(splitText('第一句话。第二句话在这里', 8), ['第一句话。', '第二句话在这里']);
	const turn = splitText('Ann: ' + 'word '.repeat(40), 60);
	assert.ok(turn.length > 3 && turn.every((p) => p.startsWith('Ann: ') && p.length <= 60));
	const emoji = splitText('😀'.repeat(50), 21);
	assert.equal(emoji.join(''), '😀'.repeat(50));
	assert.ok(emoji.every((p) => !/[\uD800-\uDBFF]$/.test(p)));
});
