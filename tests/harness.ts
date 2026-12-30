// Fake browser and vault around the real plugin, for the tests.
import ScuttlebuttPlugin from '../src/main';
import type { RecordingMeta, RecoveryStore, StoredRecording } from '../src/recovery';
import { ScuttlebuttView } from '../src/view';
import { modals, notices, TFile, FakeEl } from './stubs/obsidian';

// ---- browser ---------------------------------------------------------------

export class FakeTrack {
	private ended: (() => void)[] = [];
	readyState = 'live';
	addEventListener(_type: 'ended', fn: () => void): void {
		this.ended.push(fn);
	}
	stop(): void {} // like the real thing, stopping a track ourselves fires no `ended`
	disconnect(): void {
		for (const fn of this.ended) fn();
	}
}

export class FakeStream {
	constructor(public tracks: FakeTrack[] = [new FakeTrack()]) {}
	getTracks(): FakeTrack[] {
		return this.tracks;
	}
	getAudioTracks(): FakeTrack[] {
		return this.tracks;
	}
	getVideoTracks(): FakeTrack[] {
		return [];
	}
}

export class FakeRecorder {
	static all: FakeRecorder[] = [];
	static isTypeSupported(): boolean {
		return true;
	}
	state = 'inactive';
	ondataavailable: ((e: { data: Blob }) => void) | null = null;
	onstop: (() => void) | null = null;
	onerror: ((e: unknown) => void) | null = null;
	constructor() {
		FakeRecorder.all.push(this);
	}
	start(): void {
		this.state = 'recording';
	}
	pause(): void {
		this.state = 'paused';
	}
	resume(): void {
		this.state = 'recording';
	}
	emit(text: string): void {
		this.ondataavailable?.({ data: new Blob([text]) });
	}
	/** As in browsers: inactive at once, with the last chunk and `stop` delivered later. */
	stop(): void {
		if (this.state === 'inactive') throw new Error('InvalidStateError');
		this.state = 'inactive';
		setTimeout(() => {
			this.emit('[end]');
			this.onstop?.();
		}, 0);
	}
}

export const media = {
	mic: new FakeStream(),
	loopback: new FakeStream(),
	/** What the last loopback request asked for. */
	loopbackAudio: null as Record<string, unknown> | null,
	deny: false,
	/** How loud system audio is. */
	level: 0.5,
	/** Errors for the next getUserMedia calls, in order. */
	failures: [] as Error[],
	/** While set, getUserMedia waits on it, like an unanswered permission prompt. */
	prompt: null as Promise<void> | null,
};

const g = globalThis as unknown as Record<string, unknown>;
g.window = {
	// Long UI timers must not keep the test process alive.
	setTimeout: (fn: () => void, ms: number) => {
		const t = setTimeout(fn, ms);
		if (ms > 1000) t.unref();
		return t;
	},
	clearTimeout,
	setInterval: (fn: () => void, ms: number) => setInterval(fn, ms).unref(),
	clearInterval,
};
g.MediaRecorder = FakeRecorder;
g.MediaStream = FakeStream;
g.AudioContext = class {
	createMediaStreamDestination() {
		return { stream: new FakeStream() };
	}
	createMediaStreamSource() {
		return { connect() {} };
	}
	createAnalyser() {
		return { fftSize: 0, getFloatTimeDomainData: (out: Float32Array) => void out.fill(media.level) };
	}
	async close() {}
};
g.createSpan = () => new FakeEl();
Object.defineProperty(globalThis, 'navigator', {
	configurable: true,
	value: {
		mediaDevices: {
			getUserMedia: async (c: { audio: { deviceId?: { exact: string } } }) => {
				if (media.prompt) await media.prompt;
				const failure = media.failures.shift();
				if (failure) throw failure;
				if (media.deny) throw new Error('Permission denied');
				if (c.audio.deviceId?.exact !== 'loopback') return media.mic;
				media.loopbackAudio = c.audio;
				return media.loopback;
			},
		},
	},
});

// ---- storage, vault, AI ----------------------------------------------------

export class MemoryStore implements RecoveryStore {
	recordings = new Map<string, RecordingMeta>();
	chunks = new Map<string, Blob[]>();
	failing = false;
	closed = false;
	private check(): void {
		if (this.failing) throw new Error('QuotaExceededError');
	}
	async begin(meta: RecordingMeta): Promise<void> {
		this.check();
		this.recordings.set(meta.id, meta);
	}
	async append(id: string, seq: number, data: Blob): Promise<void> {
		this.check();
		const list = this.chunks.get(id) ?? [];
		list[seq] = data;
		this.chunks.set(id, list);
	}
	async list(): Promise<StoredRecording[]> {
		return [...this.recordings.values()].map((m) => ({ ...m, chunks: this.chunks.get(m.id)?.length ?? 0 }));
	}
	async load(id: string): Promise<Blob[]> {
		return this.chunks.get(id) ?? [];
	}
	async remove(id: string): Promise<void> {
		this.check();
		this.recordings.delete(id);
		this.chunks.delete(id);
	}
	close(): void {
		this.closed = true;
	}
}

export class FakeVault {
	files = new Map<string, TFile>();
	contents = new Map<string, string>();
	failWrites = false;
	unreadable = false;
	/** Imitates the default macOS and Windows disks, which ignore case. */
	ignoreCase = false;
	adapter = {
		exists: async (path: string): Promise<boolean> => this.onDisk(path) !== undefined,
	};
	private onDisk(path: string): string | undefined {
		const fold = (p: string) => (this.ignoreCase ? p.toLowerCase() : p);
		return [...this.files.keys()].find((p) => fold(p) === fold(path));
	}
	getMarkdownFiles(): TFile[] {
		return [...this.files.values()].filter((f) => f.path.endsWith('.md'));
	}
	getAllLoadedFiles(): TFile[] {
		return [...this.files.values()];
	}
	async modify(file: TFile, content: string): Promise<void> {
		if (this.failWrites) throw new Error('disk full');
		this.contents.set(file.path, content);
	}
	async cachedRead(file: TFile): Promise<string> {
		return this.contents.get(file.path) ?? '';
	}
	private renamed: ((file: TFile, oldPath: string) => void)[] = [];
	on(_event: 'rename', fn: (file: TFile, oldPath: string) => void): object {
		this.renamed.push(fn);
		return {};
	}
	/** As the app does it: the TFile moves, then listeners hear of it. */
	rename(oldPath: string, newPath: string): void {
		const file = this.files.get(oldPath) ?? Object.assign(new TFile(), { path: oldPath });
		this.files.delete(oldPath);
		this.files.set(Object.assign(file, { path: newPath }).path, file);
		const content = this.contents.get(oldPath);
		if (content !== undefined) this.contents.set(newPath, content);
		for (const fn of this.renamed) fn(file, oldPath);
	}
	async read(file: TFile): Promise<string> {
		return this.contents.get(file.path) ?? '';
	}
	async process(file: TFile, fn: (data: string) => string): Promise<string> {
		const next = fn(await this.read(file));
		await this.modify(file, next);
		return next;
	}
	/** Runs while a note is being written, to imitate edits made during a save. */
	duringWrite: (() => void) | null = null;
	getAbstractFileByPath(path: string): TFile | null {
		return this.files.get(path) ?? null;
	}
	private add(path: string): TFile {
		// As the real vault does: no overwriting, and the parent must be spelled correctly.
		if (this.onDisk(path) !== undefined) throw new Error('File already exists.');
		const parent = path.split('/').slice(0, -1).join('/');
		if (parent && !this.files.has(parent)) throw new Error('Folder does not exist.');
		const file = Object.assign(new TFile(), { path });
		this.files.set(path, file);
		return file;
	}
	async createFolder(path: string): Promise<void> {
		this.add(path);
	}
	async createBinary(path: string): Promise<TFile> {
		if (this.failWrites) throw new Error('disk full');
		return this.add(path);
	}
	async create(path: string, content: string): Promise<TFile> {
		if (this.failWrites) throw new Error('disk full');
		this.duringWrite?.();
		this.contents.set(path, content);
		return this.add(path);
	}
	async readBinary(): Promise<ArrayBuffer> {
		if (this.unreadable) throw new Error('unreadable');
		return new TextEncoder().encode('imported audio').buffer;
	}
}

export class Deferred<T> {
	resolve!: (value: T) => void;
	reject!: (err: unknown) => void;
	promise = new Promise<T>((res, rej) => {
		this.resolve = res;
		this.reject = rej;
	});
}

type Summary = { summary: string; reasoning: string; truncated?: boolean; endedEarly?: boolean };
interface Call<T> extends Deferred<T> {
	signal: AbortSignal;
	onDelta?: (answer: string, reasoning: string) => void;
	/** The run options the request was made with. */
	diarize?: boolean;
	reasoning?: string;
	input?: { date?: Date };
}

/** Every request stays pending until the test settles it; aborting rejects it. */
export class FakeAI {
	transcriptions: Call<{ text: string; hasSpeakers: boolean }>[] = [];
	summaries: Call<Summary>[] = [];
	titles: Call<string>[] = [];
	private call<T>(into: Call<T>[], signal: AbortSignal): Promise<T> {
		const call = Object.assign(new Deferred<T>(), { signal }) as Call<T>;
		signal.addEventListener('abort', () => call.reject(new Error('aborted')));
		if (signal.aborted) call.reject(new Error('aborted'));
		into.push(call);
		return call.promise;
	}
	transcribe(_d: unknown, _n: unknown, _m: unknown, diarize: boolean, signal: AbortSignal) {
		const p = this.call(this.transcriptions, signal);
		this.transcriptions[this.transcriptions.length - 1].diarize = diarize;
		return p;
	}
	summarize(input: { date?: Date }, opts: { signal: AbortSignal; reasoning?: string; onDelta?: Call<Summary>['onDelta'] }) {
		const p = this.call(this.summaries, opts.signal);
		const call = this.summaries[this.summaries.length - 1];
		call.onDelta = opts.onDelta;
		call.reasoning = opts.reasoning;
		call.input = input;
		return p;
	}
	generateTitle(_basis: unknown, signal: AbortSignal): Promise<string> {
		return this.call(this.titles, signal);
	}
	/** Set to hold tag requests open in `tags` instead of answering at once. */
	holdTags = false;
	tags: Call<string[]>[] = [];
	generateTags(_t: unknown, _c: unknown, _h: unknown, signal: AbortSignal): Promise<string[]> {
		return this.holdTags ? this.call(this.tags, signal) : Promise.resolve(['tag']);
	}
}

// ---- plugin ----------------------------------------------------------------

/** Let pending promises and zero-delay timers run. */
export async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 1));
}

export interface SetupOptions {
	data?: Record<string, unknown>;
	secrets?: { getSecret(id: string): string | null; setSecret(id: string, value: string): void };
}

export async function setup(store = new MemoryStore(), options: SetupOptions = {}) {
	notices.length = 0;
	modals.length = 0;
	FakeRecorder.all.length = 0;
	media.mic = new FakeStream();
	media.loopback = new FakeStream();
	media.deny = false;
	media.failures = [];
	media.prompt = null;

	const vault = new FakeVault();
	const local = new Map<string, unknown>();
	const ready: (() => void)[] = [];
	const events = new Map<string, (...args: unknown[]) => void>();
	const app = {
		vault,
		// Frontmatter as `key: <json>` lines, which is all these tests write by hand.
		fileManager: {
			processFrontMatter: async (file: TFile, fn: (props: Record<string, unknown>) => void) => {
				const content = vault.contents.get(file.path)!;
				const [, block, rest] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(content)!;
				const props: Record<string, unknown> = {};
				for (const line of block.split('\n')) {
					const at = line.indexOf(': ');
					props[line.slice(0, at)] = JSON.parse(line.slice(at + 2));
				}
				fn(props);
				const lines = Object.entries(props).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
				vault.contents.set(file.path, `---\n${lines.join('\n')}\n---\n${rest}`);
			},
		},
		metadataCache: {},
		secretStorage: options.secrets ?? { getSecret: () => null, setSecret: () => {} },
		loadLocalStorage: (k: string) => local.get(k) ?? null,
		saveLocalStorage: (k: string, v: unknown) => local.set(k, v),
		workspace: {
			onLayoutReady: (fn: () => void) => ready.push(fn),
			getLeavesOfType: () => [],
			getRightLeaf: () => ({ setViewState: async () => {} }),
			revealLeaf: async () => {},
			openLinkText: async () => {},
			getActiveFile: (): TFile | null => null,
			on: (name: string, fn: (...args: unknown[]) => void) => void events.set(name, fn),
		},
	};
	const plugin = new (ScuttlebuttPlugin as unknown as new (app: unknown) => ScuttlebuttPlugin)(app);
	plugin.createRecoveryStore = () => store;
	const saved: Record<string, unknown>[] = [];
	plugin.loadData = async () => options.data ?? null;
	plugin.saveData = async (data: Record<string, unknown>) => void saved.push(data);
	await plugin.onload();
	Object.assign(plugin.settings, { llmModel: 'model', generateTitle: false, generateTags: false });
	const ai = new FakeAI();
	plugin.ai = ai as unknown as ScuttlebuttPlugin['ai'];
	return { plugin, ai, vault, store, saved, events };
}

export type Env = Awaited<ReturnType<typeof setup>>;

/** Start a recording and capture one chunk. */
export async function record({ plugin }: Env): Promise<FakeRecorder> {
	await plugin.startRecording();
	const recorder = FakeRecorder.all[FakeRecorder.all.length - 1];
	recorder.emit('[one]');
	await settle();
	return recorder;
}

export function click(label: string): void {
	const button = modals[modals.length - 1]?.contentEl.find(label);
	if (!button?.onclick) throw new Error(`no "${label}" button`);
	button.onclick();
}

export const text = (data: ArrayBuffer | null): string => new TextDecoder().decode(data ?? new ArrayBuffer(0));

// ---- meetings and views ----------------------------------------------------

/** An audio file picked from disk. */
export const disk = (name = 'clip.mp3') =>
	({ name, type: 'audio/mpeg', arrayBuffer: async () => new TextEncoder().encode('new clip').buffer }) as unknown as File;

/** A reviewed meeting that has not been saved, with its text exactly as generated. */
export function reviewed({ plugin }: Env) {
	const s = plugin.session;
	s.status = 'ready';
	s.audioData = new ArrayBuffer(3);
	s.audioRecorded = true;
	s.audioName = 'recording.webm';
	s.transcript = s.generatedTranscript = 'old transcript';
	s.summary = s.generatedSummary = 'old summary';
	return s;
}

/** Put a real sidebar view on the plugin. */
export function openView({ plugin }: Env) {
	const view = new ScuttlebuttView({} as never, plugin);
	(view as unknown as { app: unknown }).app = plugin.app;
	plugin.app.workspace.getLeavesOfType = () => [{ view } as never];
	view.render();
	return { view, root: view.contentEl as unknown as FakeEl };
}

export const textarea = (root: FakeEl) => root.all((e) => e.tag === 'textarea')[0];

/** The button carrying this label, as text, child text or aria-label. */
export const button = (root: FakeEl, label: string) =>
	root.all(
		(e) => e.tag === 'button' && (e.attrs['aria-label'] === label || e.all((c) => c.text === label).length > 0)
	)[0];
