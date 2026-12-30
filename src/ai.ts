import { requestUrl } from 'obsidian';
import {
	buildMultipart,
	errorMessage,
	isRecord,
	joinUrl,
	normalizeTag,
	parseTagArray,
	parseTranscriptResponse,
	reasoningParams,
	ReasoningLevel,
	responseHasSpeakers,
	sanitizeTitle,
	splitReasoning,
	str,
	stripCodeFences,
	stripThink,
	todayStamp,
	truncate,
} from './utils';
import { ContextDoc, ContextLengthError, Fit, summarizeToFit } from './long-summary';
import { ModelOption, ScuttlebuttSettings } from './types';

const TEST_TIMEOUT = 10_000;

/** Least time between streaming updates: each one re-parses and redraws the whole reply. */
const DELTA_INTERVAL = 100;

// Race a promise against a timeout. `ms <= 0` disables the timeout (wait
// indefinitely) — used when a server's timeout is configured to 0.
/**
 * Milliseconds for a configured timeout (in seconds), guarding a corrupt/blank value.
 * 0 means "wait indefinitely"; anything not a finite number >= 0 falls back to 300s so a
 * bad `data.json` can't turn every request into an instant NaN-timeout failure.
 */
function safeTimeoutMs(seconds: number): number {
	return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 300_000;
}

/** The first `choices[0]` entry of an OpenAI-style response, as a record, if present. */
function firstChoice(data: unknown): Record<string, unknown> | undefined {
	if (!isRecord(data) || !Array.isArray(data.choices)) return undefined;
	const first = (data.choices as unknown[])[0];
	return isRecord(first) ? first : undefined;
}

/** Settle with `promise`, or reject as soon as `signal` aborts, for requests that can't be cancelled. */
function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new DOMException('Request cancelled', 'AbortError'));
		signal.addEventListener('abort', onAbort, { once: true });
		void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
	});
}

/** The server answered with an error status. */
export class HttpError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
	}
}

/** The server answered and said no. Sending the same request without streaming would not help. */
class ServerError extends Error {}

/** A refusal of the streaming request itself; the one-shot request may still work. */
class StreamRefused extends Error {}

/**
 * Statuses that can mean "not like that": a bad request, method, format or parameter. Anything
 * else (auth, missing model or route, rate limit, server failure) would fail the same way again.
 */
const RETRY_WITHOUT_STREAMING = new Set([400, 405, 406, 415, 422, 501]);

/** Servers word this their own way, and a rate limit can read much the same. */
const TOO_LONG =
	/context[ _-]?(length|window|size)|maximum context|max_model_len|\b(prompt|input|request|message)s?( is| are)? too (long|large)|too many (input |prompt )?tokens|exceeds?\b.{0,60}\b(context|token limit)/i;
const RATE_LIMIT = /rate.?limit|quota|\bper (second|minute|hour|day)\b/i;

/** True if the server refused the request for holding more text than the model can read. */
function isTooLong(text: string, status?: number): boolean {
	if (RATE_LIMIT.test(text)) return false;
	if (status === 413) return true;
	return (status === undefined || status === 400 || status === 422 || status === 500) && TOO_LONG.test(text);
}

/** The reply held thinking but no answer. Carries the thinking so it can still be shown. */
export class ThinkingOnlyError extends Error {
	constructor(
		readonly reasoning: string,
		message = 'The model returned only thinking and no summary.'
	) {
		super(message);
	}
}

/** Statuses a server uses to reject parameters it doesn't know. */
function rejectsParams(status: number): boolean {
	return status === 400 || status === 422;
}

/**
 * A chat reply. `truncated` means it stopped at the token limit, `endedEarly` that the
 * stream closed without saying it was finished.
 */
interface Reply {
	answer: string;
	reasoning: string;
	truncated: boolean;
	endedEarly?: boolean;
}

interface Summary {
	summary: string;
	reasoning: string;
	truncated?: boolean;
	endedEarly?: boolean;
}

interface SummaryOptions {
	signal?: AbortSignal;
	reasoning?: ReasoningLevel;
	/** When given, stream the summary and call this as tokens arrive. */
	onDelta?: (answer: string, reasoning: string) => void;
	/** Called as each part of a transcript that is too long to send whole is started. */
	onPart?: (index: number, total: number) => void;
}

/** Room for the notes on one part. Enough for detail, short enough that they all fit together. */
const PART_MAX_TOKENS = 1024;

function withTimeout<T>(promise: Promise<T>, ms: number, label = 'Request'): Promise<T> {
	if (!ms || ms <= 0) return promise;
	return Promise.race([
		promise,
		new Promise<T>((_, reject) =>
			window.setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms)
		),
	]);
}

/**
 * A signal for one request: aborts with `outer`, or once `timeoutMs` passes (0 never does).
 * `arm()` restarts the clock and `done()` must be called when the request is over.
 */
function abortScope(outer: AbortSignal | undefined, timeoutMs: number) {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (outer?.aborted) abort();
	else outer?.addEventListener('abort', abort, { once: true });
	let timedOut = false;
	let timer: number | null = null;
	const disarm = () => {
		if (timer !== null) window.clearTimeout(timer);
		timer = null;
	};
	const arm = () => {
		if (timeoutMs <= 0) return;
		disarm();
		timer = window.setTimeout(() => {
			timedOut = true;
			abort();
		}, timeoutMs);
	};
	arm();
	return {
		signal: controller.signal,
		abort,
		arm,
		timedOut: () => timedOut,
		done: () => {
			disarm();
			outer?.removeEventListener('abort', abort);
		},
	};
}

// ---------------------------------------------------------------------------
// Endpoint testing / model discovery
// ---------------------------------------------------------------------------

export interface TestResult {
	ok: boolean;
	message: string;
	models: ModelOption[];
}

/**
 * The models in a reply: `{data: [{id}]}` (OpenAI), `{models: [...]}` (WhisperX API server) or a
 * bare list, of records or plain names. A default the server names comes first.
 */
function parseModels(data: unknown): ModelOption[] {
	const rec = isRecord(data) ? data : {};
	const list = [data, rec.data, rec.models].find((l): l is unknown[] => Array.isArray(l)) ?? [];
	const ids = list.map((m) => (typeof m === 'string' ? m : isRecord(m) ? str(m.id) || str(m.name) : ''));
	if (typeof rec.default === 'string') ids.unshift(rec.default);
	return [...new Set(ids)].filter(Boolean).map((id) => ({ id, name: id }));
}

/** Where a server may list its models: the OpenAI route, then the WhisperX API server's own. */
function modelRoutes(endpoint: string): string[] {
	const root = /^(.*)\/v1\/*$/.exec(endpoint.trim())?.[1];
	const own = root ? [joinUrl(root, 'models/catalog'), joinUrl(root, 'models/list')] : [];
	return [joinUrl(endpoint, 'models'), ...own];
}

export async function testEndpoint(endpoint: string, apiKey: string): Promise<TestResult> {
	if (!endpoint || !endpoint.trim()) {
		return { ok: false, message: 'No endpoint URL set', models: [] };
	}
	// Without these a cached reply can report success or failure for an old URL or key.
	const headers: Record<string, string> = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };
	if (apiKey) headers['Authorization'] = 'Bearer ' + apiKey;
	const fail = (message: string): TestResult => ({ ok: false, message, models: [] });
	let missing: TestResult | null = null;
	try {
		for (const url of modelRoutes(endpoint)) {
			const resp = await withTimeout(
				requestUrl({ url, method: 'GET', headers, throw: false }),
				TEST_TIMEOUT,
				'Test'
			);
			// Only a missing route is worth trying elsewhere. The first one is the one to report.
			if (resp.status === 404 || resp.status === 405) {
				missing ??= fail(`HTTP ${resp.status}: ${truncate(resp.text, 120)}`);
				continue;
			}
			if (resp.status < 200 || resp.status >= 300) {
				return missing ?? fail(`HTTP ${resp.status}: ${truncate(resp.text, 120)}`);
			}
			let data: unknown;
			try {
				data = resp.json;
			} catch {
				return missing ?? fail('Endpoint replied but not with JSON — check the URL ends in /v1');
			}
			const list = parseModels(data);
			if (list.length === 0) return fail('Connected, but the server listed no models. You can type the name in.');
			return { ok: true, message: `${list.length} model${list.length === 1 ? '' : 's'} available`, models: list };
		}
	} catch (err) {
		return missing ?? fail(errorMessage(err));
	}
	return missing ?? fail('The server has no model list');
}

export class AIService {
	constructor(private settings: ScuttlebuttSettings) {}

	private ensureStt() {
		if (!this.settings.sttEndpoint?.trim()) {
			throw new Error('Transcription endpoint is not set. Open Settings → Scuttlebutt.');
		}
		if (!this.settings.sttModel) {
			throw new Error('No transcription model selected. Test the endpoint in Settings and pick a model, or type its name.');
		}
	}

	private ensureLlm() {
		if (!this.settings.llmEndpoint?.trim()) {
			throw new Error('Summary endpoint is not set. Open Settings → Scuttlebutt.');
		}
		if (!this.settings.llmModel) {
			throw new Error('No summary model selected. Test the endpoint in Settings and pick a model, or type its name.');
		}
	}

	/**
	 * POST and return the raw status + body text. Uses `fetch` so the request can be
	 * aborted mid-flight via `signal` (that's the whole point — Obsidian's requestUrl
	 * can't be cancelled). If fetch fails for a reason that ISN'T an abort or timeout —
	 * typically a server that doesn't send CORS headers — it falls back to requestUrl,
	 * which is CORS-immune but uncancellable, so existing setups keep working.
	 */
	private async request(
		url: string,
		headers: Record<string, string>,
		body: ArrayBuffer | string,
		timeoutMs: number,
		label: string,
		signal?: AbortSignal
	): Promise<{ status: number; text: string }> {
		const started = Date.now();
		const scope = abortScope(signal, timeoutMs);
		try {
			// window.fetch (not Obsidian's requestUrl) because only fetch can be aborted
			// mid-flight via `signal`; requestUrl is uncancellable. It's used only as the
			// CORS fallback below, where cancellation is unavailable anyway.
			const resp = await window.fetch(url, { method: 'POST', headers, body, signal: scope.signal });
			return { status: resp.status, text: await resp.text() };
		} catch {
			if (signal?.aborted) throw new DOMException('Request cancelled', 'AbortError');
			if (scope.timedOut()) throw new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`);
			// Not an abort and not a timeout — most often a CORS/network failure. Retry
			// through requestUrl (no CORS check, but no cancellation either).
			// Don't re-arm a fresh full timeout on the fallback leg — cap it at what's left,
			// so the worst-case wait is ~1x the setting, not 2x.
			const remaining = timeoutMs > 0 ? Math.max(1000, timeoutMs - (Date.now() - started)) : timeoutMs;
			// requestUrl ignores the signal, so stop waiting for it when the user cancels.
			const resp = await abortable(
				withTimeout(requestUrl({ url, method: 'POST', headers, body, throw: false }), remaining, label),
				signal
			);
			return { status: resp.status, text: resp.text };
		} finally {
			scope.done();
		}
	}

	async transcribe(
		data: ArrayBuffer,
		filename: string,
		mime: string,
		diarize: boolean,
		signal?: AbortSignal
	): Promise<{ text: string; hasSpeakers: boolean }> {
		this.ensureStt();
		const fields: Record<string, string> = { model: this.settings.sttModel };
		const lang = this.settings.sttLanguage?.trim();
		if (lang && lang.toLowerCase() !== 'auto') fields.language = lang;
		// Ask the endpoint to identify speakers. A diarizing server (e.g. the bundled
		// WhisperX one) returns per-segment speaker labels, which parseTranscriptResponse
		// renders as turns. Most other servers ignore `diarize`; `verbose_json` is the
		// one field a few endpoints reject, which is why the caller can retry without it.
		if (diarize) {
			fields.diarize = 'true';
			fields.response_format = 'verbose_json';
		}

		const { body, contentType } = buildMultipart(fields, { field: 'file', filename, type: mime, data });
		// A multipart POST is "simple": without a header like this a server lacking CORS would
		// do the whole job before fetch rejects, and requestUrl would then send it all again.
		// This forces a preflight, so a blocked upload fails at once and never starts.
		const headers: Record<string, string> = { 'Content-Type': contentType, 'Cache-Control': 'no-cache' };
		if (this.settings.sttApiKey) headers['Authorization'] = 'Bearer ' + this.settings.sttApiKey;

		const resp = await this.request(
			joinUrl(this.settings.sttEndpoint, 'audio/transcriptions'),
			headers,
			body,
			safeTimeoutMs(this.settings.sttTimeout),
			'Transcription',
			signal
		);
		if (resp.status < 200 || resp.status >= 300) {
			throw new HttpError(`Transcription failed (HTTP ${resp.status}): ${truncate(resp.text, 200)}`, resp.status);
		}
		return { text: parseTranscriptResponse(resp.text), hasSpeakers: responseHasSpeakers(resp.text) };
	}

	/** Reasoning params + JSON headers + budget for a chat call. Shared by all chat paths. */
	private chatEnvelope(maxTokens: number, reasoning?: ReasoningLevel) {
		this.ensureLlm();
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		if (this.settings.llmApiKey) headers['Authorization'] = 'Bearer ' + this.settings.llmApiKey;
		// Reasoning models (e.g. Qwen3) emit a <think> block that eats the token budget.
		// `reasoningParams` disables thinking when off, and otherwise reserves headroom so
		// the reasoning never starves the answer — critical for the tiny title/tag budgets.
		// A per-run level (from the sidebar) overrides the global setting when given.
		const { params, headroom } = reasoningParams(
			reasoning ?? this.settings.reasoningEffort ?? 'off',
			this.settings.reasoningBudgets
		);
		return { url: joinUrl(this.settings.llmEndpoint, 'chat/completions'), headers, params, maxTokens: maxTokens + headroom };
	}

	private chatBody(
		system: string,
		user: string,
		maxTokens: number,
		temperature: number,
		/** Reasoning params and, when streaming, `stream`. */
		extra: Record<string, unknown>
	): string {
		return JSON.stringify({
			model: this.settings.llmModel,
			messages: [
				{ role: 'system', content: system },
				{ role: 'user', content: user },
			],
			max_tokens: maxTokens,
			temperature,
			...extra,
		});
	}

	/** One-shot chat completion. Returns the raw answer content and any separate reasoning. */
	private async chatRaw(
		system: string,
		user: string,
		maxTokens: number,
		temperature: number,
		signal?: AbortSignal,
		reasoning?: ReasoningLevel,
		/** The server has already rejected the reasoning params, so don't send them again. */
		omitParams = false
	): Promise<{ content: string; reasoning: string; truncated: boolean }> {
		const env = this.chatEnvelope(maxTokens, reasoning);
		if (omitParams) env.params = {};
		const send = (params: Record<string, unknown>) =>
			this.request(
				env.url,
				env.headers,
				this.chatBody(system, user, env.maxTokens, temperature, params),
				safeTimeoutMs(this.settings.llmTimeout),
				'Summary',
				signal
			);
		let resp = await send(env.params);
		// Strict servers reject the non-standard reasoning params: try once without them.
		if (rejectsParams(resp.status) && Object.keys(env.params).length > 0 && !isTooLong(resp.text, resp.status)) {
			resp = await send({});
		}
		if (resp.status < 200 || resp.status >= 300) {
			const message = `LLM request failed (HTTP ${resp.status}): ${truncate(resp.text, 200)}`;
			throw isTooLong(resp.text, resp.status) ? new ContextLengthError(message) : new Error(message);
		}
		let data: unknown;
		try {
			data = JSON.parse(resp.text);
		} catch {
			throw new Error('LLM endpoint returned a non-JSON response.');
		}
		const choice = firstChoice(data);
		const msg = isRecord(choice?.message) ? choice.message : {};
		const content = str(msg.content) || str(choice?.text);
		const reasoningField = str(msg.reasoning_content) || str(msg.reasoning);
		return { content, reasoning: reasoningField, truncated: choice?.finish_reason === 'length' };
	}

	/** One-shot chat that returns only the answer (thinking stripped). For title/tags. */
	private async chat(
		system: string,
		user: string,
		maxTokens: number,
		temperature: number,
		signal?: AbortSignal,
		reasoning?: ReasoningLevel
	): Promise<string> {
		const raw = await this.chatRaw(system, user, maxTokens, temperature, signal, reasoning);
		return stripThink(raw.content);
	}

	/**
	 * Streaming chat completion (SSE). Calls `onDelta(answer, reasoning)` as tokens arrive,
	 * routing `<think>` / `reasoning_content` into the reasoning stream and the rest into the
	 * answer. Uses fetch, so it can't fall back to requestUrl — the caller falls back to a
	 * one-shot request on a non-abort/timeout failure (e.g. a server without CORS).
	 */
	private async chatStream(
		system: string,
		user: string,
		maxTokens: number,
		temperature: number,
		onDelta: (answer: string, reasoning: string) => void,
		signal?: AbortSignal,
		reasoning?: ReasoningLevel,
		/** Told when the server rejects the reasoning params, even if the request then fails. */
		onParamsRejected?: () => void
	): Promise<Reply> {
		const env = this.chatEnvelope(maxTokens, reasoning);
		const headers = { ...env.headers, Accept: 'text/event-stream' };
		const timeoutMs = safeTimeoutMs(this.settings.llmTimeout);
		// Idle timeout: re-armed on every chunk so a healthy (but slow) stream is never cut;
		// only a genuine stall (no token for the whole window) aborts it.
		const scope = abortScope(signal, timeoutMs);

		let contentRaw = '';
		let reasoningField = '';
		let truncated = false;
		let finished = false; // saw `[DONE]` or a finish_reason
		let choiceSeen = false; // the server is streaming a reply
		let complete = false;
		let errorEvent = false; // the last `event:` line said the next data is an error
		const combined = () => {
			const split = splitReasoning(contentRaw);
			const reasoning = [reasoningField.trim(), split.reasoning].filter(Boolean).join('\n').trim();
			return { answer: split.answer, reasoning, truncated };
		};
		// Throttled, with a trailing call so a pause still shows the latest text.
		let lastDelta = 0;
		let pendingDelta: number | null = null;
		const sendDelta = () => {
			pendingDelta = null;
			lastDelta = Date.now();
			const c = combined();
			onDelta(c.answer, c.reasoning);
		};
		const dropPendingDelta = () => {
			if (pendingDelta !== null) window.clearTimeout(pendingDelta);
			pendingDelta = null;
		};
		const queueDelta = () => {
			if (pendingDelta !== null) return;
			const wait = lastDelta + DELTA_INTERVAL - Date.now();
			if (wait <= 0) sendDelta();
			else pendingDelta = window.setTimeout(sendDelta, wait);
		};
		const readLine = (raw: string) => {
			const line = raw.trim();
			if (line.startsWith('event:')) errorEvent = line.slice(6).trim() === 'error';
			if (!line.startsWith('data:')) return;
			const data = line.slice(5).trim();
			if (data === '[DONE]') {
				finished = true;
				return;
			}
			let json: unknown;
			try {
				json = JSON.parse(data);
			} catch {
				if (errorEvent) throw new ServerError(`LLM request failed: ${truncate(data, 200)}`);
				return; // keep-alive or partial JSON
			}
			if (errorEvent || (isRecord(json) && (json.error || json.object === 'error'))) {
				const error = isRecord(json) && isRecord(json.error) ? json.error : json;
				const message = isRecord(error) ? str(error.message) : '';
				const text = `LLM request failed: ${truncate(message || data, 200)}`;
				throw isTooLong(message || data) ? new ContextLengthError(text) : new ServerError(text);
			}
			const choice = firstChoice(json);
			if (choice) choiceSeen = true;
			if (choice?.finish_reason) finished = true;
			const delta = isRecord(choice?.delta) ? choice.delta : {};
			if (typeof delta.content === 'string') contentRaw += delta.content;
			if (typeof delta.reasoning_content === 'string') reasoningField += delta.reasoning_content;
			else if (typeof delta.reasoning === 'string') reasoningField += delta.reasoning;
			if (choice?.finish_reason === 'length') truncated = true;
		};

		try {
			const send = (params: Record<string, unknown>) =>
				window.fetch(env.url, {
					method: 'POST',
					headers,
					body: this.chatBody(system, user, env.maxTokens, temperature, { stream: true, ...params }),
					signal: scope.signal,
				});
			// window.fetch (not Obsidian's requestUrl) because requestUrl can neither stream
			// an SSE response nor be aborted mid-flight; both are essential here.
			let resp = await send(env.params);
			let errText = resp.ok ? '' : await resp.text().catch(() => '');
			// Strict servers reject the non-standard reasoning params: try once without them.
			if (rejectsParams(resp.status) && Object.keys(env.params).length > 0 && !isTooLong(errText, resp.status)) {
				onParamsRejected?.();
				scope.arm();
				resp = await send({});
				errText = resp.ok ? '' : await resp.text().catch(() => '');
			}
			if (!resp.ok) {
				const message = `LLM request failed (HTTP ${resp.status}): ${truncate(errText, 200)}`;
				if (isTooLong(errText, resp.status)) throw new ContextLengthError(message);
				throw RETRY_WITHOUT_STREAMING.has(resp.status) ? new StreamRefused(message) : new ServerError(message);
			}
			if (!resp.body) throw new Error('Streaming not supported by this response.');

			const reader = resp.body.getReader();
			const decoder = new TextDecoder();
			let buffer = '';
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				scope.arm(); // healthy stream: reset the idle timer on every chunk
				buffer += decoder.decode(value, { stream: true });
				let nl: number;
				while ((nl = buffer.indexOf('\n')) !== -1) {
					readLine(buffer.slice(0, nl));
					buffer = buffer.slice(nl + 1);
				}
				queueDelta();
			}
			// The last line need not end in a newline.
			readLine(buffer + decoder.decode());
			const c = combined();
			const endedEarly = !finished;
			// A server that ignored `stream:true` sends no SSE `data:` lines, leaving us with
			// nothing: signal the caller to fall back to a one-shot request.
			if (!c.answer && !c.reasoning && !c.truncated) {
				if (endedEarly && choiceSeen) {
					throw new ServerError('The connection closed before the summary was written.');
				}
				throw new Error('No streamed content received.');
			}
			dropPendingDelta();
			onDelta(c.answer, c.reasoning);
			complete = true;
			return { ...c, endedEarly };
		} catch (err) {
			if (signal?.aborted) throw new DOMException('Request cancelled', 'AbortError');
			if (scope.timedOut()) throw new Error(`Summary timed out after ${Math.round(timeoutMs / 1000)}s`);
			throw err;
		} finally {
			dropPendingDelta();
			// Leaving early would otherwise hold the connection open.
			if (!complete) scope.abort();
			scope.done();
		}
	}

	async summarize(
		input: {
			transcript: string;
			memo: string;
			participants: string;
			contextDocs: ContextDoc[];
			/** When the meeting happened. Defaults to now. */
			date?: Date;
		},
		opts: SummaryOptions = {}
	): Promise<Summary & Fit> {
		const language = this.settings.language || 'English';
		const system = this.settings.summaryPrompt.replace(/\{\{\s*language\s*\}\}/g, language);
		const about = ['# Context', `Current date: ${todayStamp(input.date ?? new Date())}`];
		if (input.participants.trim()) about.push(`Participants: ${input.participants.trim()}`);
		let cutOff = false;

		const result = await summarizeToFit(input.transcript.trim(), {
			docs: input.contextDocs,
			write: (text, docs, fromNotes) => {
				const parts = [...about];
				if (docs.length > 0) {
					parts.push('\n# Reference Notes');
					for (const doc of docs) parts.push(`\n## ${doc.path}\n${doc.content.trim()}`);
				}
				if (input.memo.trim()) parts.push('\n# Meeting Notes (Memo)', input.memo.trim());
				parts.push(fromNotes ? '\n# Transcript (as notes on each part, in order)' : '\n# Transcript', text || '(empty)');
				return this.complete(system, parts.join('\n'), this.settings.summaryMaxTokens, opts);
			},
			takeNotes: async (part, index, total) => {
				opts.onPart?.(index, total);
				const notes = await this.complete(
					`You take notes on one part of a longer meeting, in ${language}. They will be used to write the summary of the whole meeting.\n\n` +
						'- List every topic, decision, action item (with who and when), open question and important figure as short bullet points.\n' +
						'- Use only what is in this part. Do not add a title, an introduction or a conclusion.',
					`${about.join('\n')}\n\n# Part ${index} of ${total}\n${part}`,
					PART_MAX_TOKENS,
					// Streamed when the summary is, so that a slow model is not cut off by the timeout.
					{ ...opts, onDelta: opts.onDelta && (() => {}) }
				);
				if (!notes.summary.trim()) throw new Error(`The model returned nothing for part ${index} of ${total}.`);
				if (notes.endedEarly) throw new Error(`The connection closed during part ${index} of ${total}.`);
				cutOff ||= !!notes.truncated;
				return notes.summary;
			},
		});
		return { ...result, truncated: result.truncated || cutOff };
	}

	/** One reply to `user`, streamed if `opts.onDelta` is given and the server can. */
	private async complete(system: string, user: string, maxTokens: number, opts: SummaryOptions): Promise<Summary> {
		let reply: Reply | null = null;
		let paramsRejected = false;
		if (opts.onDelta) {
			try {
				reply = await this.chatStream(
					system,
					user,
					maxTokens,
					0.3,
					opts.onDelta,
					opts.signal,
					opts.reasoning,
					() => (paramsRejected = true)
				);
			} catch (err) {
				// A cancel, timeout or error from the server is terminal; anything else (a refusal to
				// stream, or a server without CORS that can't stream over fetch) falls back to a
				// one-shot request.
				if ((err instanceof Error && err.name === 'AbortError') || opts.signal?.aborted) throw err;
				// The timeout test must not read a refusal's body, which is the server's wording.
				if (err instanceof ContextLengthError) throw err;
				if (!(err instanceof StreamRefused) && (err instanceof ServerError || /timed out/i.test(errorMessage(err)))) {
					throw err;
				}
				console.warn('Scuttlebutt: streaming failed, falling back to a one-shot request', err);
			}
		}
		if (!reply) {
			const raw = await this.chatRaw(
				system,
				user,
				maxTokens,
				0.3,
				opts.signal,
				opts.reasoning,
				paramsRejected
			);
			const split = splitReasoning(raw.content);
			const reasoning = [raw.reasoning.trim(), split.reasoning].filter(Boolean).join('\n').trim();
			reply = { answer: split.answer, reasoning, truncated: raw.truncated };
		}
		const summary = stripCodeFences(reply.answer);
		if (!summary && reply.truncated) {
			throw new Error(
				'The model spent its whole token budget on thinking and wrote no summary. ' +
					'Raise the summary length limit or lower the reasoning effort in settings.'
			);
		}
		if (!summary && reply.endedEarly) {
			const message = 'The connection closed before the summary was written.';
			if (reply.reasoning) throw new ThinkingOnlyError(reply.reasoning, message);
			throw new Error(message);
		}
		if (!summary && reply.reasoning) throw new ThinkingOnlyError(reply.reasoning);
		return { summary, reasoning: reply.reasoning, truncated: reply.truncated, endedEarly: reply.endedEarly };
	}

	async generateTitle(content: string, signal?: AbortSignal, reasoning?: ReasoningLevel): Promise<string> {
		const language = this.settings.language || 'English';
		const system =
			`Current date: ${todayStamp(new Date())}\n\n` +
			`You are a professional assistant that generates a perfect title for a meeting note, in ${language}.\n\n` +
			`# Format Requirements\n` +
			`- Only output the title as plaintext, nothing else. No characters like *"'([{}]):.\n` +
			`- Never ask questions or request more information.\n` +
			`- If the note is empty or has no meaningful content, output exactly: <EMPTY>`;
		const user = `<note>\n${content}\n</note>\n\nNow, give me a SUPER CONCISE title for the above note. Only about the topic of the meeting.`;
		const out = (await this.chat(system, user, 64, 0.3, signal, reasoning)).trim();
		// Models also write it quoted, bare or with a full stop.
		if (!out || out.replace(/[^\p{L}\p{N}]/gu, '').toUpperCase() === 'EMPTY') return '';
		return sanitizeTitle(out);
	}

	async generateTags(
		title: string,
		content: string,
		historicalTags: string[],
		signal?: AbortSignal,
		reasoning?: ReasoningLevel
	): Promise<string[]> {
		const defaults = this.settings.defaultTags.join(', ');
		const system =
			`You are an intelligent tagging assistant. Suggest 3–5 concise, specific tags for a meeting note.\n\n` +
			`## How to choose (in this order)\n` +
			`1. FIRST review the user's existing vault tags (listed in the prompt). Reuse any that genuinely fit the content, and return them EXACTLY as written — same spelling and case.\n` +
			`2. Only for aspects no existing tag covers, consider these defaults: [${defaults || 'none'}].\n` +
			`3. Only invent a brand-new tag when neither an existing tag nor a default fits.\n\n` +
			`## Rules\n` +
			`- Return 3 to 5 tags total.\n` +
			`- Prefer an existing tag over a near-duplicate (e.g. do not add "planning" if "Planning" already exists).\n` +
			`- Avoid generic tags like "note", "meeting", or "content".\n` +
			`- Make tags specific: people, projects, tools, concepts, workflows.\n\n` +
			`## Response Format\n` +
			`Return ONLY a JSON array of strings, nothing else. Example: ["Engineering", "project-alpha"]`;
		const existing =
			historicalTags.length > 0
				? `## Existing tags in the vault (reuse these when they fit)\n${historicalTags.join(', ')}\n\n`
				: '## Existing tags in the vault\n(none yet)\n\n';
		const user = `${existing}## Note\n\n**Title:** ${title || '(untitled)'}\n\n**Content:**\n${content}`;
		const out = await this.chat(system, user, 128, 0.4, signal, reasoning);
		const tags = parseTagArray(out)
			.map(normalizeTag)
			.filter((t) => t.length > 0);
		// de-dupe preserving order, cap at 5
		const seen = new Set<string>();
		const unique: string[] = [];
		for (const t of tags) {
			const key = t.toLowerCase();
			if (!seen.has(key)) {
				seen.add(key);
				unique.push(t);
			}
			if (unique.length >= 5) break;
		}
		return unique;
	}
}
