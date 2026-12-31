// Just enough of the Obsidian API to run the plugin under Node.

export const notices: string[] = [];
export const modals: Modal[] = [];
export const http: { handler: (opts: unknown) => Promise<unknown> } = {
	handler: async () => {
		throw new Error('no http handler set');
	},
};

type ElOptions = string | { text?: string; cls?: string | string[]; value?: string; attr?: Record<string, string> };

/** Stands in for the document: what has focus. */
export const fakeDocument = { activeElement: null as FakeEl | null };

export class FakeEl {
	children: FakeEl[] = [];
	parent: FakeEl | null = null;
	tag = 'div';
	cls = '';
	text = '';
	value = '';
	disabled = false;
	readOnly = false;
	checked = false;
	attrs: Record<string, string> = {};
	style: Record<string, string> = {};
	onclick: (() => void) | null = null;
	onpointerdown: ((e: { button: number }) => void) | null = null;
	createEl(tag: string, opts?: ElOptions): FakeEl {
		const el = new FakeEl();
		const o = typeof opts === 'string' ? { cls: opts } : (opts ?? {});
		el.tag = tag;
		el.text = o.text ?? '';
		el.cls = [o.cls ?? ''].flat().join(' ');
		el.value = o.value ?? '';
		el.attrs = { ...o.attr };
		el.parent = this;
		this.children.push(el);
		return el;
	}
	createDiv(opts?: ElOptions): FakeEl {
		return this.createEl('div', opts);
	}
	createSpan(opts?: ElOptions): FakeEl {
		return this.createEl('span', opts);
	}
	/** Every descendant (and this one) that matches. */
	all(match: (el: FakeEl) => boolean): FakeEl[] {
		return [...(match(this) ? [this] : []), ...this.children.flatMap((c) => c.all(match))];
	}
	remove(): void {
		this.blurOnRemoval();
		this.detach();
	}
	private detach(): void {
		if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
		this.parent = null;
	}
	/** As in Chromium: removing the focused element blurs it, there and then. */
	private blurOnRemoval(): void {
		const active = fakeDocument.activeElement;
		if (!active || !this.all((e) => e === active).length) return;
		fakeDocument.activeElement = null;
		active.onblur?.();
	}
	insertBefore(el: FakeEl): void {
		this.appendChild(el);
	}
	appendChild(el: FakeEl): void {
		el.detach();
		el.parent = this;
		this.children.push(el);
	}
	get parentElement(): FakeEl | null {
		return this.parent;
	}
	get ownerDocument() {
		return fakeDocument;
	}
	get tagName(): string {
		return this.tag.toUpperCase();
	}
	onblur: (() => void) | null = null;
	onkeydown: ((e: unknown) => void) | null = null;
	oninput: (() => void) | null = null;
	ontoggle: (() => void) | null = null;
	open = false;
	scrollTop = 0;
	scrollHeight = 0;
	clientHeight = 0;
	selectionStart = 0;
	selectionEnd = 0;
	paused = true;
	ended = false;
	src = '';
	plays = 0;
	focus(): void {
		if (this.disabled) return;
		const old = fakeDocument.activeElement;
		fakeDocument.activeElement = this;
		if (old !== this) old?.onblur?.();
	}
	setSelectionRange(start: number, end: number): void {
		this.selectionStart = start;
		this.selectionEnd = end;
	}
	pause(): void {
		this.paused = true;
	}
	play(): Promise<void> {
		this.plays++;
		this.paused = false;
		return Promise.resolve();
	}
	setAttrs(attrs: Record<string, string>): void {
		Object.assign(this.attrs, attrs);
	}
	setAttr(name: string, value: string): void {
		this.attrs[name] = value;
	}
	addEventListener(): void {}
	find(text: string): FakeEl | undefined {
		if (this.text === text) return this;
		for (const c of this.children) {
			const hit = c.find(text);
			if (hit) return hit;
		}
		return undefined;
	}
	allText(): string {
		return [this.text, ...this.children.map((c) => c.allText())].join(' ').trim();
	}
	setText(text: string): void {
		this.text = text;
	}
	empty(): void {
		for (const child of [...this.children]) child.remove();
	}
	addClass(): void {}
	removeClass(): void {}
	toggleClass(): void {}
	prepend(): void {}
}

export const Platform = { isWin: false, isMacOS: true };
export class Notice {
	constructor(message: unknown) {
		notices.push(String(message));
	}
}

export class Modal {
	contentEl = new FakeEl();
	constructor(public app: unknown) {}
	onOpen(): void {}
	onClose(): void {}
	open(): void {
		modals.push(this);
		this.onOpen();
	}
	close(): void {
		const i = modals.indexOf(this);
		if (i < 0) return;
		modals.splice(i, 1);
		this.onClose();
	}
}

export class FuzzySuggestModal<T> extends Modal {
	setPlaceholder(_text: string): void {}
	declare getItems: () => T[];
	declare onChooseItem: (item: T) => void;
}

export interface Command {
	id: string;
	checkCallback?: (checking: boolean) => boolean;
}

export class Plugin {
	settings: unknown;
	commands: Command[] = [];
	manifest = { version: '0.0.0' };
	constructor(public app: unknown) {}
	async loadData(): Promise<unknown> {
		return null;
	}
	async saveData(_data: unknown): Promise<void> {}
	registerView(): void {}
	addRibbonIcon(): void {}
	addCommand(command: Command): void {
		this.commands.push(command);
	}
	addSettingTab(): void {}
	addStatusBarItem(): FakeEl {
		return new FakeEl();
	}
	registerInterval(): void {}
	registerEvent(): void {}
	registerDomEvent(el: FakeEl, type: string, fn: (e: unknown) => void): void {
		Object.assign(el, { [`on${type}`]: fn });
	}
}

export class PluginSettingTab {
	constructor(
		public app: unknown,
		_plugin: unknown
	) {}
}

export class ItemView {
	app: unknown;
	contentEl = new FakeEl();
	registerInterval(): void {}
}
export { Setting } from './setting';
export class Component {
	static live = 0;
	load(): void {
		Component.live++;
	}
	unload(): void {
		Component.live--;
	}
}
export class TFile {
	path = '';
	name = '';
	extension = '';
	stat = { mtime: 0 };
}
export class TFolder {
	path = '';
}
export class MarkdownView {
	file: TFile | null = null;
	async save(): Promise<void> {}
}
export const MarkdownRenderer = { render: async () => {} };
export function setIcon(): void {}
export function normalizePath(path: string): string {
	return path;
}
export function requestUrl(opts: unknown): Promise<unknown> {
	return http.handler(opts);
}
export function moment(): { format(): string } {
	return { format: () => 'some date' };
}
/** Enough to tell properties from garbage: an unclosed bracket or quote is an error. */
export function parseYaml(yaml: string): unknown {
	for (const line of yaml.split('\n')) {
		if (/: *\[[^\]]*$|: *"[^"]*$/.test(line)) throw new Error('YAMLParseError');
	}
	return yaml.trim() ? {} : null;
}
