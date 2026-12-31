import { App, FuzzySuggestModal, Modal, TFile } from 'obsidian';

export class ConfirmModal extends Modal {
	private confirmed = false;
	private cancelBtn: HTMLButtonElement | null = null;

	constructor(
		app: App,
		private message: string,
		private confirmLabel: string,
		private onConfirm: () => void,
		/** Called when the modal closes any other way: Cancel, Esc or clicking outside. */
		private onDismiss?: () => void
	) {
		super(app);
	}

	/** Obsidian focuses the first button on opening, so a second Enter would discard unread. */
	open(): void {
		super.open();
		this.cancelBtn?.focus();
	}

	onOpen(): void {
		this.contentEl.createEl('p', { text: this.message });
		const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
		const confirm = row.createEl('button', { cls: 'mod-warning', text: this.confirmLabel });
		confirm.onclick = () => {
			this.confirmed = true;
			this.close();
			this.onConfirm();
		};
		const cancel = row.createEl('button', { text: 'Cancel' });
		cancel.onclick = () => this.close();
		this.cancelBtn = cancel;
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.confirmed) this.onDismiss?.();
	}
}

export type RecoveryChoice = 'restore' | 'delete' | 'later';

/** Offers one recording left over from an earlier session. Dismissing it means "Later". */
export class RecoveryModal extends Modal {
	private choice: RecoveryChoice = 'later';

	constructor(
		app: App,
		private description: string,
		private onChoice: (choice: RecoveryChoice) => void
	) {
		super(app);
	}

	onOpen(): void {
		this.contentEl.createEl('p', { text: this.description });
		const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
		const button = (text: string, choice: RecoveryChoice, cls: string) => {
			const el = row.createEl('button', { cls, text });
			el.onclick = () => {
				this.choice = choice;
				this.close();
			};
		};
		button('Restore', 'restore', 'mod-cta');
		button('Delete', 'delete', 'mod-warning');
		button('Later', 'later', '');
	}

	onClose(): void {
		this.contentEl.empty();
		this.onChoice(this.choice);
	}
}

export class SaveChoiceModal extends Modal {
	constructor(
		app: App,
		private message: string,
		private primaryLabel: string,
		private onPrimary: () => void,
		private onNew: () => void
	) {
		super(app);
	}

	onOpen(): void {
		this.contentEl.createEl('p', { text: this.message });
		const row = this.contentEl.createDiv({ cls: 'modal-button-container' });
		const primary = row.createEl('button', { cls: 'mod-cta', text: this.primaryLabel });
		primary.onclick = () => {
			this.close();
			this.onPrimary();
		};
		const asNew = row.createEl('button', { text: 'New file' });
		asNew.onclick = () => {
			this.close();
			this.onNew();
		};
		const cancel = row.createEl('button', { text: 'Cancel' });
		cancel.onclick = () => this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

export class FileSuggestModal extends FuzzySuggestModal<TFile> {
	constructor(
		app: App,
		private files: TFile[],
		private onPick: (file: TFile) => void,
		placeholder: string
	) {
		super(app);
		this.setPlaceholder(placeholder);
	}
	getItems(): TFile[] {
		return this.files;
	}
	getItemText(file: TFile): string {
		return file.path;
	}
	onChooseItem(file: TFile): void {
		this.onPick(file);
	}
}
