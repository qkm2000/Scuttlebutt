/*
 * Pure helpers for Scuttlebutt.
 *
 * Everything here is free of the `obsidian` runtime and of DOM/`window` access,
 * so it can be unit-tested with Node's built-in test runner. Keep it that way:
 * anything that touches the Obsidian API or the DOM belongs in main.ts.
 */

/** Join a base URL and a path with exactly one slash between them. */
export function joinUrl(base: string, path: string): string {
	return base.replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '');
}

/** Shorten a string to `max` chars, appending an ellipsis when truncated. */
export function truncate(s: string, max = 300): string {
	if (!s) return '';
	return s.length > max ? s.slice(0, max) + '…' : s;
}

/** Format a millisecond duration as m:ss, or h:mm:ss once past an hour. */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n: number) => n.toString().padStart(2, '0');
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/**
 * Total recorded milliseconds: time banked from completed segments (`activeMs`)
 * plus the current live segment (`now - segmentStartedAt`). While paused,
 * `segmentStartedAt` is null and the value freezes at `activeMs`. Never negative.
 */
export function recordedMs(activeMs: number, segmentStartedAt: number | null, now: number): number {
	const live = segmentStartedAt !== null ? Math.max(0, now - segmentStartedAt) : 0;
	return activeMs + live;
}

/** Local-date stamp as YYYY-MM-DD. */
export function todayStamp(d: Date): string {
	const pad = (n: number) => n.toString().padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Strip characters that are illegal in file names or that anarlog forbids in titles. */
export function sanitizeTitle(raw: string): string {
	return raw
		.replace(/[*"'`()[\]{}:;\\/<>|?]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Make a string safe as a file name (no path separators or reserved chars). */
export function sanitizeFileName(raw: string): string {
	return (
		raw
			.replace(/[\\/:*?"<>|#^[\]]/g, '')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 120) || 'Meeting'
	);
}

/** Normalize a free-form tag into a valid, readable Obsidian tag (no spaces). */
export function normalizeTag(raw: string): string {
	return raw
		.replace(/^#+/, '')
		.trim()
		.replace(/\s+/g, '-')
		.replace(/[^A-Za-z0-9_\-/]/g, '')
		.replace(/-+/g, '-')
		.replace(/^-+|-+$/g, '');
}

/**
 * Split a reasoning-model response into the answer and the "thinking" (Qwen3
 * `<think>…</think>`, etc.). Handles complete blocks, a dangling open block left by a
 * truncated or still-streaming generation, and an orphan closing tag emitted when a
 * reasoning parser has already consumed the opening `<think>`. Both parts are trimmed.
 */
export function splitReasoning(text: string): { answer: string; reasoning: string } {
	const reasoning: string[] = [];
	let answer = '';
	const blockRe = /<think>([\s\S]*?)<\/think>/gi;
	let lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = blockRe.exec(text)) !== null) {
		answer += text.slice(lastIndex, m.index);
		reasoning.push(m[1]);
		lastIndex = blockRe.lastIndex;
	}
	const tail = text.slice(lastIndex);
	const openIdx = tail.search(/<think>/i);
	const closeIdx = tail.search(/<\/think>/i);
	if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
		// Orphan close: the opening tag was consumed upstream — reasoning up to the close.
		reasoning.push(tail.slice(0, closeIdx));
		answer += tail.slice(closeIdx + '</think>'.length);
	} else if (openIdx !== -1) {
		// Dangling open (truncated or still streaming): everything after it is reasoning.
		answer += tail.slice(0, openIdx);
		reasoning.push(tail.slice(openIdx + '<think>'.length));
	} else {
		answer += tail;
	}
	return { answer: answer.trim(), reasoning: reasoning.join('\n').trim() };
}

/** Remove reasoning-model "thinking" blocks from a response, keeping only the answer. */
export function stripThink(text: string): string {
	return splitReasoning(text).answer;
}

/** How hard a reasoning model should think before answering (OpenAI-style effort ladder). */
export type ReasoningLevel = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
/** Per-level token headroom reserved for a thinking model (`off` is always 0). */
export type ReasoningBudgets = Record<Exclude<ReasoningLevel, 'off'>, number>;

/** Default answer-token budget for a summary (before any reasoning headroom). */
export const DEFAULT_SUMMARY_MAX_TOKENS = 8192;

/** Default per-level reasoning headroom. Users can override these in settings. */
export const DEFAULT_REASONING_BUDGETS: ReasoningBudgets = {
	low: 2048,
	medium: 4096,
	high: 8192,
	xhigh: 16384,
	max: 32768,
};

/**
 * Map a reasoning level to the extra chat-request params and the token headroom to
 * add on top of a call's answer budget. `off` disables thinking (Qwen3's
 * `enable_thinking:false`); the effort levels enable thinking, pass `reasoning_effort`
 * for servers that honor it, and reserve room so the reasoning never eats the answer.
 * Unknown params are ignored by servers that don't use them, so this is safe to send
 * to any OpenAI-compatible endpoint. `budgets` supplies the per-level headroom.
 */
export function reasoningParams(
	level: ReasoningLevel,
	budgets: ReasoningBudgets = DEFAULT_REASONING_BUDGETS
): { params: Record<string, unknown>; headroom: number } {
	if (level === 'off') {
		return { params: { chat_template_kwargs: { enable_thinking: false } }, headroom: 0 };
	}
	return {
		params: { chat_template_kwargs: { enable_thinking: true }, reasoning_effort: level },
		headroom: budgets[level] ?? DEFAULT_REASONING_BUDGETS[level],
	};
}

/** Substitute `{{token}}` placeholders from `vars` (unknown tokens become empty). */
export function applyTemplate(template: string, vars: Record<string, string>): string {
	return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_, key: string) => vars[key] ?? '');
}

/**
 * True when `latest` is a strictly higher dotted version than `current`
 * (e.g. "1.3.0" > "1.2.5"). A leading "v" is tolerated; non-numeric versions
 * return false so a malformed tag never nags the user.
 */
export function isNewerVersion(latest: string, current: string): boolean {
	const parse = (v: string) => v.replace(/^v/i, '').trim().split('.').map((n) => parseInt(n, 10));
	const a = parse(latest);
	const b = parse(current);
	if (a.some(Number.isNaN) || b.some(Number.isNaN)) return false;
	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		if (x !== y) return x > y;
	}
	return false;
}

/** Remove a leading ```markdown / ``` fence the model sometimes wraps output in. */
export function stripCodeFences(text: string): string {
	const trimmed = text.trim();
	const fence = trimmed.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
	return fence ? fence[1].trim() : trimmed;
}

/** A JSON object of unknown shape. */
type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
	return typeof value === 'object' && value !== null;
}

/** Coerce an unknown JSON value to text, treating non-primitives as empty. */
export function str(value: unknown): string {
	if (typeof value === 'string') return value;
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return '';
}

/** Extract a human-readable message from an unknown thrown value. */
export function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (typeof err === 'string') return err;
	if (isRecord(err) && typeof err.message === 'string') return err.message;
	return 'Unknown error';
}

/** Best-effort extraction of a JSON string array from a model response. */
export function parseTagArray(text: string): string[] {
	const attempt = (s: string): string[] | null => {
		try {
			const parsed: unknown = JSON.parse(s);
			if (Array.isArray(parsed)) return (parsed as unknown[]).map((x) => String(x));
		} catch {
			/* fall through */
		}
		return null;
	};
	let result = attempt(text.trim());
	if (!result) {
		const match = text.match(/\[[\s\S]*?\]/);
		if (match) result = attempt(match[0]);
	}
	if (!result) return [];
	return result;
}

/**
 * Format diarized segments as one line per speaker turn, e.g. `Speaker 1: hello`.
 * Raw diarizer labels (`SPEAKER_00`, `SPEAKER_01`, …) are renamed to `Speaker 1`,
 * `Speaker 2`, … in order of first appearance, and consecutive segments from the
 * same speaker are merged into a single turn.
 */
export function formatDiarizedSegments(segments: unknown[]): string {
	const labels = new Map<string, string>();
	const label = (raw: string): string => {
		if (!labels.has(raw)) labels.set(raw, `Speaker ${labels.size + 1}`);
		return labels.get(raw) as string;
	};
	const turns: { who: string; text: string }[] = [];
	for (const seg of segments) {
		const rec = isRecord(seg) ? seg : {};
		const text = str(rec.text).trim();
		if (!text) continue;
		const who = rec.speaker ? label(str(rec.speaker)) : 'Unknown speaker';
		const last = turns[turns.length - 1];
		if (last && last.who === who) last.text += ' ' + text;
		else turns.push({ who, text });
	}
	return turns.map((t) => `${t.who}: ${t.text}`).join('\n').trim();
}

/** A per-segment speaker label, present only when the response was diarized. */
function segmentHasSpeaker(seg: unknown): boolean {
	return isRecord(seg) && !!seg.speaker;
}

/**
 * The segment list of a transcription response. Tolerates WhisperX-align
 * servers (e.g. the WhisperX API server) that nest the list one level down:
 * `{segments: {segments: [...], word_segments: [...]}}` instead of a bare array.
 */
function segmentList(data: JsonRecord): unknown[] | null {
	if (Array.isArray(data.segments)) return data.segments as unknown[];
	const inner = data.segments;
	if (isRecord(inner) && Array.isArray(inner.segments)) return inner.segments as unknown[];
	return null;
}

/** True if a transcription response body carries any per-segment speaker labels. */
export function responseHasSpeakers(rawText: string): boolean {
	try {
		const data: unknown = JSON.parse(rawText);
		const segments = isRecord(data) ? segmentList(data) : null;
		return !!segments && segments.some(segmentHasSpeaker);
	} catch {
		return false;
	}
}

/** Parse a transcription API response body into plain text, tolerating many shapes. */
export function parseTranscriptResponse(rawText: string): string {
	let data: unknown;
	try {
		data = JSON.parse(rawText);
	} catch {
		return rawText.trim();
	}
	if (typeof data === 'string') return data.trim();
	if (!isRecord(data)) return rawText.trim();
	const segments = segmentList(data);
	// Speaker-labeled segments (diarization) take priority — otherwise we'd flatten
	// the transcript and lose the "who said what" the diarizer worked to produce.
	if (segments && segments.some(segmentHasSpeaker)) {
		return formatDiarizedSegments(segments);
	}
	if (data.text) return str(data.text).trim();
	if (segments) {
		return segments.map((s) => (isRecord(s) ? str(s.text) : '')).join(' ').trim();
	}
	if (data.transcript) return str(data.transcript).trim();
	const deep = deepTranscript(data);
	if (deep !== null) return deep.trim();
	return rawText.trim();
}

/** Pull `results.channels[0].alternatives[0].transcript` (Deepgram-style) if present. */
function deepTranscript(data: JsonRecord): string | null {
	const results = data.results;
	if (!isRecord(results) || !Array.isArray(results.channels)) return null;
	const channel = (results.channels as unknown[])[0];
	if (!isRecord(channel) || !Array.isArray(channel.alternatives)) return null;
	const alt = (channel.alternatives as unknown[])[0];
	if (!isRecord(alt) || alt.transcript == null) return null;
	return str(alt.transcript);
}

/** Quote a value for YAML frontmatter when it contains characters that need it. */
export function yamlString(value: string): string {
	// Newlines/control chars must be escaped too, or a free-text participant
	// (e.g. "Ann\ntags: [x]") breaks out of the scalar and corrupts the YAML.
	const hasControl = [...value].some((c) => {
		const n = c.charCodeAt(0);
		return n < 32 || n === 127;
	});
	if (/[:#[\]{}",&*!|>%@`\\\n\r\t]/.test(value) || hasControl || /^\s|\s$/.test(value)) {
		let escaped = '';
		for (const c of value) {
			if (c === '\\') escaped += '\\\\';
			else if (c === '"') escaped += '\\"';
			else if (c === '\n') escaped += '\\n';
			else if (c === '\r') escaped += '\\r';
			else if (c === '\t') escaped += '\\t';
			else if (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) {
				escaped += '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
			} else escaped += c;
		}
		return '"' + escaped + '"';
	}
	return value;
}

/** File extension for a recording mime type (parameters like codecs are ignored). */
export function extensionForMime(mime: string): string {
	const clean = mime.split(';')[0].trim().toLowerCase();
	const map: Record<string, string> = {
		'audio/webm': 'webm',
		'audio/ogg': 'ogg',
		'audio/mp4': 'm4a',
		'audio/mpeg': 'mp3',
		'audio/wav': 'wav',
		'audio/x-wav': 'wav',
		'audio/flac': 'flac',
		'audio/aac': 'aac',
	};
	if (map[clean]) return map[clean];
	const subtype = clean.split('/')[1]?.replace(/[^a-z0-9]/g, '');
	return subtype || 'webm';
}

/** True when an LLM error message looks like a context-length rejection. */
export function isContextLengthError(message: string): boolean {
	return /context_length|context length|max_model_len|maximum context|too many tokens|exceeds?.*(token|context)|reduce the length/i.test(
		message
	);
}

/**
 * Split text into chunks of at most `maxChars`, breaking on line boundaries
 * where possible (hard-splitting only over-long lines). Used to map-reduce
 * summarization of transcripts too long for the model's context window.
 */
export function chunkText(text: string, maxChars: number): string[] {
	const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 8000;
	const chunks: string[] = [];
	let current = '';
	const flush = () => {
		if (current.trim()) chunks.push(current.trim());
		current = '';
	};
	for (const line of text.split('\n')) {
		if (line.length > cap) {
			flush();
			for (let i = 0; i < line.length; i += cap) chunks.push(line.slice(i, i + cap));
			continue;
		}
		const candidate = current ? current + '\n' + line : line;
		if (candidate.length > cap) {
			flush();
			current = line;
		} else {
			current = candidate;
		}
	}
	flush();
	return chunks;
}

/** Build an Obsidian callout block, prefixing every line of `content` with `> `. */
export function calloutBlock(type: string, title: string, content: string, collapsed: boolean): string {
	const head = `> [!${type}]${collapsed ? '-' : ''} ${title}`;
	const body = content
		.split('\n')
		.map((line) => (line.length ? `> ${line}` : '>'))
		.join('\n');
	return `${head}\n${body}`;
}

/**
 * Give the summary exactly one top-level heading: `headingText` (the meeting
 * title). If the model emitted its own H1, it's replaced; otherwise one is
 * prepended above the overview. Any *other* H1s in the body are demoted to H2,
 * so there's a single title heading and every section stays `##` or smaller.
 */
export function structureSummary(summary: string, headingText: string): string {
	const lines = summary.replace(/^\s+/, '').split('\n');
	let i = 0;
	while (i < lines.length && lines[i].trim() === '') i++;
	if (i < lines.length && /^#\s+/.test(lines[i])) {
		lines[i] = `# ${headingText}`;
	} else {
		lines.splice(i, 0, `# ${headingText}`, '');
	}
	for (let j = i + 1; j < lines.length; j++) {
		if (/^#\s+/.test(lines[j])) lines[j] = '#' + lines[j];
	}
	return lines.join('\n').trim();
}

/** Build a multipart/form-data body for requestUrl (which has no FormData support). */
export function buildMultipart(
	fields: Record<string, string>,
	file: { field: string; filename: string; type: string; data: ArrayBuffer }
): { body: ArrayBuffer; contentType: string } {
	// Crypto-random boundary when available (Node/Electron both have it); the
	// filename is sanitized so quotes/CRLF in an imported name can't inject headers.
	const rand = (n: number) => {
		const bytes = new Uint8Array(n);
		if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
			crypto.getRandomValues(bytes);
			return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
		}
		return Date.now().toString(16) + Math.floor(Math.random() * 1e9).toString(16);
	};
	const boundary = '----Scuttlebutt' + rand(12);
	const enc = new TextEncoder();
	const chunks: Uint8Array[] = [];
	const push = (s: string) => chunks.push(enc.encode(s));
	const safeHeader = (v: string) => v.replace(/["\\\r\n]/g, '_');

	for (const [key, value] of Object.entries(fields)) {
		push(`--${boundary}\r\nContent-Disposition: form-data; name="${safeHeader(key)}"\r\n\r\n${value}\r\n`);
	}
	push(
		`--${boundary}\r\nContent-Disposition: form-data; name="${safeHeader(file.field)}"; filename="${safeHeader(file.filename)}"\r\n` +
			`Content-Type: ${file.type}\r\n\r\n`
	);
	chunks.push(new Uint8Array(file.data));
	push(`\r\n--${boundary}--\r\n`);

	let total = 0;
	for (const c of chunks) total += c.length;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.length;
	}
	return { body: out.buffer, contentType: `multipart/form-data; boundary=${boundary}` };
}
