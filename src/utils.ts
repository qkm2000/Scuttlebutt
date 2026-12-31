/*
 * Pure helpers for Scuttlebutt.
 *
 * Everything here is free of the `obsidian` runtime and of DOM/`window` access,
 * so it can be unit-tested with Node's built-in test runner. Keep it that way:
 * anything that touches the Obsidian API or the DOM belongs elsewhere.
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
	const clean = raw
		.replace(/[\\/:*?"<>|#^[\]]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	// Many file systems allow 255 bytes, not characters. The rest is room for a suffix and extension.
	const encoder = new TextEncoder();
	let name = '';
	let bytes = 0;
	for (const char of clean) {
		bytes += encoder.encode(char).length;
		if (name.length + char.length > 120 || bytes > 200) break;
		name += char;
	}
	return name.trim() || 'Meeting';
}

/**
 * Normalize a free-form tag into a valid, readable Obsidian tag (no spaces). Letters of any
 * script and emoji are kept. Returns '' for a purely numeric tag: Obsidian does not accept
 * one, and inventing a prefix would tag the note with something the user never wrote.
 */
export function normalizeTag(raw: string): string {
	const tag = raw
		.replace(/^#+/, '')
		.trim()
		.replace(/\s+/g, '-')
		// \u200d joins multi-part emoji (and letters in some scripts).
		.replace(/[^\p{L}\p{M}\p{N}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d_\-/]/gu, '')
		.replace(/-+/g, '-')
		.replace(/^-+|-+$/g, '');
	return /^\p{N}+$/u.test(tag) ? '' : tag;
}

/** `current` followed by up to `max` generated tags it doesn't already have, ignoring case. */
export function mergeTags(current: string[], generated: string[], max = 5): string[] {
	const seen = new Set(current.map((t) => t.toLowerCase()));
	const added: string[] = [];
	for (const t of generated) {
		const key = t.toLowerCase();
		if (added.length >= max || seen.has(key)) continue;
		seen.add(key);
		added.push(t);
	}
	return [...current, ...added];
}

/**
 * Point the summary's generated title heading at `title`. Returns null (leave it alone) when
 * the first line is no longer the heading we wrote, i.e. the user changed or removed it.
 */
export function retitleSummary(summary: string, generated: string, title: string): string | null {
	const lines = summary.split('\n');
	const i = lines.findIndex((l) => l.trim() !== '');
	if (i < 0 || lines[i].trim() !== `# ${generated}`) return null;
	lines[i] = `# ${title}`;
	return lines.join('\n');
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

/** The segments of a reply. The WhisperX API server nests them: `{segments: {segments: [...]}}`. */
function segmentList(data: JsonRecord): unknown[] | null {
	if (Array.isArray(data.segments)) return data.segments as unknown[];
	const nested = isRecord(data.segments) ? data.segments.segments : null;
	return Array.isArray(nested) ? (nested as unknown[]) : null;
}

/** True if a transcription response body carries any per-segment speaker labels. */
export function responseHasSpeakers(rawText: string): boolean {
	try {
		const data: unknown = JSON.parse(rawText);
		return isRecord(data) && !!segmentList(data)?.some(segmentHasSpeaker);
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
		// A login or error page served with HTTP 200 must not become the transcript.
		if (/^\s*<(!doctype|html|head|body)\b/i.test(rawText)) {
			throw new Error('The transcription endpoint returned a web page, not a transcript. Check the endpoint URL.');
		}
		return rawText.trim();
	}
	if (typeof data === 'string') return data.trim();
	if (!isRecord(data)) return rawText.trim();
	const segments = segmentList(data);
	// Speaker-labeled segments (diarization) take priority — otherwise we'd flatten
	// the transcript and lose the "who said what" the diarizer worked to produce.
	const turns = segments && segments.some(segmentHasSpeaker) ? formatDiarizedSegments(segments) : '';
	if (turns) return turns;
	// Some servers send an empty `text` with the words elsewhere, so a blank field isn't final.
	const fields = [
		typeof data.text === 'string' ? data.text : null,
		segments ? segments.map((s) => (isRecord(s) ? str(s.text) : '')).join(' ') : null,
		typeof data.transcript === 'string' ? data.transcript : null,
		deepTranscript(data),
	].filter((f): f is string => f !== null);
	const found = fields.find((f) => f.trim());
	if (found !== undefined) return found.trim();
	// Blank everywhere is a real answer (silence), not a reason to return the raw JSON.
	if (fields.length > 0) return '';
	throw new Error(`The transcription endpoint returned no text: ${truncate(rawText.trim(), 200)}`);
}

/**
 * Split text into pieces of about `size` characters, at the end of a line if there is one in the
 * second half of the piece, else of a sentence, else of a word. A piece that starts in the middle
 * of a speaker's turn repeats who is speaking.
 */
export function splitText(text: string, size: number): string[] {
	const pieces: string[] = [];
	let rest = text.trim();
	while (rest.length > size) {
		const head = rest.slice(0, size);
		const ends = [
			head.lastIndexOf('\n'),
			(/^[\s\S]*(?:[.!?](?=\s)|[。！？])/.exec(head)?.[0].length ?? 0),
			head.lastIndexOf(' '),
		];
		let at = ends.find((end) => end > size / 2) ?? size;
		// Never cut an emoji or a rare character in two.
		if (/[\uD800-\uDBFF]/.test(rest[at - 1])) at--;
		const piece = rest.slice(0, at);
		const midLine = rest[at] !== '\n';
		const speaker = midLine ? /^([^\n:]{1,40}: )/.exec(piece.slice(piece.lastIndexOf('\n') + 1))?.[1] : undefined;
		pieces.push(piece.trim());
		rest = rest.slice(at).trim();
		if (speaker && rest && speaker.length < size / 4) rest = speaker + rest;
	}
	if (rest) pieces.push(rest);
	return pieces;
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

const YAML_ESCAPES: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/**
 * A double-quoted YAML scalar. Always quoted: bare values such as `true`, `null`, `123` or
 * `- x` would change type or break the frontmatter.
 */
export function yamlString(value: string): string {
	// Control characters and the Unicode line breaks can't appear raw inside the quotes.
	// eslint-disable-next-line no-control-regex -- matching them is the point
	const escaped = value.replace(/[\\"\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => {
		return YAML_ESCAPES[c] ?? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0');
	});
	return `"${escaped}"`;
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

/** Indexes of the `# ` headings in `lines`. A `# ` inside a code block is a comment, not a heading. */
function topHeadings(lines: string[]): number[] {
	const found: number[] = [];
	let fence = ''; // the marker that opened the current code block
	lines.forEach((line, i) => {
		const [, marker, rest] = /^\s*(`{3,}|~{3,})(.*)/.exec(line) ?? [];
		if (fence) {
			// Closed by the same character, at least as many of them, and nothing after.
			if (marker?.startsWith(fence) && !rest.trim()) fence = '';
		} else if (marker && !(marker[0] === '`' && rest.includes('`'))) {
			fence = marker;
		} else if (/^#\s+/.test(line)) {
			found.push(i);
		}
	});
	return found;
}

/**
 * Give the summary exactly one top-level heading: `headingText` (the meeting
 * title). A lone H1 at the top is the model's own title and is replaced. Otherwise
 * the title is prepended and every other H1 is demoted to H2, so no section
 * heading is lost and every section stays `##` or smaller.
 */
export function structureSummary(summary: string, headingText: string): string {
	const lines = summary.replace(/^\s+/, '').split('\n');
	const headings = topHeadings(lines);
	const title = `# ${headingText}`;
	// The title itself at the top is kept even among others, so it isn't written twice.
	const hasTitle = headings[0] === 0 && (headings.length === 1 || lines[0].trim() === title);
	if (hasTitle) headings.shift();
	for (const i of headings) lines[i] = '#' + lines[i];
	if (hasTitle) lines[0] = title;
	else lines.unshift(title, '');
	return lines.join('\n').trim();
}

// Languages that are only ever displayed. Any other name may belong to a plugin that runs the
// block (dataviewjs, say), and Mermaid diagrams can load remote images.
const PLAIN_CODE_LANGUAGES = new Set(
	(
		'text txt plaintext md markdown json yaml yml toml ini csv xml html css diff sql bash sh shell zsh ' +
		'powershell js javascript ts typescript python py java kotlin swift go rust ruby php c cpp csharp'
	).split(' ')
);

/**
 * Make text from a model or transcription server inert before it is previewed or saved. The
 * people and documents behind a meeting can steer that text, and Obsidian would load its images
 * (leaking whatever is in the URL), render its HTML and let other plugins run its code.
 *
 * A space is enough to stop each of these. It is added inside code too: telling code from text
 * exactly as Obsidian does is hard, and getting it wrong would let something through.
 */
export function sanitizeGenerated(text: string): string {
	return (
		text
			// Images and embeds: ![alt](url), ![alt][ref], ![[file]]
			.replace(/!(?=\[)/g, '! ')
			// HTML and <% template %> tags, but not <https://...> links
			.replace(/<(?=[a-z/!?%])(?!(?:https?:\/\/|mailto:)[^\s<>]*>)/gi, '< ')
			.replace(/(`{3,}|~{3,})([^\S\n]*)([^\s`~]+)/g, (all: string, fence: string, gap: string, lang: string) =>
				PLAIN_CODE_LANGUAGES.has(lang.toLowerCase()) ? all : `${fence}${gap}text`
			)
			// Dataview's inline queries: `= ...` and `$= ...`
			.replace(/(`\s*)(?=\$?=)/g, '$1\\')
	);
}

/** The embed that plays `path` in a note, or null: Obsidian can't embed a path with `#` in any form. */
export function audioEmbed(path: string): string | null {
	if (path.includes('#')) return null;
	if (!path.includes('|')) return `![[${path}]]`;
	// A wikilink would read what follows `|` as a display size.
	return `![](${encodeURI(path).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'))})`;
}

/** Build a multipart/form-data body for requestUrl (which has no FormData support). */
export function buildMultipart(
	fields: Record<string, string>,
	file: { field: string; filename: string; type: string; data: ArrayBuffer }
): { body: ArrayBuffer; contentType: string } {
	const boundary = '----Scuttlebutt' + Date.now().toString(16) + Math.floor(Math.random() * 1e9).toString(16);
	const enc = new TextEncoder();
	const chunks: Uint8Array[] = [];
	const push = (s: string) => chunks.push(enc.encode(s));

	for (const [key, value] of Object.entries(fields)) {
		push(`--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
	}
	// Escaped as browsers do, or a quote in the name would end it early.
	const filename = file.filename.replace(/["\r\n]/g, (c) => (c === '"' ? '%22' : c === '\r' ? '%0D' : '%0A'));
	push(
		`--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${filename}"\r\n` +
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
