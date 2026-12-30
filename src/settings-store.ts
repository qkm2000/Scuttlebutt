import { Notice } from 'obsidian';
import { DEFAULT_REASONING_BUDGETS } from './utils';
import { DEFAULT_SETTINGS, ScuttlebuttSettings } from './types';
import { AIService } from './ai';
import type ScuttlebuttPlugin from './main';

// API keys live in Obsidian's secret storage (OS keychain), not data.json.
const STT_KEY_ID = 'scuttlebutt-stt-api-key';
const LLM_KEY_ID = 'scuttlebutt-llm-api-key';

// Per-vault id (in local storage) that keeps each vault's recovery database separate.
const VAULT_ID_KEY = 'scuttlebutt-vault-id';

/** Loads and saves the settings, keeping API keys in secret storage. */
export class SettingsStore {
	// Keys that secret storage failed to take. They stay in data.json rather than being lost.
	private keysInData = new Set<'stt' | 'llm'>();
	private warnedPlaintextKey = false;
	private warnedUnreadableKey = false;
	private warnedUnclearedKey = false;

	constructor(private readonly plugin: ScuttlebuttPlugin) {}

	/** An id for this vault on this device. It never syncs. */
	localId(): string {
		let id: unknown = this.plugin.app.loadLocalStorage(VAULT_ID_KEY);
		if (typeof id !== 'string' || !id) {
			id = crypto.randomUUID();
			this.plugin.app.saveLocalStorage(VAULT_ID_KEY, id);
		}
		return String(id);
	}

	async loadSettings(): Promise<void> {
		const saved = (await this.plugin.loadData()) as Partial<ScuttlebuttSettings> | null;
		const next: ScuttlebuttSettings = Object.assign({}, DEFAULT_SETTINGS, saved);
		// reasoningBudgets is a nested object: clone the defaults and merge any saved
		// values so editing it never mutates DEFAULT_SETTINGS, and older data (missing
		// some levels) still gets every level filled in.
		next.reasoningBudgets = Object.assign({}, DEFAULT_REASONING_BUDGETS, saved?.reasoningBudgets);
		next.clearedKeys = [...(saved?.clearedKeys ?? [])];
		// A key that only data.json and memory hold must survive a reload.
		if (this.keysInData.has('stt')) next.sttApiKey ||= this.plugin.settings.sttApiKey;
		if (this.keysInData.has('llm')) next.llmApiKey ||= this.plugin.settings.llmApiKey;
		// Reload into the same object: AIService and the settings tab hold it.
		this.plugin.settings = this.plugin.settings ? Object.assign(this.plugin.settings, next) : next;

		// API keys live in secret storage. Load them into the in-memory settings (which
		// AIService reads). A key present in data.json is the newer one: it is either left by an
		// older version or was saved there while secret storage was failing.
		let changed = false;
		const loadKey = (which: 'stt' | 'llm', plaintext: string): string => {
			const id = which === 'stt' ? STT_KEY_ID : LLM_KEY_ID;
			const cleared = this.plugin.settings.clearedKeys.includes(this.clearedMark(which));
			try {
				if (plaintext) {
					this.unmarkCleared(which);
					this.plugin.app.secretStorage.setSecret(id, plaintext);
					this.keysInData.delete(which);
					changed = true;
					return plaintext;
				}
				if (cleared) {
					// Secure storage still holds the old key. Try again to remove it.
					this.plugin.app.secretStorage.setSecret(id, '');
					this.unmarkCleared(which);
					changed = true;
					return '';
				}
				return this.plugin.app.secretStorage.getSecret(id) ?? '';
			} catch {
				// The error is not logged: it could quote the key.
				if (plaintext) this.keepKeyInData(which);
				else if (!cleared) this.warnUnreadableKey();
				return plaintext;
			}
		};
		this.plugin.settings.sttApiKey = loadKey('stt', this.plugin.settings.sttApiKey);
		this.plugin.settings.llmApiKey = loadKey('llm', this.plugin.settings.llmApiKey);
		this.plugin.ai ??= new AIService(this.plugin.settings);
		// Re-save once after a migration so the plaintext key is scrubbed from data.json.
		if (changed) await this.saveSettings();
	}

	private clearedMark(which: 'stt' | 'llm'): string {
		// Secure storage is per device, so the marker is too.
		return `${this.localId()}:${which}`;
	}

	private unmarkCleared(which: 'stt' | 'llm'): void {
		const mark = this.clearedMark(which);
		this.plugin.settings.clearedKeys = this.plugin.settings.clearedKeys.filter((m) => m !== mark);
	}

	private keepKeyInData(which: 'stt' | 'llm'): void {
		this.keysInData.add(which);
		if (this.warnedPlaintextKey) return;
		this.warnedPlaintextKey = true;
		new Notice(
			"Secure storage is not available, so an API key is kept as plain text in this plugin's data.json.",
			10000
		);
	}

	private warnUnreadableKey(): void {
		if (this.warnedUnreadableKey) return;
		this.warnedUnreadableKey = true;
		new Notice('Could not read your API key from secure storage.', 10000);
	}

	async saveSettings(): Promise<void> {
		// AIService holds `settings` by reference (mutated in place), so it needs no rebuild. Only
		// the sidebar's run options mirror settings, and they are updated in place: a full render
		// per keystroke rebuilt the audio Blob and reset playback.
		for (const view of this.plugin.getViews()) view.updateRunOptions();
		// API keys are blanked before persisting so they never touch data.json (except one
		// that secret storage refused, to avoid data loss).
		await this.plugin.saveData({
			...this.plugin.settings,
			sttApiKey: this.keysInData.has('stt') ? this.plugin.settings.sttApiKey : '',
			llmApiKey: this.keysInData.has('llm') ? this.plugin.settings.llmApiKey : '',
		});
	}

	/** Store an API key in secret storage and mirror it into the in-memory settings. */
	setApiKey(which: 'stt' | 'llm', value: string): void {
		const id = which === 'stt' ? STT_KEY_ID : LLM_KEY_ID;
		if (which === 'stt') this.plugin.settings.sttApiKey = value;
		else this.plugin.settings.llmApiKey = value;
		this.unmarkCleared(which);
		try {
			this.plugin.app.secretStorage.setSecret(id, value);
			this.keysInData.delete(which);
		} catch {
			if (value) {
				this.keepKeyInData(which);
				return;
			}
			// An empty value in data.json means "read secure storage", which has the old key.
			this.keysInData.delete(which);
			this.plugin.settings.clearedKeys.push(this.clearedMark(which));
			if (this.warnedUnclearedKey) return;
			this.warnedUnclearedKey = true;
			new Notice(
				'Secure storage would not remove the API key. It will not be used, and removing it will be tried again.',
				10000
			);
		}
	}
}
