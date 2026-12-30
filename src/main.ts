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

import { Notice, Plugin, TFile, normalizePath, requestUrl } from 'obsidian';
import {
	applyTemplate,
	calloutBlock,
	DEFAULT_REASONING_BUDGETS,
	errorMessage,
	formatDuration,
	isNewerVersion,
	isRecord,
	mergeTags,
	recordedMs,
	sanitizeFileName,
	retitleSummary,
	str,
	structureSummary,
	todayStamp,
	yamlString,
} from './utils';
import {
	DEFAULT_DATE_FORMAT,
	DEFAULT_FILENAME_TEMPLATE,
	DEFAULT_SETTINGS,
	MeetingSession,
	mmt,
	newSession,
	RunOption,
	ScuttlebuttSettings,
	SessionStatus,
	VIEW_TYPE_SCUTTLEBUTT,
} from './types';
import { MeetingRecorder, StopReason } from './recorder';
import { contentFingerprint, hasUnsavedWork } from './session-guard';
import { IndexedDbRecoveryStore, RecoveryJournal, RecoveryStore, StoredRecording } from './recovery';
import { ConfirmModal, RecoveryChoice, RecoveryModal, SaveChoiceModal } from './modals';
import { AIService, ThinkingOnlyError } from './ai';
import { withWebmDuration } from './webm';
import { ScuttlebuttView } from './view';
import { ScuttlebuttSettingTab } from './settings-tab';

// API keys live in Obsidian's secret storage (OS keychain), not data.json.
const STT_KEY_ID = 'scuttlebutt-stt-api-key';
const LLM_KEY_ID = 'scuttlebutt-llm-api-key';

// Per-vault id (in local storage) that keeps each vault's recovery database separate.
const VAULT_ID_KEY = 'scuttlebutt-vault-id';

/** True when there is text that differs from what was last generated, so someone typed it. */
function isHandEdited(current: string, generated: string | null): boolean {
	return !!current.trim() && current !== generated;
}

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
	private statusBarEl: HTMLElement | null = null;
	private statusBarTimer: number | null = null;
	// In-flight transcription/summary request, so the user can cancel it. Each run owns
	// its own AbortController; catch handlers classify a user abort via controller.signal.aborted.
	private activeController: AbortController | null = null;
	private startingRecording = false;
	private stopping = false; // a recording is being stopped and turned into session audio
	recovery!: RecoveryJournal;
	// Keys that secret storage failed to take. They stay in data.json rather than being lost.
	private keysInData = new Set<'stt' | 'llm'>();
	private warnedPlaintextKey = false;
	private warnedUnreadableKey = false;
	private unloaded = false;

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

		this.recovery = new RecoveryJournal(this.createRecoveryStore(), () =>
			new Notice('Could not keep a crash-recovery copy of this recording. Recording is not affected.', 8000)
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
				const can = !!(this.session.summary || this.session.transcript) && !this.isBusy();
				if (can && !checking) this.requestSaveNote();
				return can;
			},
		});

		this.addSettingTab(new ScuttlebuttSettingTab(this.app, this));

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass('mh-statusbar', 'mh-hidden');

		// Check for a newer release once the workspace is ready (non-blocking, throttled).
		this.app.workspace.onLayoutReady(() => void this.maybeCheckForUpdate());
		this.app.workspace.onLayoutReady(() => void this.offerRecovery());
	}

	onunload(): void {
		this.unloaded = true;
		this.recorder.abort();
		this.stopStatusBarTimer();
		// Closes only: whatever is stored stays there to be offered next time.
		this.recovery?.close();
	}

	createRecoveryStore(): RecoveryStore {
		// All vaults share one origin, and so one set of IndexedDB databases.
		let id: unknown = this.app.loadLocalStorage(VAULT_ID_KEY);
		if (typeof id !== 'string' || !id) {
			id = crypto.randomUUID();
			this.app.saveLocalStorage(VAULT_ID_KEY, id);
		}
		return new IndexedDbRecoveryStore(`scuttlebutt-recovery-${String(id)}`);
	}

	async loadSettings(): Promise<void> {
		const saved = (await this.loadData()) as Partial<ScuttlebuttSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
		// reasoningBudgets is a nested object: clone the defaults and merge any saved
		// values so editing it never mutates DEFAULT_SETTINGS, and older data (missing
		// some levels) still gets every level filled in.
		this.settings.reasoningBudgets = Object.assign(
			{},
			DEFAULT_REASONING_BUDGETS,
			saved?.reasoningBudgets
		);
		// API keys live in secret storage. Load them into the in-memory settings (which
		// AIService reads). A key present in data.json is the newer one: it is either left by an
		// older version or was saved there while secret storage was failing.
		let migrated = false;
		const loadKey = (which: 'stt' | 'llm', plaintext: string): string => {
			const id = which === 'stt' ? STT_KEY_ID : LLM_KEY_ID;
			try {
				if (plaintext) {
					this.app.secretStorage.setSecret(id, plaintext);
					migrated = true;
					return plaintext;
				}
				return this.app.secretStorage.getSecret(id) ?? '';
			} catch {
				// The error is not logged: it could quote the key.
				if (plaintext) this.keepKeyInData(which);
				else this.warnUnreadableKey();
				return plaintext;
			}
		};
		this.settings.sttApiKey = loadKey('stt', this.settings.sttApiKey);
		this.settings.llmApiKey = loadKey('llm', this.settings.llmApiKey);
		this.ai = new AIService(this.settings);
		// Re-save once after a migration so the plaintext key is scrubbed from data.json.
		if (migrated) await this.saveSettings();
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
		for (const view of this.getViews()) view.updateRunOptions();
		// API keys are blanked before persisting so they never touch data.json (except one
		// that secret storage refused, to avoid data loss).
		await this.saveData({
			...this.settings,
			sttApiKey: this.keysInData.has('stt') ? this.settings.sttApiKey : '',
			llmApiKey: this.keysInData.has('llm') ? this.settings.llmApiKey : '',
		});
	}

	/** Store an API key in secret storage and mirror it into the in-memory settings. */
	setApiKey(which: 'stt' | 'llm', value: string): void {
		const id = which === 'stt' ? STT_KEY_ID : LLM_KEY_ID;
		if (which === 'stt') this.settings.sttApiKey = value;
		else this.settings.llmApiKey = value;
		try {
			this.app.secretStorage.setSecret(id, value);
			this.keysInData.delete(which);
		} catch {
			this.keepKeyInData(which);
		}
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
		this.notifyIfUpdate();
	}

	/** Show an update notice with a jump-to-update action, if a newer version is known. */
	private notifyIfUpdate(): void {
		const latest = this.settings.latestKnownVersion;
		if (!latest || !isNewerVersion(latest, this.manifest.version)) return;
		const frag = createFragment((f) => {
			f.appendText(`Scuttlebutt ${latest} is available (you have ${this.manifest.version}). `);
			const link = f.createEl('a', { text: 'Update', href: '#' });
			link.addEventListener('click', (e) => {
				e.preventDefault();
				this.openCommunityPlugins();
			});
		});
		new Notice(frag, 15000);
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

	/** What a run on `s` started now would use: the choice made in the sidebar, else the setting. */
	runOption<K extends RunOption>(s: MeetingSession, key: K): MeetingSession[K] {
		return (s.chosenOptions.has(key) ? s[key] : this.settings[OPTION_SETTINGS[key]]) as MeetingSession[K];
	}

	/** Fix the options for a run that is starting, so later settings changes don't reach it. */
	private takeRunOptions(s: MeetingSession): void {
		s.diarize = this.runOption(s, 'diarize');
		s.reasoningEffort = this.runOption(s, 'reasoningEffort');
		s.stream = this.runOption(s, 'stream');
	}

	/**
	 * A new empty session for a recording or import. Run options come from the settings,
	 * except the ones the user changed in the sidebar, which persist until "New".
	 */
	private freshSession(): MeetingSession {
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
	private updateStreamingViews(): void {
		for (const view of this.getViews()) view.updateStreaming();
	}

	// A run works on the session it started with, which may have been replaced by the time it
	// resumes. These take that session so a late result never lands on the new one.
	private setStatus(s: MeetingSession, status: SessionStatus): void {
		s.status = status;
	}

	private setProgress(s: MeetingSession, label: string, pct: number): void {
		s.progressLabel = label;
		s.progressPct = pct;
	}

	// ---- replacing the session -------------------------------------------

	/**
	 * The one gate in front of replacing the session. Resolves true only if nothing would be
	 * lost, or the user agreed to lose it. Replace straight away, without awaiting in between.
	 */
	private async mayReplaceSession(reason: ReplaceReason): Promise<boolean> {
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
	private refuseReplace(reason: ReplaceReason, allowBusy: boolean): boolean {
		// startRecording() is the one caller that is itself "starting".
		const starting = reason !== 'record' && this.startingRecording;
		if (starting || this.stopping || this.recorder.hasRecording()) {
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

	private replaceSession(next: MeetingSession): void {
		const old = this.session;
		this.session = next;
		// Getting here with unsaved audio means the user agreed to discard it. If the old
		// session never received the audio, keep the copy so it can still be recovered.
		if (old.recoveryId && old.audioData && old.recoveryId !== next.recoveryId) {
			void this.recovery.remove(old.recoveryId);
		}
	}

	/** The "New" button. */
	async requestNewSession(): Promise<void> {
		if (!(await this.mayReplaceSession('new'))) return;
		this.cancelActive();
		this.resetSession();
	}

	// ---- recording -------------------------------------------------------

	async toggleRecording(): Promise<void> {
		// isActive, not isRecording: the hotkey must stop a paused recording too.
		if (this.recorder.isActive()) {
			await this.stopRecording();
		} else {
			await this.startRecording();
		}
	}

	async startRecording(): Promise<void> {
		// Synchronous guard: a second call (double-click, ribbon + command) before the first
		// resolves would start a concurrent recorder and orphan the first mic stream.
		if (this.recorder.isActive() || this.startingRecording) return;
		this.startingRecording = true;
		try {
			if (!(await this.mayReplaceSession('record'))) {
				await this.activateView();
				return;
			}
			// The plugin may have been unloaded while the confirmation was open.
			if (this.unloaded) return;
			const previous = this.session;
			// What the user has agreed to replace, to notice edits made while the mic opens.
			const agreedContent = contentFingerprint(previous);
			const recoveryId = crypto.randomUUID();
			const startedAt = Date.now();
			let session: MeetingSession | null = null;
			let result: { systemAudio: boolean; micFallback?: boolean };
			try {
				result = await this.recorder.start({
					inputDeviceId: this.settings.inputDeviceId,
					systemAudioDeviceId: this.settings.systemAudioDeviceId,
					captureSystemAudio: this.settings.captureSystemAudio,
					onChunk: (chunk) =>
						this.recovery.append({ id: recoveryId, startedAt, mime: this.recorder.getMimeType() }, chunk),
					onUnexpectedStop: (blob, reason) => {
						if (session) void this.handleUnexpectedStop(session, blob, reason);
					},
					onMicLost: () =>
						new Notice('Microphone disconnected. Still recording the other audio sources.', 10000),
				});
			} catch (err) {
				if (this.unloaded) return;
				// The previous meeting is still in place: nothing was discarded.
				new Notice('Microphone access failed: ' + errorMessage(err));
				return;
			}
			// Unloaded while the permission prompt was open: release the mic, start nothing.
			if (this.unloaded) {
				this.recorder.abort();
				return;
			}
			// A run may have started on the previous meeting while the mic was opening, or the
			// user may have typed into it. Not asked about here: that would record behind a modal.
			let blocked: string | null = null;
			if (this.session !== previous || this.isBusy()) {
				blocked = 'the current meeting is busy.';
			} else if (contentFingerprint(previous) !== agreedContent && hasUnsavedWork(previous)) {
				blocked =
					'the current meeting was edited while the microphone was opening. Save it, or start again to discard it.';
			}
			if (blocked) {
				this.recorder.abort();
				void this.recovery.remove(recoveryId);
				new Notice('Recording not started: ' + blocked, 8000);
				return;
			}
			if (result.micFallback) {
				new Notice('The selected microphone was not found. Recording with the default microphone.', 8000);
			}
			if ((this.settings.systemAudioDeviceId || this.settings.captureSystemAudio) && !result.systemAudio) {
				new Notice(
					'System audio could not be captured — recording microphone only. ' +
						'On macOS, install a loopback device (e.g. BlackHole) and pick it as the ' +
						'System audio device in Settings → Capture.',
					8000
				);
			}
			session = this.freshSession();
			session.recoveryId = recoveryId;
			session.segmentStartedAt = Date.now();
			this.setStatus(session, 'recording');
			this.replaceSession(session);
			this.startStatusBarTimer();
			await this.activateView();
			this.refreshViews();
		} finally {
			this.startingRecording = false;
		}
	}

	async stopRecording(): Promise<void> {
		if (this.stopping || !this.recorder.isActive()) return;
		const s = this.session;
		this.stopping = true;
		try {
			this.bankRecordedTime(s);
			await this.finalizeRecording(s, await this.recorder.stop());
		} finally {
			this.stopping = false;
		}
		this.processRecording(s);
	}

	/** The recorder stopped on its own (e.g. the mic was unplugged). Keep what it captured. */
	private async handleUnexpectedStop(s: MeetingSession, blob: Blob, reason: StopReason): Promise<void> {
		this.stopping = true;
		try {
			this.bankRecordedTime(s);
			const cause =
				reason === 'error' ? 'Recording stopped because of a recorder error.' : 'Microphone disconnected.';
			// Only claim something was kept when something was.
			if (blob.size > 0) new Notice(`${cause} The audio recorded so far was kept.`, 10000);
			await this.finalizeRecording(s, blob, `${cause} Nothing was recorded.`);
		} finally {
			this.stopping = false;
		}
		this.processRecording(s);
	}

	private bankRecordedTime(s: MeetingSession): void {
		if (s.segmentStartedAt !== null) {
			s.activeMs += Date.now() - s.segmentStartedAt;
			s.segmentStartedAt = null;
		}
		s.paused = false;
		s.elapsedMs = s.activeMs;
	}

	/** Turn a finished recording into the session's audio. */
	private async finalizeRecording(s: MeetingSession, blob: Blob, emptyNotice = 'Recording was empty.'): Promise<void> {
		this.stopStatusBarTimer();
		if (blob.size === 0) {
			new Notice(emptyNotice, 8000);
			if (s.recoveryId) void this.recovery.remove(s.recoveryId);
			s.recoveryId = null;
			this.setStatus(s, 'idle');
			this.refreshViews();
			return;
		}
		s.audioData = withWebmDuration(await blob.arrayBuffer());
		s.audioMime = this.recorder.getMimeType();
		s.audioName = `recording ${todayStamp(new Date())} ${formatDuration(s.elapsedMs)}.webm`;
		s.audioSourcePath = null;
		s.audioRecorded = true;
		this.setStatus(s, 'recorded');
		this.refreshViews();
	}

	private processRecording(s: MeetingSession): void {
		// Finalizing is over, so buttons disabled for it can come back.
		this.refreshViews();
		if (this.session !== s || !s.audioData) return;
		new Notice('Recording saved. Transcribing…');
		// This finishes the recording's own run, so it keeps the options it started with.
		void this.runPipeline(true);
	}

	togglePause(): void {
		if (!this.recorder.isActive()) return;
		const now = Date.now();
		if (this.session.paused) {
			this.recorder.resume();
			this.session.segmentStartedAt = now;
			this.session.paused = false;
		} else {
			this.recorder.pause();
			if (this.session.segmentStartedAt !== null) {
				this.session.activeMs += now - this.session.segmentStartedAt;
				this.session.segmentStartedAt = null;
			}
			this.session.paused = true;
		}
		this.refreshViews();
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

	// ---- crash recovery --------------------------------------------------

	/** Offer each recording left behind by an earlier session, newest first. */
	async offerRecovery(): Promise<void> {
		let left: StoredRecording[];
		try {
			left = await this.recovery.list();
		} catch (err) {
			console.warn('Scuttlebutt: could not check for unsaved recordings', err);
			return;
		}
		left.sort((a, b) => b.startedAt - a.startedAt);
		for (const rec of left) {
			if (rec.id === this.session.recoveryId) continue;
			// Its first chunk never got written: nothing to restore.
			if (rec.chunks === 0) {
				await this.recovery.remove(rec.id);
				continue;
			}
			const when = mmt(rec.startedAt).format(this.settings.dateFormat || DEFAULT_DATE_FORMAT);
			// One chunk per second of recording.
			const length = formatDuration(rec.chunks * 1000);
			const choice = await new Promise<RecoveryChoice>((resolve) => {
				new RecoveryModal(
					this.app,
					`Unsaved recording from ${when} (about ${length}).`,
					resolve
				).open();
			});
			if (choice === 'delete') await this.recovery.remove(rec.id);
			if (choice === 'restore') {
				await this.restoreRecording(rec);
				return;
			}
		}
	}

	/** Bring a leftover recording back as the current session, ready to transcribe. */
	async restoreRecording(rec: StoredRecording): Promise<void> {
		let data: ArrayBuffer;
		try {
			data = await new Blob(await this.recovery.load(rec.id), { type: rec.mime }).arrayBuffer();
		} catch (err) {
			new Notice('Could not restore the recording: ' + errorMessage(err));
			return;
		}
		if (data.byteLength === 0) {
			new Notice('Recording was empty.');
			await this.recovery.remove(rec.id);
			return;
		}
		if (!(await this.mayReplaceSession('restore'))) return;
		const next = this.freshSession();
		// The stored chunks stay as captured; only the copy in the session gets a length.
		next.audioData = withWebmDuration(data);
		next.audioMime = rec.mime;
		next.elapsedMs = rec.chunks * 1000;
		next.audioName = `recording ${todayStamp(new Date(rec.startedAt))} ${formatDuration(next.elapsedMs)}.webm`;
		next.audioRecorded = true;
		next.recoveryId = rec.id;
		this.setStatus(next, 'recorded');
		this.replaceSession(next);
		await this.activateView();
		this.refreshViews();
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

	// ---- pipeline --------------------------------------------------------

	async runPipeline(keepOptions = false): Promise<void> {
		if (this.isBusy()) {
			new Notice('A transcription or summary is already running.');
			return;
		}
		const s = this.session;
		if (s.audioData && !(await this.mayRetranscribe(s))) return;
		if (!keepOptions) this.takeRunOptions(s);
		const ok = await this.transcribeStep(s);
		if (!ok || this.session !== s) return;

		// Summarize (+ title + tags), if enabled and configured. A summary typed or edited by
		// hand is only replaced with the user's say-so. The status stays busy while asking.
		let summarize = !!(this.settings.autoSummarize && this.settings.llmEndpoint && this.settings.llmModel);
		if (summarize && isHandEdited(s.summary, s.generatedSummary)) {
			summarize = await this.confirmReplaceText('summary');
			if (this.session !== s) return;
		}
		if (summarize) {
			await this.summarizeInternal(s);
		} else {
			this.setStatus(s, s.summary ? 'ready' : 'recorded');
			this.setProgress(s, 'Transcript ready. Review, then summarize when ready.', 100);
			s.activeTab = 'transcript';
			this.refreshViews();
			window.setTimeout(() => this.clearProgressIfIdle(s), 4000);
		}
	}

	/** Re-run transcription on the current audio, leaving any existing summary in place. */
	async retranscribe(): Promise<void> {
		const s = this.session;
		if (!s.audioData) {
			new Notice('No audio to transcribe.');
			return;
		}
		if (this.isBusy()) {
			new Notice('A transcription or summary is already running.');
			return;
		}
		if (!(await this.mayRetranscribe(s))) return;
		this.takeRunOptions(s);
		const ok = await this.transcribeStep(s);
		if (!ok || this.session !== s) return;
		this.setStatus(s, s.summary ? 'ready' : 'recorded');
		this.setProgress(s, 'Transcript updated.', 100);
		s.activeTab = 'transcript';
		this.refreshViews();
		window.setTimeout(() => this.clearProgressIfIdle(s), 4000);
	}

	/**
	 * Ask before a new transcription replaces a hand-edited one. Resolves false if the user
	 * keeps theirs, or things moved on while the question was open.
	 */
	private async mayRetranscribe(s: MeetingSession): Promise<boolean> {
		// Resolves at once when unedited, so nothing can slip in before the run is marked busy.
		if (!isHandEdited(s.transcript, s.generatedTranscript)) return true;
		const agreed = await this.confirmReplaceText('transcript');
		return agreed && this.session === s && !this.isBusy();
	}

	/** Dismissing the question in any way keeps the user's text. */
	private confirmReplaceText(what: 'summary' | 'transcript'): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			new ConfirmModal(
				this.app,
				`You have edited the ${what}. Replace your version with a newly generated one?`,
				'Replace',
				() => resolve(true),
				() => resolve(false)
			).open();
		});
	}

	/** True while a recording is running, paused or being finalized. */
	isCapturing(): boolean {
		return this.recorder.hasRecording() || this.stopping;
	}

	/** Generating would take the session out of 'recording', so it has to wait. */
	private refuseWhileCapturing(): boolean {
		if (!this.isCapturing()) return false;
		new Notice('Stop the recording first.');
		return true;
	}

	/**
	 * Transcribe the session's audio into it. Returns false if it failed, was cancelled, or
	 * the session was replaced meanwhile.
	 */
	private async transcribeStep(s: MeetingSession): Promise<boolean> {
		if (!s.audioData) {
			new Notice('No audio to transcribe.');
			return false;
		}
		s.error = null;
		this.setStatus(s, 'transcribing');
		this.setProgress(s, 'Transcribing audio…', 30);
		this.refreshViews();
		const name = s.audioName || 'recording.webm';
		const wantSpeakers = s.diarize;
		const controller = new AbortController();
		this.activeController = controller;
		let result: { text: string; hasSpeakers: boolean };
		let fellBack = false;
		try {
			try {
				result = await this.ai.transcribe(s.audioData, name, s.audioMime, wantSpeakers, controller.signal);
			} catch (diarErr) {
				// A cancel or a non-diarized failure is terminal; only a diarized attempt
				// is worth retrying flat.
				if (controller.signal.aborted || this.session !== s || !wantSpeakers) throw diarErr;
				fellBack = true;
				new Notice('Speaker identification failed — transcribing without speaker labels.');
				this.setProgress(s, 'Retrying without speaker identification…', 30);
				this.refreshViews();
				result = await this.ai.transcribe(s.audioData, name, s.audioMime, false, controller.signal);
			}
		} catch (err) {
			if (this.session !== s) return false;
			if (controller.signal.aborted) {
				this.finishCancelled(s);
				return false;
			}
			s.error = errorMessage(err);
			this.setStatus(s, 'error');
			this.setProgress(s, '', 0);
			this.refreshViews();
			new Notice('Transcription failed: ' + s.error);
			return false;
		} finally {
			if (this.activeController === controller) this.activeController = null;
		}
		if (this.session !== s) return false;
		// The uncancellable fallback request can still answer after a cancel.
		if (controller.signal.aborted) {
			this.finishCancelled(s);
			return false;
		}
		// A blank result must not wipe a transcript the user already has.
		if (!result.text.trim()) {
			s.error = 'Transcription returned no text. The clip may be silent or in an unsupported format.';
			this.setStatus(s, 'error');
			this.setProgress(s, '', 0);
			this.refreshViews();
			return false;
		}
		s.transcript = result.text;
		s.generatedTranscript = result.text;
		// Diarization was requested and the request *succeeded*, but the endpoint gave
		// back no speaker labels — it silently ignored the request. Say so, so a flat
		// transcript doesn't look like the feature is broken. (Skip if we already fell
		// back above, which explained the flat result.)
		if (wantSpeakers && !fellBack && !result.hasSpeakers) {
			new Notice('This endpoint returned no speaker labels — saved as a flat transcript. It may not support speaker identification.');
		}
		return true;
	}

	async regenerateSummary(): Promise<void> {
		if (this.refuseWhileCapturing()) return;
		const s = this.session;
		if (!s.transcript.trim()) {
			new Notice('Nothing to summarize yet.');
			return;
		}
		if (this.isBusy()) {
			new Notice('A transcription or summary is already running.');
			return;
		}
		if (isHandEdited(s.summary, s.generatedSummary)) {
			if (!(await this.confirmReplaceText('summary'))) return;
			if (this.session !== s || this.isBusy() || this.refuseWhileCapturing()) return;
		}
		this.takeRunOptions(s);
		await this.summarizeInternal(s);
	}

	/** Regenerate just the title (or just the tags) from the current summary/transcript. */
	async regenerateTitle(): Promise<void> {
		await this.regeneratePiece('title');
	}

	async regenerateTags(): Promise<void> {
		await this.regeneratePiece('tags');
	}

	private async regeneratePiece(piece: 'title' | 'tags'): Promise<void> {
		if (this.refuseWhileCapturing()) return;
		const s = this.session;
		const basis = s.summary || s.transcript;
		if (!basis.trim()) {
			new Notice('Summarize or transcribe first.');
			return;
		}
		if (this.isBusy()) {
			new Notice('Wait for the current step to finish, or cancel it first.');
			return;
		}
		this.takeRunOptions(s);
		// The inputs stay usable during the request, so note what they held when it started.
		const titleBefore = s.title;
		const tagsBefore = [...s.tags];
		const controller = new AbortController();
		this.activeController = controller;
		this.setStatus(s, 'summarizing');
		this.setProgress(s, piece === 'title' ? 'Naming…' : 'Tagging…', 80);
		this.refreshViews();
		try {
			// A blank result keeps what is there.
			let updated = false;
			// Set when something the user did during the request was preserved.
			let kept: string | null = null;
			if (piece === 'title') {
				const title = await this.ai.generateTitle(basis, controller.signal, s.reasoningEffort);
				if (title.trim()) {
					if (s.title === titleBefore) s.title = title;
					else kept = 'Kept the title you typed while a new one was being generated.';
					updated = true;
				}
			} else {
				const tags = await this.ai.generateTags(s.title, basis, this.getVaultTags(), controller.signal, s.reasoningEffort);
				if (tags.length > 0) {
					const lower = (list: string[]) => new Set(list.map((t) => t.toLowerCase()));
					const before = lower(tagsBefore);
					const now = lower(s.tags);
					const added = s.tags.filter((t) => !before.has(t.toLowerCase()));
					const removed = new Set([...before].filter((t) => !now.has(t)));
					const next = mergeTags(
						tags.filter((t) => !removed.has(t.toLowerCase())),
						added,
						added.length
					);
					// Nothing left only if every suggestion was one the user just removed.
					if (next.length > 0) s.tags = next;
					if (added.length > 0 || removed.size > 0) {
						kept = 'Kept the tag changes you made while tags were being generated.';
					}
					updated = true;
				}
			}
			if (this.session !== s) return;
			if (!updated) {
				this.setStatus(s, s.summary ? 'ready' : 'recorded');
				this.setProgress(s, '', 0);
				this.refreshViews();
				new Notice(`The model returned no ${piece}. Your current ${piece} ${piece === 'title' ? 'was' : 'were'} kept.`);
				return;
			}
			this.setStatus(s, 'ready');
			// A kept title means nothing changed, so don't claim it did.
			const unchanged = piece === 'title' && kept !== null;
			this.setProgress(s, unchanged ? '' : piece === 'title' ? 'Title updated.' : 'Tags updated.', 100);
			this.refreshViews();
			if (kept) new Notice(kept);
			window.setTimeout(() => this.clearProgressIfIdle(s), 3000);
		} catch (err) {
			if (this.session !== s) return;
			if (controller.signal.aborted) {
				this.finishCancelled(s);
				return;
			}
			this.setStatus(s, s.summary ? 'ready' : 'recorded');
			this.setProgress(s, '', 0);
			this.refreshViews();
			new Notice(`${piece === 'title' ? 'Title' : 'Tag'} generation failed: ${errorMessage(err)}`);
		} finally {
			if (this.activeController === controller) this.activeController = null;
		}
	}

	private async summarizeInternal(s: MeetingSession): Promise<void> {
		// Kept so a cancelled, failed or blank run puts back what was there (maybe hand-edited).
		const previousSummary = s.summary;
		const previousReasoning = s.reasoning;
		// Tags already there are the user's choice. Ones typed during this run are merged.
		const hadTags = s.tags.length > 0;
		let truncated = false;
		const restorePrevious = () => {
			s.summary = previousSummary;
			s.reasoning = previousReasoning;
		};
		s.error = null;
		s.summary = '';
		s.reasoning = '';
		this.setStatus(s, 'summarizing');
		this.setProgress(s, 'Summarizing…', 60);
		s.activeTab = 'summary';
		this.refreshViews();

		// Created before the first await, so Cancel works from the moment it is shown.
		const controller = new AbortController();
		this.activeController = controller;
		try {
			try {
				const contextDocs = await this.readContextDocs(s);
				if (this.session !== s) return;
				const result = await this.ai.summarize(
					{
						transcript: s.transcript,
						memo: s.memo,
						participants: s.participants.join(', '),
						contextDocs,
					},
					{
						signal: controller.signal,
						reasoning: s.reasoningEffort,
						onDelta: s.stream
							? (answer, reasoning) => {
									if (this.session !== s) return;
									s.summary = answer;
									s.reasoning = reasoning;
									this.updateStreamingViews();
							  }
							: undefined,
					}
				);
				if (controller.signal.aborted) throw new DOMException('Request cancelled', 'AbortError');
				if (!result.summary.trim()) throw new Error('The model returned an empty summary.');
				s.summary = result.summary;
				s.reasoning = result.reasoning;
				truncated = !!result.truncated;
			} catch (err) {
				restorePrevious();
				if (this.session !== s) return;
				if (controller.signal.aborted) {
					this.finishCancelled(s);
					return;
				}
				// The reply may be sitting in the thinking, so leave it where it can be read.
				if (err instanceof ThinkingOnlyError) s.reasoning = err.reasoning;
				s.error = errorMessage(err);
				this.setStatus(s, 'error');
				this.setProgress(s, '', 0);
				this.refreshViews();
				new Notice('Summarization failed: ' + s.error);
				return;
			}
			if (this.session !== s) return;
			// Stays until clicked: the end of the meeting may be missing from the summary.
			if (truncated) {
				new Notice(
					'The summary was cut off at the length limit. You can raise the summary length limit in settings, then regenerate.',
					0
				);
			}

			// Title + tags are best-effort; failures here don't block the summary
			// (and a cancel only skips them: the summary is already complete).
			this.setProgress(s, 'Naming & tagging…', 85);
			this.refreshViews();
			const basis = s.summary || s.transcript;

			if (this.settings.generateTitle && !s.title.trim()) {
				try {
					const title = await this.ai.generateTitle(basis, controller.signal, s.reasoningEffort);
					// One typed while we were waiting wins.
					if (!s.title.trim()) s.title = title;
				} catch (err) {
					if (!controller.signal.aborted) console.warn('Scuttlebutt: title generation failed', err);
				}
			}
			if (this.session === s && !controller.signal.aborted && this.settings.generateTags && !hadTags) {
				try {
					const tags = await this.ai.generateTags(s.title, basis, this.getVaultTags(), controller.signal, s.reasoningEffort);
					s.tags = mergeTags(s.tags, tags);
				} catch (err) {
					if (!controller.signal.aborted) console.warn('Scuttlebutt: tag generation failed', err);
				}
			}
			if (this.session !== s) return;

			// Note shape: a single title H1, then the overview, then ## / smaller
			// sections. Uses the generated title (falls back to "Summary").
			s.generatedHeading = s.title.trim() || 'Summary';
			s.summary = structureSummary(s.summary, s.generatedHeading);
			s.generatedSummary = s.summary;

			if (controller.signal.aborted) {
				this.finishCancelled(s);
				return;
			}
			this.setStatus(s, 'ready');
			this.setProgress(s, 'Summary ready. Review and save.', 100);
			this.refreshViews();
			window.setTimeout(() => this.clearProgressIfIdle(s), 4000);
		} finally {
			if (this.activeController === controller) this.activeController = null;
		}
	}

	private clearProgressIfIdle(s: MeetingSession): void {
		if (this.session === s && (s.status === 'ready' || s.status === 'recorded')) {
			this.setProgress(s, '', 0);
			for (const view of this.getViews()) view.clearProgress();
		}
	}

	/** Abort the in-flight transcription/summary request, if any. */
	cancelActive(): void {
		if (!this.activeController) return;
		this.activeController.abort();
		this.setProgress(this.session, 'Cancelling…', this.session.progressPct);
		this.refreshViews();
	}

	/** Reset the UI to a usable state after the user cancels, keeping any existing work. */
	private finishCancelled(s: MeetingSession): void {
		if (this.session !== s) return;
		s.error = null;
		this.setStatus(s, s.summary ? 'ready' : s.audioData ? 'recorded' : 'idle');
		this.setProgress(s, '', 0);
		this.refreshViews();
		new Notice('Cancelled.');
	}

	private async readContextDocs(s: MeetingSession): Promise<{ path: string; content: string }[]> {
		const docs: { path: string; content: string }[] = [];
		for (const path of s.contextFiles) {
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) {
				try {
					docs.push({ path, content: await this.app.vault.cachedRead(file) });
				} catch {
					if (this.session === s) new Notice(`Could not read context file: ${path}`);
				}
			} else if (this.session === s) {
				new Notice(`Context file missing, skipped: ${path}`);
			}
		}
		return docs;
	}

	private getVaultTags(): string[] {
		try {
			// getTags() is an undocumented (but stable) MetadataCache method not in the typings.
			const cache = this.app.metadataCache as unknown as { getTags?: () => Record<string, number> };
			const tags = cache.getTags?.();
			if (!tags) return [];
			return Object.keys(tags)
				.map((t) => t.replace(/^#/, ''))
				.slice(0, 100);
		} catch {
			return [];
		}
	}

	// ---- saving ----------------------------------------------------------

	/** Save as the user asked for it: offers Replace or New when the saved note still exists. */
	requestSaveNote(): void {
		const s = this.session;
		const previous = s.savedNotePath;
		if (!previous || !this.app.vault.getAbstractFileByPath(previous)) {
			void this.saveNote('new');
			return;
		}
		const save = (mode: 'new' | 'replace') => {
			// The answer is about the meeting that was asked about, not a newer one.
			if (this.session === s) void this.saveNote(mode);
		};
		new SaveChoiceModal(
			this.app,
			previous,
			() => save('replace'),
			() => save('new')
		).open();
	}

	async saveNote(mode: 'new' | 'replace' = 'new'): Promise<void> {
		const s = this.session;
		if (!s.summary && !s.transcript) {
			new Notice('Nothing to save yet.');
			return;
		}
		// Includes a save already running, which would otherwise write everything twice.
		if (this.isBusy()) {
			new Notice('Wait for the current step to finish before saving.');
			return;
		}
		// A note saved mid-recording would mark the meeting saved without its audio.
		if (this.isCapturing()) {
			new Notice('Stop the recording before saving.');
			return;
		}
		this.setStatus(s, 'saving');
		this.setProgress(s, 'Saving note…', 90);
		this.refreshViews();

		try {
			let audioLink: string | null = s.audioSourcePath;
			if (this.settings.saveAudio && s.audioData && !s.audioSourcePath) {
				// Reuse the file from an earlier save, even one whose note then failed.
				if (!s.savedAudioPath || !(await this.app.vault.adapter.exists(s.savedAudioPath))) {
					s.savedAudioPath = await this.saveAudioFile(s);
				}
				audioLink = s.savedAudioPath;
			}

			const replacePath = mode === 'replace' ? s.savedNotePath : null;
			const { path: notePath, fingerprint } = await this.writeNote(s, audioLink, replacePath);
			s.savedNotePath = notePath;
			s.savedFingerprint = fingerprint;
			// The meeting is in the vault now, so the recovery copy has done its job.
			if (s.recoveryId && s.audioData) {
				void this.recovery.remove(s.recoveryId);
				s.recoveryId = null;
			}
			this.setStatus(s, 'ready');
			this.setProgress(s, 'Saved ✓', 100);
			this.refreshViews();
			new Notice('Meeting note saved: ' + notePath);

			if (this.settings.autoOpenNote) {
				void this.app.workspace.openLinkText(notePath, '', true);
			}
			window.setTimeout(() => this.clearProgressIfIdle(s), 4000);
		} catch (err) {
			s.error = 'Could not save note: ' + errorMessage(err);
			this.setStatus(s, 'error');
			this.setProgress(s, '', 0);
			this.refreshViews();
			new Notice(s.error);
		}
	}

	private async saveAudioFile(s: MeetingSession): Promise<string> {
		const folder = await this.ensureFolder(this.settings.audioFolder);
		const ext = (s.audioName.split('.').pop() || 'webm').toLowerCase();
		const base = sanitizeFileName(`${todayStamp(new Date())} ${s.title || 'recording'}`);
		const path = await this.uniquePath(folder, base, ext);
		await this.app.vault.createBinary(path, s.audioData!);
		return path;
	}

	private async writeNote(
		s: MeetingSession,
		audioLink: string | null,
		replacePath?: string | null
	): Promise<{ path: string; fingerprint: string }> {
		const folder = await this.ensureFolder(this.settings.notesFolder);

		const now = new Date();
		const title = s.title.trim() || 'Meeting';
		const base = sanitizeFileName(
			applyTemplate(this.settings.filenameTemplate || DEFAULT_FILENAME_TEMPLATE, {
				date: todayStamp(now),
				title,
			})
		);
		const existing = replacePath ? this.app.vault.getAbstractFileByPath(replacePath) : null;
		const path =
			existing instanceof TFile ? existing.path : await this.uniquePath(folder, base, 'md');

		const fm: string[] = ['---'];
		fm.push(`date created: ${yamlString(mmt(now).format(this.settings.dateFormat || DEFAULT_DATE_FORMAT))}`);
		if (s.tags.length > 0) fm.push(`tags: [${s.tags.map(yamlString).join(', ')}]`);
		if (s.participants.length > 0) {
			fm.push(`participants: [${s.participants.map(yamlString).join(', ')}]`);
		}
		fm.push('---', '');

		const parts: string[] = [fm.join('\n')];

		if (audioLink) parts.push(`![[${audioLink}]]`, '');

		this.syncHeading(s);
		parts.push(s.summary.trim() || '*No summary generated.*');

		if (this.settings.includeMemo && s.memo.trim()) {
			parts.push('', calloutBlock('quote', 'Memo', s.memo.trim(), true));
		}
		if (this.settings.includeTranscript && s.transcript.trim()) {
			parts.push('', calloutBlock('note', 'Transcript', s.transcript.trim(), true));
		}

		// Taken in the same tick as the content above, so edits made during the write still
		// count as unsaved.
		const fingerprint = contentFingerprint(s);
		if (existing instanceof TFile) {
			await this.app.vault.modify(existing, parts.join('\n') + '\n');
			return { path: existing.path, fingerprint };
		}
		const file = await this.app.vault.create(path, parts.join('\n') + '\n');
		return { path: file.path, fingerprint };
	}

	/** Bring the generated title heading up to date with the title, unless the user edited it. */
	private syncHeading(s: MeetingSession): void {
		if (s.generatedHeading === null) return;
		const heading = s.title.trim() || 'Summary';
		const next = retitleSummary(s.summary, s.generatedHeading, heading);
		if (next === null) return;
		// Changing the heading for them is not a hand edit.
		if (s.summary === s.generatedSummary) s.generatedSummary = next;
		s.summary = next;
		s.generatedHeading = heading;
	}

	// ---- reset -----------------------------------------------------------

	private resetSession(): void {
		this.stopStatusBarTimer();
		this.replaceSession(newSession(this.settings.sttDiarize, this.settings.reasoningEffort, this.settings.streamSummary));
		this.refreshViews();
	}

	// ---- filesystem helpers ---------------------------------------------

	/**
	 * Create `folder` if needed and return its path as the vault spells it. On a
	 * case-insensitive disk an existing "Notes" also answers to "notes", but the vault only
	 * knows it by its real name.
	 */
	private async ensureFolder(folder: string): Promise<string> {
		const norm = normalizePath(folder);
		if (!norm || norm === '/' || norm === '.') return norm;
		const vault = this.app.vault;
		const spelled = (path: string): string | null => {
			if (vault.getAbstractFileByPath(path)) return path;
			const lower = path.toLowerCase();
			return vault.getAllLoadedFiles().find((f) => f.path.toLowerCase() === lower)?.path ?? null;
		};
		let current = '';
		for (const seg of norm.split('/')) {
			current = current ? `${current}/${seg}` : seg;
			if (vault.getAbstractFileByPath(current)) continue;
			if (await vault.adapter.exists(current)) {
				current = spelled(current) ?? current;
				continue;
			}
			try {
				await vault.createFolder(current);
			} catch (err) {
				// Ignore "already exists" races; rethrow anything else.
				const found = spelled(current);
				if (!found) throw err;
				current = found;
			}
		}
		return current;
	}

	private async uniquePath(folder: string, base: string, ext: string): Promise<string> {
		const dir = normalizePath(folder);
		let candidate = normalizePath(`${dir}/${base}.${ext}`);
		let i = 2;
		// The disk is asked too: it may ignore case where the vault's own lookup does not.
		while (this.app.vault.getAbstractFileByPath(candidate) || (await this.app.vault.adapter.exists(candidate))) {
			candidate = normalizePath(`${dir}/${base} (${i}).${ext}`);
			i++;
		}
		return candidate;
	}

	// ---- status bar ------------------------------------------------------

	private startStatusBarTimer(): void {
		this.updateStatusBar();
		if (this.statusBarTimer !== null) return;
		this.statusBarTimer = window.setInterval(() => this.updateStatusBar(), 1000);
		this.registerInterval(this.statusBarTimer);
	}

	private stopStatusBarTimer(): void {
		if (this.statusBarTimer !== null) {
			window.clearInterval(this.statusBarTimer);
			this.statusBarTimer = null;
		}
		if (this.statusBarEl) this.statusBarEl.addClass('mh-hidden');
	}

	private updateStatusBar(): void {
		if (!this.statusBarEl) return;
		if (this.session.status === 'recording') {
			this.statusBarEl.removeClass('mh-hidden');
			this.statusBarEl.empty();
			this.statusBarEl.createSpan({ cls: 'mh-sb-dot' });
			const t = formatDuration(recordedMs(this.session.activeMs, this.session.segmentStartedAt, Date.now()));
			this.statusBarEl.createSpan({ text: ' ' + t + (this.session.paused ? ' (paused)' : '') });
			this.statusBarEl.onclick = () => this.activateView();
		} else {
			this.statusBarEl.addClass('mh-hidden');
		}
	}
}
