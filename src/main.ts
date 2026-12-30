/*
 * Scuttlebutt — an Obsidian plugin
 *
 * A local-first meeting companion that lives in your sidebar (inspired by anarlog):
 * record (or import) a meeting, transcribe it against your local Whisper/vLLM
 * server, auto-summarize it with your local LLM, review the Summary / Transcript /
 * Memo side-by-side, then save a single tidy note with a clean title and tags.
 *
 * Pipeline:  record | import  ->  transcribe  ->  summarize (+ title + tags)  ->  review  ->  save note
 *
 * Local-first. Everything runs against endpoints you configure. No cloud, no accounts.
 */

import { Notice, Plugin, TFile, TFolder, requestUrl } from 'obsidian';
import { errorMessage, isNewerVersion, isRecord, str } from './utils';
import {
	MeetingSession,
	newSession,
	RunOption,
	ScuttlebuttSettings,
	SessionStatus,
	VIEW_TYPE_SCUTTLEBUTT,
	Warning,
} from './types';
import { MeetingRecorder } from './recorder';
import { canSave, hasUnsavedWork } from './session-guard';
import { IndexedDbRecoveryStore, RecoveryJournal, RecoveryStore, StoredRecording } from './recovery';
import { ConfirmModal } from './modals';
import type { AIService } from './ai';
import { Capture } from './capture';
import { NoteWriter, SaveTarget } from './note-writer';
import { Pipeline } from './pipeline';
import { RECOVER_COMMAND, RecoveryFlow } from './recovery-flow';
import { SettingsStore } from './settings-store';
import { ScuttlebuttView } from './view';
import { ScuttlebuttSettingTab } from './settings-tab';

const DRAFT_MS = 5000;

/** Why the current session is about to be replaced. */
type ReplaceReason = 'record' | 'import' | 'new' | 'restore';

/** The setting each sidebar run option follows until the user changes it there. */
const OPTION_SETTINGS = {
	diarize: 'sttDiarize',
	reasoningEffort: 'reasoningEffort',
	stream: 'streamSummary',
} as const;

export default class ScuttlebuttPlugin extends Plugin {
	declare settings: ScuttlebuttSettings;
	session: MeetingSession = newSession();
	recorder = new MeetingRecorder();
	ai!: AIService;
	statusBarEl: HTMLElement | null = null;
	recovery!: RecoveryJournal;
	unloaded = false;
	private settingTab: ScuttlebuttSettingTab | null = null;
	readonly settingsStore = new SettingsStore(this);
	readonly capture = new Capture(this);
	readonly pipeline = new Pipeline(this);
	readonly noteWriter = new NoteWriter(this);
	readonly recoveryFlow = new RecoveryFlow(this);

	/** True while a transcription, summary, or save is running. */
	isBusy(): boolean {
		const st = this.session.status;
		return st === 'transcribing' || st === 'summarizing' || st === 'saving';
	}

	async onload(): Promise<void> {
		await this.loadSettings();
		// The initial session was field-initialised before settings loaded — seed its run
		// options from the settings now so the first recording reflects the configured defaults.
		this.session.diarize = this.settings.sttDiarize;
		this.session.reasoningEffort = this.settings.reasoningEffort;
		this.session.stream = this.settings.streamSummary;

		this.recovery = new RecoveryJournal(this.createRecoveryStore(), (_err, failure) => {
			new Notice(
				failure === 'write'
					? 'Could not keep a crash-recovery copy of this recording. Recording is not affected.'
					: 'Could not delete the stored recording. It may be offered again when Obsidian restarts.',
				8000
			);
		});
		this.registerInterval(window.setInterval(() => this.recoveryFlow.saveDraft(), DRAFT_MS));
		this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.followRename(oldPath, file.path)));
		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFolder) || this.isCapturing()) return;
				menu.addItem((item) =>
					item
						.setTitle('Record meeting in this folder')
						.setIcon('mic')
						.onClick(() => void this.startRecording(file.path))
				);
			})
		);

		this.registerView(VIEW_TYPE_SCUTTLEBUTT, (leaf) => new ScuttlebuttView(leaf, this));
		this.addRibbonIcon('mic', 'Scuttlebutt', () => this.activateView());

		this.addCommand({ id: 'open-sidebar', name: 'Open sidebar', callback: () => this.activateView() });
		this.addCommand({
			id: 'toggle-recording',
			name: 'Start / stop recording',
			callback: () => this.toggleRecording(),
		});
		this.addCommand({
			id: 'toggle-pause',
			name: 'Pause / resume recording',
			checkCallback: (checking) => {
				const can = this.recorder.isActive();
				if (can && !checking) this.togglePause();
				return can;
			},
		});
		this.addCommand({
			id: 'process-recording',
			name: 'Transcribe & summarize current recording',
			checkCallback: (checking) => {
				const can = !!this.session.audioData && !this.isBusy();
				if (can && !checking) void this.runPipeline();
				return can;
			},
		});
		this.addCommand({
			id: 'save-note',
			name: 'Save meeting note',
			checkCallback: (checking) => {
				const can = canSave(this.session) && !this.isBusy();
				if (can && !checking) this.requestSaveNote();
				return can;
			},
		});
		this.addCommand({
			id: 'add-to-note',
			name: 'Add meeting to an existing note',
			checkCallback: (checking) => {
				const can = canSave(this.session) && !this.isBusy() && !this.isCapturing();
				if (can && !checking) this.requestAddToNote();
				return can;
			},
		});
		this.addCommand({
			id: 'recover-recordings',
			name: RECOVER_COMMAND,
			callback: () => void this.offerRecovery(true),
		});

		this.settingTab = new ScuttlebuttSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass('mh-statusbar', 'mh-hidden');
		this.statusBarEl.setAttrs({ role: 'button', tabindex: '0', 'aria-label': 'Scuttlebutt is recording. Open sidebar' });
		this.registerDomEvent(this.statusBarEl, 'click', () => void this.activateView());
		this.registerDomEvent(this.statusBarEl, 'keydown', (e) => {
			if (e.key !== 'Enter' && e.key !== ' ') return;
			e.preventDefault();
			void this.activateView();
		});

		// Check for a newer release once the workspace is ready (non-blocking, throttled).
		this.app.workspace.onLayoutReady(() => void this.maybeCheckForUpdate());
		this.app.workspace.onLayoutReady(() => void this.offerRecovery());
	}

	onunload(): void {
		this.commitPending();
		this.unloaded = true;
		this.pipeline.activeController?.abort();
		// Queued before close(), which lets it finish.
		this.recoveryFlow.saveDraft();
		this.recorder.abort();
		this.capture.stopStatusBarTimer();
		// Closes only: whatever is stored stays there to be offered next time.
		this.recovery?.close();
	}

	createRecoveryStore(): RecoveryStore {
		// All vaults share one origin, and so one set of IndexedDB databases.
		return new IndexedDbRecoveryStore(`scuttlebutt-recovery-${this.settingsStore.localId()}`);
	}

	loadSettings(): Promise<void> {
		return this.settingsStore.loadSettings();
	}

	/** data.json changed under us, typically by sync. Saving the old copy would undo it. */
	async onExternalSettingsChange(): Promise<void> {
		try {
			// A missing file must not reset everything to the defaults.
			if (this.unloaded || !(await this.loadData())) return;
			await this.loadSettings();
		} catch (err) {
			console.warn('Scuttlebutt: could not reload settings', err);
			return;
		}
		for (const view of this.getViews()) view.updateRunOptions();
		if (this.settingTab?.containerEl?.isShown()) this.settingTab.update();
	}

	saveSettings(): Promise<void> {
		return this.settingsStore.saveSettings();
	}

	/** Store an API key in secret storage and mirror it into the in-memory settings. */
	setApiKey(which: 'stt' | 'llm', value: string): void {
		this.settingsStore.setApiKey(which, value);
	}

	/**
	 * Ask GitHub for the latest release at most once a day, remember it, and — if it
	 * is newer than the installed version — show a one-time notice. Silent on failure;
	 * a missed check should never nag. Skipped entirely when the user opts out.
	 */
	async maybeCheckForUpdate(): Promise<void> {
		const s = this.settings;
		if (!s.updateCheckEnabled) return;
		const DAY_MS = 24 * 60 * 60 * 1000;
		if (Date.now() - s.lastUpdateCheck >= DAY_MS) {
			s.lastUpdateCheck = Date.now();
			await this.saveSettings();
			try {
				const res = await requestUrl({
					url: 'https://api.github.com/repos/qkm2000/Scuttlebutt/releases/latest',
					headers: { Accept: 'application/vnd.github+json' },
					throw: false,
				});
				const data: unknown = res.json;
				if (isRecord(data)) {
					const tag = str(data.tag_name).replace(/^v/i, '').trim();
					if (tag) {
						s.latestKnownVersion = tag;
						await this.saveSettings();
					}
				}
			} catch {
				// network or parse failure — stay quiet
			}
		}
		await this.notifyIfUpdate();
	}

	/** Show an update notice with a jump-to-update action, once for each newer version. */
	private async notifyIfUpdate(): Promise<void> {
		const latest = this.settings.latestKnownVersion;
		if (this.unloaded || !latest || latest === this.settings.announcedVersion) return;
		if (!isNewerVersion(latest, this.manifest.version)) return;
		const frag = createFragment((f) => {
			f.appendText(`Scuttlebutt ${latest} is available (you have ${this.manifest.version}). `);
			const link = f.createEl('a', { text: 'Update', href: '#' });
			link.addEventListener('click', (e) => {
				e.preventDefault();
				this.openCommunityPlugins();
			});
		});
		new Notice(frag, 15000);
		this.settings.announcedVersion = latest;
		await this.saveSettings();
	}

	/** Open Settings -> Community plugins so the user can update from there. */
	openCommunityPlugins(): void {
		const setting = (
			this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }
		).setting;
		setting?.open();
		setting?.openTabById('community-plugins');
	}

	async activateView(): Promise<void> {
		try {
			const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_SCUTTLEBUTT);
			if (existing.length > 0) {
				await this.app.workspace.revealLeaf(existing[0]);
				return;
			}
			const leaf = this.app.workspace.getRightLeaf(false);
			if (!leaf) {
				new Notice('Could not open the Scuttlebutt sidebar.');
				return;
			}
			await leaf.setViewState({ type: VIEW_TYPE_SCUTTLEBUTT, active: true });
			await this.app.workspace.revealLeaf(leaf);
		} catch (err) {
			console.error('Scuttlebutt: failed to open sidebar', err);
			new Notice('Failed to open sidebar: ' + errorMessage(err));
		}
	}

	getViews(): ScuttlebuttView[] {
		return this.app.workspace
			.getLeavesOfType(VIEW_TYPE_SCUTTLEBUTT)
			.map((leaf) => leaf.view)
			.filter((v): v is ScuttlebuttView => v instanceof ScuttlebuttView);
	}

	refreshViews(): void {
		for (const view of this.getViews()) view.render();
	}

	/** Take in anything typed into a view but not confirmed yet. */
	commitPending(): void {
		for (const view of this.getViews()) view.commitPending();
	}

	/** Switch the review tab, unless that would take someone out of what they are typing. */
	showTab(s: MeetingSession, tab: MeetingSession['activeTab']): void {
		if (!this.getViews().some((v) => v.isEditing())) s.activeTab = tab;
	}

	/** Follow a renamed or moved file, or a folder holding one. */
	private followRename(oldPath: string, newPath: string): void {
		const s = this.session;
		let changed = false;
		const follow = (path: string): string => {
			if (path !== oldPath && !path.startsWith(oldPath + '/')) return path;
			changed = true;
			return newPath + path.slice(oldPath.length);
		};
		if (s.savedNotePath) s.savedNotePath = follow(s.savedNotePath);
		if (s.savedAudioPath) s.savedAudioPath = follow(s.savedAudioPath);
		if (s.audioSourcePath) s.audioSourcePath = follow(s.audioSourcePath);
		if (s.noteFolder) s.noteFolder = follow(s.noteFolder);
		s.contextFiles = s.contextFiles.map(follow);
		if (changed) this.refreshViews();
	}

	/** What a run on `s` started now would use: the choice made in the sidebar, else the setting. */
	runOption<K extends RunOption>(s: MeetingSession, key: K): MeetingSession[K] {
		return (s.chosenOptions.has(key) ? s[key] : this.settings[OPTION_SETTINGS[key]]) as MeetingSession[K];
	}

	/**
	 * A new empty session for a recording or import. Run options come from the settings,
	 * except the ones the user changed in the sidebar, which persist until "New".
	 */
	freshSession(): MeetingSession {
		const s = this.session;
		const next = newSession(
			this.runOption(s, 'diarize'),
			this.runOption(s, 'reasoningEffort'),
			this.runOption(s, 'stream')
		);
		next.chosenOptions = new Set(s.chosenOptions);
		return next;
	}

	/** Push streaming summary/reasoning into open views in place (no full re-render). */
	updateStreamingViews(): void {
		for (const view of this.getViews()) view.updateStreaming();
	}

	// A run works on the session it started with, which may have been replaced by the time it
	// resumes. These take that session so a late result never lands on the new one.
	setStatus(s: MeetingSession, status: SessionStatus): void {
		s.status = status;
	}

	setProgress(s: MeetingSession, label: string, pct: number): void {
		s.progressLabel = label;
		s.progressPct = pct;
	}

	/** Tell the user now, and keep it in the sidebar, where a repeat is counted instead of added. */
	warn(s: MeetingSession, step: Warning['step'], text: string): void {
		if (this.unloaded) return;
		const known = s.warnings.find((w) => w.text === text);
		if (known) known.count++;
		else s.warnings.push({ step, text, count: 1 });
		if (this.session === s || step === 'record') new Notice(text, 10000);
		if (this.session === s) this.refreshViews();
	}

	/** Drop a warning that turned out not to matter. */
	unwarn(s: MeetingSession, text: string): void {
		s.warnings = s.warnings.filter((w) => w.text !== text);
		if (this.session === s) this.refreshViews();
	}

	clearProgressIfIdle(s: MeetingSession): void {
		if (this.session === s && (s.status === 'ready' || s.status === 'recorded')) {
			this.setProgress(s, '', 0);
			for (const view of this.getViews()) view.clearProgress();
		}
	}

	// ---- replacing the session -------------------------------------------

	/**
	 * The one gate in front of replacing the session. Resolves true only if nothing would be
	 * lost, or the user agreed to lose it. Replace straight away, without awaiting in between.
	 */
	async mayReplaceSession(reason: ReplaceReason): Promise<boolean> {
		if (this.unloaded) return false;
		this.commitPending();
		const s = this.session;
		// Only "New" may interrupt a run, and only with the user's say-so.
		const cancelsRun = reason === 'new' && this.isBusy();
		if (this.refuseReplace(reason, cancelsRun)) return false;
		if (!cancelsRun && !hasUnsavedWork(s)) return true;

		const agreed = await new Promise<boolean>((resolve) => {
			new ConfirmModal(
				this.app,
				cancelsRun
					? 'A transcription or summary is in progress. Cancel it and start a new session? Unsaved work in this meeting will be discarded.'
					: 'This meeting has not been saved. Discard it?',
				cancelsRun ? 'Cancel run & start new' : 'Discard',
				() => resolve(true),
				() => resolve(false)
			).open();
		});
		// Things can have moved on while the modal was open.
		return agreed && this.session === s && !this.refuseReplace(reason, cancelsRun);
	}

	/** Explain why the session can't be replaced right now, if it can't. */
	refuseReplace(reason: ReplaceReason, allowBusy: boolean): boolean {
		// startRecording() is the one caller that is itself "starting".
		const starting = reason !== 'record' && this.capture.startingRecording;
		if (starting || this.capture.stopping || this.recorder.hasRecording()) {
			new Notice('Finish the current recording first.');
			return true;
		}
		// A save can't be cancelled and may still fail, so the meeting stays until it is done.
		if (this.session.status === 'saving') {
			new Notice('Wait for the note to finish saving.');
			return true;
		}
		if (!allowBusy && this.isBusy()) {
			new Notice('Wait for the current step to finish, or cancel it first.');
			return true;
		}
		return false;
	}

	replaceSession(next: MeetingSession): void {
		const old = this.session;
		this.session = next;
		if (old.recoveryId !== next.recoveryId) void this.recoveryFlow.discardCopy(old);
	}

	/** The "New" button. */
	async requestNewSession(): Promise<void> {
		if (!(await this.mayReplaceSession('new'))) return;
		this.cancelActive();
		this.resetSession();
	}

	// ---- reset -----------------------------------------------------------

	private resetSession(): void {
		this.capture.stopStatusBarTimer();
		this.replaceSession(newSession(this.settings.sttDiarize, this.settings.reasoningEffort, this.settings.streamSummary));
		this.refreshViews();
	}

	// ---- recording -------------------------------------------------------

	toggleRecording(): Promise<void> {
		return this.capture.toggleRecording();
	}

	startRecording(noteFolder: string | null = null): Promise<void> {
		return this.capture.startRecording(noteFolder);
	}

	stopRecording(): Promise<void> {
		return this.capture.stopRecording();
	}

	togglePause(): void {
		this.capture.togglePause();
	}

	/** True while a recording is running, paused or being finalized. */
	isCapturing(): boolean {
		return this.recorder.hasRecording() || this.capture.stopping;
	}

	// ---- import ----------------------------------------------------------

	async importFromVault(file: TFile): Promise<void> {
		// Read first: an unreadable file must not cost the current meeting.
		let data: ArrayBuffer;
		try {
			data = await this.app.vault.readBinary(file);
		} catch (err) {
			new Notice('Could not read audio file: ' + errorMessage(err));
			return;
		}
		if (!(await this.mayReplaceSession('import'))) return;
		const next = this.freshSession();
		next.audioData = data;
		next.audioMime = this.mimeForExtension(file.extension);
		next.audioName = file.name;
		next.audioSourcePath = file.path;
		this.setStatus(next, 'recorded');
		this.replaceSession(next);
		this.refreshViews();
		void this.runPipeline();
	}

	async importFromDisk(file: File): Promise<void> {
		let data: ArrayBuffer;
		try {
			data = await file.arrayBuffer();
		} catch (err) {
			new Notice('Could not read audio file: ' + errorMessage(err));
			return;
		}
		if (!(await this.mayReplaceSession('import'))) return;
		const next = this.freshSession();
		next.audioData = data;
		next.audioMime = file.type || this.mimeForExtension(file.name.split('.').pop() ?? '');
		next.audioName = file.name;
		next.audioSourcePath = null;
		this.setStatus(next, 'recorded');
		this.replaceSession(next);
		await this.activateView();
		this.refreshViews();
		if (this.session === next) void this.runPipeline();
	}

	private mimeForExtension(ext: string): string {
		const map: Record<string, string> = {
			webm: 'audio/webm',
			mp3: 'audio/mpeg',
			mpga: 'audio/mpeg',
			wav: 'audio/wav',
			m4a: 'audio/mp4',
			mp4: 'audio/mp4',
			ogg: 'audio/ogg',
			oga: 'audio/ogg',
			flac: 'audio/flac',
			aac: 'audio/aac',
		};
		return map[ext.toLowerCase()] ?? 'application/octet-stream';
	}

	// ---- crash recovery --------------------------------------------------

	offerRecovery(asked = false): Promise<void> {
		return this.recoveryFlow.offerRecovery(asked);
	}

	restoreRecording(rec: StoredRecording): Promise<boolean> {
		return this.recoveryFlow.restoreRecording(rec);
	}

	// ---- pipeline --------------------------------------------------------

	runPipeline(keepOptions = false): Promise<void> {
		return this.pipeline.runPipeline(keepOptions);
	}

	retranscribe(): Promise<void> {
		return this.pipeline.retranscribe();
	}

	regenerateSummary(): Promise<void> {
		return this.pipeline.regenerateSummary();
	}

	regenerateTitle(): Promise<void> {
		return this.pipeline.regenerateTitle();
	}

	regenerateTags(): Promise<void> {
		return this.pipeline.regenerateTags();
	}

	cancelActive(): void {
		this.pipeline.cancelActive();
	}

	// ---- saving ----------------------------------------------------------

	requestSaveNote(): void {
		void this.noteWriter.requestSaveNote();
	}

	requestAddToNote(): void {
		this.noteWriter.requestAddToNote();
	}

	saveNote(target: SaveTarget = 'new'): Promise<void> {
		return this.noteWriter.saveNote(target);
	}
}
