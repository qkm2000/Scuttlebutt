import { Notice } from 'obsidian';
import { errorMessage, formatDuration, todayStamp } from './utils';
import { DEFAULT_DATE_FORMAT, MeetingSession, mmt, newSession, SessionText } from './types';
import { hasText, sessionText } from './session-guard';
import type { StoredRecording } from './recovery';
import { ConfirmModal, RecoveryChoice, RecoveryModal } from './modals';
import { withWebmDuration } from './webm';
import type ScuttlebuttPlugin from './main';

export const RECOVER_COMMAND = 'Recover unsaved recordings';
const RECOVERY_RETRY_MS = 1000;

const NO_TEXT = JSON.stringify(sessionText(newSession()));

/** What happens to recovery copies: keeping typed text with them, offering, restoring and discarding. */
export class RecoveryFlow {
	private recovering = false; // a recovery prompt flow is open
	private drafted = new WeakMap<MeetingSession, string>(); // text last kept with the recording

	constructor(private readonly plugin: ScuttlebuttPlugin) {}

	/** Keep the session's text with its recovery copy, if it has one and the text changed. */
	saveDraft(s: MeetingSession = this.plugin.session): void {
		if (!s.recoveryId || !this.plugin.recovery) return;
		const text = sessionText(s, this.plugin.pipeline.replacing.get(s));
		const json = JSON.stringify(text);
		if (json === (this.drafted.get(s) ?? NO_TEXT)) return;
		this.drafted.set(s, json);
		this.plugin.recovery.saveText({ id: s.recoveryId, startedAt: s.startedAt ?? Date.now(), mime: s.audioMime }, text);
	}

	/** The user agreed to discard `old`, so its recovery copy goes too. */
	async discardCopy(old: MeetingSession): Promise<void> {
		const id = old.recoveryId;
		if (!id) return;
		if (old.audioData || (await this.holdsNoAudio(id))) await this.plugin.recovery.remove(id);
		// The sidebar never had this audio, so nobody has agreed to lose it.
		else this.saveDraft(old);
	}

	// ---- crash recovery --------------------------------------------------

	/** Offer each recording left behind, newest first. */
	async offerRecovery(asked = false): Promise<void> {
		if (this.recovering) {
			if (asked) new Notice('Recovery is already open.');
			return;
		}
		this.recovering = true;
		try {
			const left = await this.listRecordings();
			if (!left) return;
			left.sort((a, b) => b.startedAt - a.startedAt);
			let offered = 0;
			for (const rec of left) {
				if (this.plugin.unloaded) return;
				if (this.isInUse(rec)) continue;
				// Nothing was ever written for it: nothing to restore.
				if (rec.chunks === 0 && !(rec.text && hasText(rec.text))) {
					await this.plugin.recovery.remove(rec.id);
					continue;
				}
				offered++;
				const choice = await this.askRecovery(rec);
				if (this.plugin.unloaded) return;
				if (choice === 'delete' && !this.isInUse(rec)) {
					await this.plugin.recovery.remove(rec.id);
					if (this.plugin.session.recoveryId === rec.id) this.plugin.session.recoveryId = null;
				}
				// The restored meeting is now unsaved work, so the rest wait.
				if (choice === 'restore' && (await this.restoreRecording(rec))) return;
			}
			if (asked && offered === 0) new Notice('There are no unsaved recordings.');
		} finally {
			this.recovering = false;
		}
	}

	private async listRecordings(): Promise<StoredRecording[] | null> {
		try {
			return await this.plugin.recovery.list();
		} catch (err) {
			console.warn('Scuttlebutt: could not check for unsaved recordings', err);
		}
		await new Promise((resolve) => window.setTimeout(resolve, RECOVERY_RETRY_MS));
		if (this.plugin.unloaded) return null;
		try {
			return await this.plugin.recovery.list();
		} catch (err) {
			console.warn('Scuttlebutt: could not check for unsaved recordings', err);
			new Notice(
				`Could not check for unsaved recordings. Try again later with the command "${RECOVER_COMMAND}".`,
				10000
			);
			return null;
		}
	}

	/** True while the recording belongs to what is on screen or being captured. */
	private isInUse(rec: StoredRecording): boolean {
		if (rec.id === this.plugin.capture.startingId) return true;
		// A session that never got its audio doesn't count: recovery is how it gets it.
		const s = this.plugin.session;
		return rec.id === s.recoveryId && (!!s.audioData || this.plugin.isCapturing() || rec.chunks === 0);
	}

	/** Deleting has to be confirmed; saying no brings the prompt back. */
	private async askRecovery(rec: StoredRecording): Promise<RecoveryChoice> {
		const when = mmt(rec.startedAt).format(this.plugin.settings.dateFormat || DEFAULT_DATE_FORMAT);
		// One chunk per second of recording.
		const what = rec.chunks > 0 ? `about ${formatDuration(rec.chunks * 1000)}` : 'notes only, no audio';
		for (;;) {
			const choice = await new Promise<RecoveryChoice>((resolve) => {
				new RecoveryModal(
					this.plugin.app,
					`Unsaved recording from ${when} (${what}). "Later" keeps it for the command "${RECOVER_COMMAND}".`,
					resolve
				).open();
			});
			if (choice !== 'delete') return choice;
			const confirmed = await new Promise<boolean>((resolve) => {
				new ConfirmModal(
					this.plugin.app,
					`Delete the recording from ${when}? This cannot be undone.`,
					'Delete',
					() => resolve(true),
					() => resolve(false)
				).open();
			});
			if (confirmed) return 'delete';
		}
	}

	/** Bring a leftover recording back, ready to transcribe. False if it was not brought back. */
	async restoreRecording(rec: StoredRecording): Promise<boolean> {
		let data: ArrayBuffer;
		try {
			data = await new Blob(await this.plugin.recovery.load(rec.id), { type: rec.mime }).arrayBuffer();
		} catch (err) {
			new Notice('Could not restore the recording: ' + errorMessage(err));
			return false;
		}
		const text: SessionText | null = rec.text && hasText(rec.text) ? sessionText(rec.text) : null;
		if (data.byteLength === 0 && !text) {
			new Notice('Recording was empty.');
			await this.plugin.recovery.remove(rec.id);
			return false;
		}
		// The session that failed to read its own recording gets it back, keeping what was typed.
		const own = this.plugin.session.recoveryId === rec.id;
		if (own ? this.plugin.unloaded || this.plugin.refuseReplace('restore', false) : !(await this.plugin.mayReplaceSession('restore'))) {
			return false;
		}
		const next = own ? this.plugin.session : this.plugin.freshSession();
		if (!own && text) Object.assign(next, text);
		if (!own) next.noteFolder = rec.text?.noteFolder ?? null;
		if (data.byteLength > 0) {
			// The stored chunks stay as captured; only the copy in the session gets a length.
			next.audioData = withWebmDuration(data);
			next.audioMime = rec.mime;
			next.elapsedMs = rec.chunks * 1000;
			next.audioName = `recording ${todayStamp(new Date(rec.startedAt))} ${formatDuration(next.elapsedMs)}.webm`;
			next.audioRecorded = true;
		}
		next.recoveryId = rec.id;
		next.startedAt = rec.startedAt;
		// The vault doesn't have this audio, whatever was saved before.
		next.savedFingerprint = null;
		next.error = null;
		this.plugin.setStatus(next, next.summary ? 'ready' : next.audioData ? 'recorded' : 'idle');
		if (!own) {
			this.drafted.set(next, JSON.stringify(sessionText(next)));
			this.plugin.replaceSession(next);
		}
		await this.plugin.activateView();
		this.plugin.refreshViews();
		return true;
	}

	async holdsNoAudio(id: string): Promise<boolean> {
		try {
			return (await this.plugin.recovery.load(id)).length === 0;
		} catch {
			return false;
		}
	}
}
