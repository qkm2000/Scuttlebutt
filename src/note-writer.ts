import { Notice, TFile, normalizePath, parseYaml } from 'obsidian';
import {
	applyTemplate,
	audioEmbed,
	calloutBlock,
	errorMessage,
	isRecord,
	retitleSummary,
	sanitizeFileName,
	todayStamp,
	yamlString,
} from './utils';
import { DEFAULT_DATE_FORMAT, DEFAULT_FILENAME_TEMPLATE, MeetingSession, mmt } from './types';
import { canSave, contentFingerprint } from './session-guard';
import { SaveChoiceModal } from './modals';
import type ScuttlebuttPlugin from './main';

const FRONTMATTER = /^---\r?\n([\s\S]*?\r?\n)??---[ \t]*(\r?\n|$)/;

/** Writes a reviewed session into the vault: the note, its audio and its folders. */
export class NoteWriter {
	constructor(private readonly plugin: ScuttlebuttPlugin) {}

	// ---- saving ----------------------------------------------------------

	/** Save as the user asked for it: offers Replace or New when the saved note still exists. */
	requestSaveNote(): void {
		const s = this.plugin.session;
		const previous = s.savedNotePath;
		if (!previous || !this.plugin.app.vault.getAbstractFileByPath(previous)) {
			void this.saveNote('new');
			return;
		}
		const save = (mode: 'new' | 'replace') => {
			// The answer is about the meeting that was asked about, not a newer one.
			if (this.plugin.session === s) void this.saveNote(mode);
		};
		new SaveChoiceModal(
			this.plugin.app,
			previous,
			() => save('replace'),
			() => save('new')
		).open();
	}

	async saveNote(mode: 'new' | 'replace' = 'new'): Promise<void> {
		this.plugin.commitPending();
		const s = this.plugin.session;
		if (!canSave(s)) {
			new Notice('Nothing to save yet.');
			return;
		}
		// Includes a save already running, which would otherwise write everything twice.
		if (this.plugin.isBusy()) {
			new Notice('Wait for the current step to finish before saving.');
			return;
		}
		// A note saved mid-recording would mark the meeting saved without its audio.
		if (this.plugin.isCapturing()) {
			new Notice('Stop the recording before saving.');
			return;
		}
		s.error = null;
		this.plugin.setStatus(s, 'saving');
		this.plugin.setProgress(s, 'Saving note…', 90);
		this.plugin.refreshViews();

		try {
			const audio = s.audioData;
			let savedAnyway = false;
			// Reuse the file from an earlier save, even one whose note then failed.
			if (s.savedAudioPath && !(await this.plugin.app.vault.adapter.exists(s.savedAudioPath))) {
				s.savedAudioPath = null;
			}
			// A file already in the vault is linked, not copied, unless its path can't be embedded.
			const linkable = s.audioSourcePath !== null && audioEmbed(s.audioSourcePath) !== null;
			if (audio && !linkable && !s.savedAudioPath) {
				// Without a transcript the audio is the meeting, and the recovery copy goes below.
				const onlyCopy = s.audioRecorded && (!s.transcript.trim() || s.generatedTranscript === null);
				if (this.plugin.settings.saveAudio || onlyCopy) {
					s.savedAudioPath = await this.saveAudioFile(s, audio);
					savedAnyway = !this.plugin.settings.saveAudio;
				}
			}

			const replacePath = mode === 'replace' ? s.savedNotePath : null;
			const { path: notePath, fingerprint } = await this.writeNote(s, replacePath);
			s.savedNotePath = notePath;
			s.savedFingerprint = fingerprint;
			// The meeting is in the vault now, so the recovery copy has done its job. A session
			// that never got its audio keeps the copy, unless there is no audio in it.
			const id = s.recoveryId;
			if (id && (audio || (await this.plugin.recoveryFlow.holdsNoAudio(id)))) {
				void this.plugin.recovery.remove(id);
				s.recoveryId = null;
			}
			this.plugin.setStatus(s, 'ready');
			this.plugin.setProgress(s, 'Saved ✓', 100);
			this.plugin.refreshViews();
			new Notice(
				'Meeting note saved: ' +
					notePath +
					(savedAnyway
						? '. "Save audio" is off, but the recording was not transcribed, so its audio was saved too.'
						: ''),
				savedAnyway ? 10000 : undefined
			);

			if (this.plugin.settings.autoOpenNote) {
				void this.plugin.app.workspace.openLinkText(notePath, '', true);
			}
			window.setTimeout(() => this.plugin.clearProgressIfIdle(s), 4000);
		} catch (err) {
			s.error = 'Could not save note: ' + errorMessage(err);
			this.plugin.setStatus(s, 'error');
			this.plugin.setProgress(s, '', 0);
			this.plugin.refreshViews();
			new Notice(s.error);
		}
	}

	private async saveAudioFile(s: MeetingSession, data: ArrayBuffer): Promise<string> {
		const folder = await this.ensureFolder(this.plugin.settings.audioFolder);
		const ext = (s.audioName.split('.').pop() || 'webm').toLowerCase();
		const date = todayStamp(new Date(s.startedAt ?? Date.now()));
		const base = sanitizeFileName(`${date} ${s.title || 'recording'}`);
		const path = await this.uniquePath(folder, base, ext);
		await this.plugin.app.vault.createBinary(path, data);
		return path;
	}

	private async writeNote(
		s: MeetingSession,
		replacePath: string | null
	): Promise<{ path: string; fingerprint: string }> {
		const folder = await this.ensureFolder(this.plugin.settings.notesFolder);

		const date = new Date(s.startedAt ?? Date.now());
		const title = s.title.trim() || 'Meeting';
		const base = sanitizeFileName(
			applyTemplate(this.plugin.settings.filenameTemplate || DEFAULT_FILENAME_TEMPLATE, {
				date: todayStamp(date),
				title,
			})
		);
		const existing = replacePath ? this.plugin.app.vault.getAbstractFileByPath(replacePath) : null;
		const path =
			existing instanceof TFile ? existing.path : await this.uniquePath(folder, base, 'md');

		const tags = [...s.tags];
		const participants = [...s.participants];
		const fm: string[] = ['---'];
		fm.push(`date created: ${yamlString(mmt(date).format(this.plugin.settings.dateFormat || DEFAULT_DATE_FORMAT))}`);
		if (tags.length > 0) fm.push(`tags: [${tags.map(yamlString).join(', ')}]`);
		if (participants.length > 0) {
			fm.push(`participants: [${participants.map(yamlString).join(', ')}]`);
		}
		fm.push('---', '');
		const frontmatter = fm.join('\n');

		const parts: string[] = [];
		// Read here, not earlier: the file may have been renamed while the save was running.
		const audioPath = s.savedAudioPath ?? s.audioSourcePath;
		if (audioPath) parts.push(audioEmbed(audioPath) ?? `Audio: \`${audioPath}\``, '');

		this.syncHeading(s);
		parts.push(s.summary.trim() || '*No summary generated.*');

		if (this.plugin.settings.includeMemo && s.memo.trim()) {
			parts.push('', calloutBlock('quote', 'Memo', s.memo.trim(), true));
		}
		if (this.plugin.settings.includeTranscript && s.transcript.trim()) {
			parts.push('', calloutBlock('note', 'Transcript', s.transcript.trim(), true));
		}
		const body = parts.join('\n') + '\n';

		// Taken in the same tick as the content above, so edits made during the write still
		// count as unsaved.
		const fingerprint = contentFingerprint(s);
		if (existing instanceof TFile) {
			await this.replaceNote(existing, frontmatter, body, { tags, participants });
			return { path: existing.path, fingerprint };
		}
		const file = await this.plugin.app.vault.create(path, `${frontmatter}\n${body}`);
		return { path: file.path, fingerprint };
	}

	/**
	 * Rewrite a saved note, keeping its properties (its creation date, anything the user added).
	 * Only the two the sidebar edits are updated.
	 */
	private async replaceNote(
		file: TFile,
		frontmatter: string,
		body: string,
		lists: Record<'tags' | 'participants', string[]>
	): Promise<void> {
		const old = FRONTMATTER.exec(await this.plugin.app.vault.read(file));
		let keep = false;
		if (old) {
			try {
				const parsed: unknown = parseYaml(old[1] ?? '');
				keep = !parsed || isRecord(parsed);
			} catch {
				/* unreadable properties: write fresh ones */
			}
		}
		if (keep) {
			await this.plugin.app.fileManager.processFrontMatter(file, (props: Record<string, unknown>) => {
				for (const [key, list] of Object.entries(lists)) {
					if (list.length > 0) props[key] = list;
					else delete props[key];
				}
			});
		}
		await this.plugin.app.vault.process(file, (data) => {
			const head = (keep ? FRONTMATTER.exec(data)?.[0] : undefined) ?? frontmatter;
			return `${head.replace(/\n?$/, '\n')}\n${body}`;
		});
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

	// ---- filesystem helpers ---------------------------------------------

	/**
	 * Create `folder` if needed and return its path as the vault spells it. On a
	 * case-insensitive disk an existing "Notes" also answers to "notes", but the vault only
	 * knows it by its real name.
	 */
	private async ensureFolder(folder: string): Promise<string> {
		const norm = normalizePath(folder);
		if (!norm || norm === '/' || norm === '.') return norm;
		const vault = this.plugin.app.vault;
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
		while (this.plugin.app.vault.getAbstractFileByPath(candidate) || (await this.plugin.app.vault.adapter.exists(candidate))) {
			candidate = normalizePath(`${dir}/${base} (${i}).${ext}`);
			i++;
		}
		return candidate;
	}
}
