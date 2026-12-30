// Just enough of the Obsidian API to run the plugin under Node.

export const notices: string[] = [];
export const noticeDurations: (number | undefined)[] = [];
export const modals: Modal[] = [];
export const http: { handler: (opts: unknown) => Promise<unknown> } = {
	handler: async () => {
		throw new Error('no http handler set');
	},
};

type ElOptions = string | { text?: string; cls?: string | string[]; value?: string; attr?: Record<string, string> };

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
		if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
	}
	insertBefore(el: FakeEl): void {
		this.children.push(el);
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
		this.children = [];
	}
	addClass(): void {}
	removeClass(): void {}
	toggleClass(): void {}
	prepend(): void {}
}

export class Notice {
	constructor(message: unknown, duration?: number) {
		notices.push(String(message));
		noticeDurations.push(duration);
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
	protected items?: T[];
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
export class Setting {}
export class TFile {
	path = '';
	name = '';
	extension = '';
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
