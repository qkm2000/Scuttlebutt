import { Notice, Platform } from 'obsidian';
import { errorMessage, formatDuration, recordedMs, todayStamp } from './utils';
import type { MeetingSession } from './types';
import type { StopReason } from './recorder';
import { contentFingerprint, hasText, hasUnsavedWork, sessionText } from './session-guard';
import { RECOVER_COMMAND } from './recovery-flow';
import { withWebmDuration } from './webm';
import type ScuttlebuttPlugin from './main';

const SILENT_SYSTEM_AUDIO =
	'No sound from system audio so far. If others are speaking, check the system audio settings: they may not be recorded.';

/** Recording: start, stop and pause, turning the result into session audio, and the status bar timer. */
export class Capture {
	private statusBarTimer: number | null = null;
	startingRecording = false;
	stopping = false; // a recording is being stopped and turned into session audio
	startingId: string | null = null; // recording whose session isn't in place yet

	constructor(private readonly plugin: ScuttlebuttPlugin) {}

	// ---- recording -------------------------------------------------------

	async toggleRecording(): Promise<void> {
		// isActive covers paused: the hotkey must stop a paused recording too.
		if (this.plugin.recorder.isActive()) {
			await this.stopRecording();
		} else {
			await this.startRecording();
		}
	}

	/** Start a new meeting. Its note goes into `noteFolder`, or the notes folder from the settings. */
	async startRecording(noteFolder: string | null = null): Promise<void> {
		// Synchronous guard: a second call (double-click, ribbon + command) before the first
		// resolves would start a concurrent recorder and orphan the first mic stream.
		if (this.plugin.recorder.isActive() || this.startingRecording) return;
		this.startingRecording = true;
		try {
			if (!(await this.plugin.mayReplaceSession('record'))) {
				await this.plugin.activateView();
				return;
			}
			// The plugin may have been unloaded while the confirmation was open.
			if (this.plugin.unloaded) return;
			const previous = this.plugin.session;
			// What the user has agreed to replace, to notice edits made while the mic opens.
			const agreedContent = contentFingerprint(previous);
			const agreedAudio = previous.audioData;
			const recoveryId = crypto.randomUUID();
			const startedAt = Date.now();
			this.startingId = recoveryId;
			let session: MeetingSession | null = null;
			let result: { systemAudio: boolean; micFallback?: boolean };
			try {
				result = await this.plugin.recorder.start({
					inputDeviceId: this.plugin.settings.inputDeviceId,
					systemAudioDeviceId: this.plugin.settings.systemAudioDeviceId,
					captureSystemAudio: this.plugin.settings.captureSystemAudio,
					onChunk: (chunk) =>
						this.plugin.recovery.append({ id: recoveryId, startedAt, mime: this.plugin.recorder.getMimeType() }, chunk),
					onUnexpectedStop: (blob, reason) => {
						if (session) void this.handleUnexpectedStop(session, blob, reason);
					},
					onSourceLost: (lost, remaining) => {
						const name = lost === 'microphone' ? 'Microphone' : 'System audio';
						const text = `${name} disconnected. Still recording the ${remaining}.`;
						if (session) this.plugin.warn(session, 'record', text);
						else new Notice(text, 10000);
					},
					onSystemSound: (heard) => {
						if (!session) return;
						if (heard) this.plugin.unwarn(session, SILENT_SYSTEM_AUDIO);
						else this.plugin.warn(session, 'record', SILENT_SYSTEM_AUDIO);
					},
				});
			} catch (err) {
				if (this.plugin.unloaded) return;
				// The previous meeting is still in place: nothing was discarded.
				new Notice('Microphone access failed: ' + errorMessage(err));
				return;
			}
			// Unloaded while the permission prompt was open: release the mic, start nothing.
			if (this.plugin.unloaded) {
				this.plugin.recorder.abort();
				return;
			}
			// A run may have started on the previous meeting while the mic was opening, or the
			// user may have typed into it. Not asked about here: that would record behind a modal.
			let blocked: string | null = null;
			if (this.plugin.session !== previous || this.plugin.isBusy() || previous.audioData !== agreedAudio) {
				blocked = 'the current meeting is busy.';
			} else if (contentFingerprint(previous) !== agreedContent && hasUnsavedWork(previous)) {
				blocked =
					'the current meeting was edited while the microphone was opening. Save it, or start again to discard it.';
			}
			if (blocked) {
				this.plugin.recorder.abort();
				void this.plugin.recovery.remove(recoveryId);
				new Notice('Recording not started: ' + blocked, 8000);
				return;
			}
			session = this.plugin.freshSession();
			session.recoveryId = recoveryId;
			session.startedAt = startedAt;
			session.noteFolder = noteFolder;
			session.audioMime = this.plugin.recorder.getMimeType();
			session.segmentStartedAt = Date.now();
			if (result.micFallback) {
				this.plugin.warn(session, 'record', 'The selected microphone was not found. Recording with the default microphone.');
			}
			if ((this.plugin.settings.systemAudioDeviceId || this.plugin.settings.captureSystemAudio) && !result.systemAudio) {
				this.plugin.warn(
					session,
					'record',
					'System audio could not be captured. Recording the microphone only. ' +
						(Platform.isMacOS
							? 'On macOS, install a loopback device (e.g. BlackHole) and pick it as the System audio device in Settings → Capture.'
							: 'Check Settings → Capture.')
				);
			}
			this.plugin.setStatus(session, 'recording');
			this.plugin.replaceSession(session);
			this.startStatusBarTimer();
			await this.plugin.activateView();
			this.plugin.refreshViews();
		} finally {
			this.startingRecording = false;
			this.startingId = null;
		}
	}

	async stopRecording(): Promise<void> {
		if (this.stopping || !this.plugin.recorder.isActive()) return;
		const s = this.plugin.session;
		this.stopping = true;
		try {
			this.bankRecordedTime(s);
			await this.finalizeRecording(s, await this.plugin.recorder.stop());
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
			const cause = {
				error: 'Recording stopped because of a recorder error.',
				'mic-lost': 'Microphone disconnected.',
				'sources-lost': 'All audio sources disconnected.',
			}[reason];
			await this.finalizeRecording(s, blob, `${cause} Nothing was recorded.`);
			// Only claim something was kept when something was.
			if (s.audioData && !this.plugin.unloaded) new Notice(`${cause} The audio recorded so far was kept.`, 10000);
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
			if (this.plugin.unloaded) return;
			new Notice(emptyNotice, 8000);
			// Typed text stays with the record, even without audio.
			if (hasText(sessionText(s))) {
				this.plugin.recoveryFlow.saveDraft(s);
			} else if (s.recoveryId) {
				void this.plugin.recovery.remove(s.recoveryId);
				s.recoveryId = null;
			}
			this.plugin.setStatus(s, 'idle');
			this.plugin.refreshViews();
			return;
		}
		let data: ArrayBuffer;
		try {
			data = withWebmDuration(await blob.arrayBuffer());
		} catch (err) {
			console.warn('Scuttlebutt: could not read the recording', err);
			this.plugin.recoveryFlow.saveDraft(s);
			s.error = await this.unreadableMessage(s);
			this.plugin.setStatus(s, 'error');
			this.plugin.refreshViews();
			if (!this.plugin.unloaded) new Notice(s.error, 0);
			return;
		}
		s.audioData = data;
		s.audioMime = this.plugin.recorder.getMimeType();
		s.audioName = `recording ${todayStamp(new Date(s.startedAt ?? Date.now()))} ${formatDuration(s.elapsedMs)}.webm`;
		s.audioSourcePath = null;
		s.audioRecorded = true;
		this.plugin.setStatus(s, 'recorded');
		this.plugin.refreshViews();
	}

	/** What to say when a finished recording can't be read, going by what is left of it. */
	private async unreadableMessage(s: MeetingSession): Promise<string> {
		const failed = 'The recording could not be read into memory.';
		let chunks = 0;
		try {
			if (s.recoveryId) chunks = (await this.plugin.recovery.load(s.recoveryId)).length;
		} catch {
			return `${failed} Try the command "${RECOVER_COMMAND}".`;
		}
		if (!s.recoveryId || chunks === 0) return `${failed} No recovery copy of it was kept.`;
		if (this.plugin.recovery.unstored(s.recoveryId) > 0) {
			return `${failed} Some of it is only held in memory: run the command "${RECOVER_COMMAND}" before closing Obsidian.`;
		}
		return `${failed} It is safe: bring it back with the command "${RECOVER_COMMAND}".`;
	}

	private processRecording(s: MeetingSession): void {
		if (this.plugin.unloaded) return;
		// Finalizing is over, so buttons disabled for it can come back.
		this.plugin.refreshViews();
		if (this.plugin.session !== s || !s.audioData) return;
		new Notice('Recording saved. Transcribing…');
		// This finishes the recording's own run, so it keeps the options it started with.
		void this.plugin.runPipeline(true);
	}

	togglePause(): void {
		if (!this.plugin.recorder.isActive()) return;
		const now = Date.now();
		if (this.plugin.session.paused) {
			this.plugin.recorder.resume();
			this.plugin.session.segmentStartedAt = now;
			this.plugin.session.paused = false;
		} else {
			this.plugin.recorder.pause();
			if (this.plugin.session.segmentStartedAt !== null) {
				this.plugin.session.activeMs += now - this.plugin.session.segmentStartedAt;
				this.plugin.session.segmentStartedAt = null;
			}
			this.plugin.session.paused = true;
		}
		this.plugin.refreshViews();
	}

	// ---- status bar ------------------------------------------------------

	private startStatusBarTimer(): void {
		this.updateStatusBar();
		if (this.statusBarTimer !== null) return;
		this.statusBarTimer = window.setInterval(() => this.updateStatusBar(), 1000);
		this.plugin.registerInterval(this.statusBarTimer);
	}

	stopStatusBarTimer(): void {
		if (this.statusBarTimer !== null) {
			window.clearInterval(this.statusBarTimer);
			this.statusBarTimer = null;
		}
		if (this.plugin.statusBarEl) this.plugin.statusBarEl.addClass('mh-hidden');
	}

	private updateStatusBar(): void {
		if (!this.plugin.statusBarEl) return;
		if (this.plugin.session.status === 'recording') {
			this.plugin.statusBarEl.removeClass('mh-hidden');
			this.plugin.statusBarEl.empty();
			this.plugin.statusBarEl.createSpan({ cls: 'mh-sb-dot' });
			const t = formatDuration(recordedMs(this.plugin.session.activeMs, this.plugin.session.segmentStartedAt, Date.now()));
			this.plugin.statusBarEl.createSpan({ text: ' ' + t + (this.plugin.session.paused ? ' (paused)' : '') });
		} else {
			this.plugin.statusBarEl.addClass('mh-hidden');
		}
	}
}
