// Just enough of Obsidian's Setting rows to build the settings tab under Node.
import { FakeEl } from './obsidian';

export class FakeControl {
	inputEl = Object.assign(new FakeEl(), { type: '', min: '', step: '', rows: 0 });
	selectEl = new FakeEl();
	private changed: (v: string) => unknown = () => {};
	setPlaceholder(): this {
		return this;
	}
	setValue(value: unknown): this {
		this.inputEl.value = String(value);
		return this;
	}
	onChange(fn: (v: string) => unknown): this {
		this.changed = fn;
		return this;
	}
	/** What typing does: the box changes, then the handler runs. */
	async type(value: string): Promise<void> {
		this.inputEl.value = value;
		await this.changed(value);
	}
	addOption(): this {
		return this;
	}
	addOptions(): this {
		return this;
	}
	setDisabled(): this {
		return this;
	}
	setButtonText(): this {
		return this;
	}
	setCta(): this {
		return this;
	}
	setIcon(): this {
		return this;
	}
	setTooltip(): this {
		return this;
	}
	onClick(): this {
		return this;
	}
}

export class Setting {
	/** Every row made, so that a test can reach its controls by name. */
	static made: Setting[] = [];
	settingEl: FakeEl;
	descEl: FakeEl;
	controlEl: FakeEl;
	name = '';
	text: FakeControl | null = null;
	constructor(parent: unknown) {
		this.settingEl = (parent as FakeEl).createDiv();
		this.descEl = this.settingEl.createDiv();
		this.controlEl = this.settingEl.createDiv();
		Setting.made.push(this);
	}
	setName(name: string): this {
		this.name = name;
		return this;
	}
	setDesc(): this {
		return this;
	}
	setHeading(): this {
		return this;
	}
	private add(cb: (c: FakeControl) => unknown): this {
		cb(new FakeControl());
		return this;
	}
	addText(cb: (c: FakeControl) => unknown): this {
		return this.add((c) => cb((this.text = c)));
	}
	addTextArea(cb: (c: FakeControl) => unknown): this {
		return this.add(cb);
	}
	addToggle(cb: (c: FakeControl) => unknown): this {
		return this.add(cb);
	}
	addDropdown(cb: (c: FakeControl) => unknown): this {
		return this.add(cb);
	}
	addButton(cb: (c: FakeControl) => unknown): this {
		return this.add(cb);
	}
	addExtraButton(cb: (c: FakeControl) => unknown): this {
		return this.add(cb);
	}
}
