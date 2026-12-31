import { MarkdownView, Notice, TFile, normalizePath, parseYaml } from 'obsidian';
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
import { FileSuggestModal, SaveChoiceModal } from './modals';
import type ScuttlebuttPlugin from './main';

const FRONTMATTER = /^---\r?\n([\s\S]*?\r?\n)??---[ \t]*(\r?\n|$)/;

/** A new note, the note saved before, or an existing note to add the meeting to. */
export type SaveTarget = 'new' | 'replace' | TFile;

const holdsOnce = (text: string, part: string): boolean => {
	const at = text.indexOf(part);
	return at >= 0 && at === text.lastIndexOf(part);
};

/** Writes a reviewed session into the vault: the note, its audio and its folders. */
export class NoteWriter {
	constructor(private readonly plugin: ScuttlebuttPlugin) {}

	// ---- saving ----------------------------------------------------------

	/** Save as the user asked for it: when the saved note still exists, asks what to do with it. */
	async requestSaveNote(): Promise<void> {
		const s = this.plugin.session;
		const path = s.savedNotePath;
		const file = path ? this.plugin.app.vault.getAbstractFileByPath(path) : null;
		if (!path || !(file instanceof TFile)) {
			await this.saveNote('new');
			return;
		}
		let message = `A note already exists at "${path}".`;
		let label = 'Replace';
		let target: SaveTarget = 'replace';
		if (s.addedSection !== null) {
			let intact: boolean;
			try {
				await this.flushEditors(file);
				intact = holdsOnce(await this.plugin.app.vault.read(file), s.addedSection);
			} catch (err) {
				new Notice('Could not read the note: ' + errorMessage(err));
				return;
			}
			message = intact
				? `This meeting was added to "${path}". Only its own section is updated.`
				: `This meeting's section in "${path}" was edited or removed, so it won't be changed. Add the meeting to the end again?`;
			label = intact ? 'Update' : 'Add again';
			if (!intact) target = file;
		}
		const save = (choice: SaveTarget) => {
			// The answer is about the meeting that was asked about, not a newer one.
			if (this.plugin.session === s) void this.saveNote(choice);
		};
		new SaveChoiceModal(
			this.plugin.app,
			message,
			label,
			() => save(target),
			() => save('new')
		).open();
	}

	/** Pick a note and add the meeting to the end of it. */
	requestAddToNote(): void {
		const { vault, workspace } = this.plugin.app;
		const s = this.plugin.session;
		const files = vault.getMarkdownFiles();
		if (files.length === 0) {
			new Notice('There are no notes in this vault yet.');
			return;
		}
		// The open note first, then the ones changed last.
		const open = workspace.getActiveFile();
		const rank = (f: TFile) => (f === open ? Infinity : f.stat.mtime);
		files.sort((a, b) => (rank(a) < rank(b) ? 1 : -1));
		new FileSuggestModal(
			this.plugin.app,
			files,
			(file) => {
				if (this.plugin.session !== s) return;
				// Already in that note: adding it again would only repeat it.
				if (file.path === s.savedNotePath) void this.requestSaveNote();
				else void this.saveNote(file);
			},
			'Add this meeting to the end of…'
		).open();
	}

	async saveNote(target: SaveTarget = 'new'): Promise<void> {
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

			const toSection = target instanceof TFile || (target === 'replace' && s.addedSection !== null);
			const { path: notePath, fingerprint, section } = toSection
				? await this.writeSection(s, target)
				: await this.writeNote(s, target === 'replace' ? s.savedNotePath : null);
			s.savedNotePath = notePath;
			s.addedSection = section;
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
				(toSection ? 'Meeting added to: ' : 'Meeting note saved: ') +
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
	): Promise<{ path: string; fingerprint: string; section: null }> {
		const folder = await this.ensureFolder(s.noteFolder ?? this.plugin.settings.notesFolder);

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
		const audio = this.audioLine(s);
		if (audio) parts.push(audio, '');

		this.syncHeading(s);
		parts.push(s.summary.trim() || '*No summary generated.*', ...this.callouts(s));
		const body = parts.join('\n') + '\n';

		// Taken in the same tick as the content above, so edits made during the write still
		// count as unsaved.
		const fingerprint = contentFingerprint(s);
		if (existing instanceof TFile) {
			await this.replaceNote(existing, frontmatter, body, { tags, participants });
			return { path: existing.path, fingerprint, section: null };
		}
		const file = await this.plugin.app.vault.create(path, `${frontmatter}\n${body}`);
		return { path: file.path, fingerprint, section: null };
	}

	/** Add the meeting to the end of an existing note, or update the section added to it before. */
	private async writeSection(
		s: MeetingSession,
		target: SaveTarget
	): Promise<{ path: string; fingerprint: string; section: string }> {
		const { vault } = this.plugin.app;
		const file = target instanceof TFile ? target : vault.getAbstractFileByPath(s.savedNotePath ?? '');
		if (!(file instanceof TFile)) throw new Error('the note is no longer there. Save again to choose another.');
		await this.flushEditors(file);

		this.syncHeading(s);
		const [first, ...rest] = s.summary.trim().split('\n');
		const headed = /^# /.test(first);
		// These are properties in a note of its own. Here the properties belong to the note.
		const date = mmt(new Date(s.startedAt ?? Date.now())).format(this.plugin.settings.dateFormat || DEFAULT_DATE_FORMAT);
		const details = [`**Date:** ${date}`];
		if (s.participants.length > 0) details.push(`**Participants:** ${s.participants.join(', ')}`);
		if (s.tags.length > 0) details.push(s.tags.map((t) => `#${t}`).join(' '));
		const parts = [headed ? first : `# ${s.title.trim() || 'Meeting'}`, '', details.join(' · '), ''];
		const audio = this.audioLine(s);
		if (audio) parts.push(audio, '');
		parts.push((headed ? rest.join('\n') : s.summary).trim() || '*No summary generated.*', ...this.callouts(s));
		const section = parts.join('\n');

		const fingerprint = contentFingerprint(s);
		const old = target instanceof TFile ? null : s.addedSection;
		await vault.process(file, (data) => {
			if (old === null) {
				const gap = data === '' || data.endsWith('\n\n') ? '' : data.endsWith('\n') ? '\n' : '\n\n';
				return `${data}${gap}${section}\n`;
			}
			if (!holdsOnce(data, old)) throw new Error("the meeting's section was just edited. Save again to choose what to do.");
			const at = data.indexOf(old);
			return data.slice(0, at) + section + data.slice(at + old.length);
		});
		return { path: file.path, fingerprint, section };
	}

	/** Write out what was just typed into this note, so that it is not overwritten. */
	private async flushEditors(file: TFile): Promise<void> {
		for (const { view } of this.plugin.app.workspace.getLeavesOfType('markdown')) {
			if (view instanceof MarkdownView && view.file === file) await view.save();
		}
	}

	private audioLine(s: MeetingSession): string | null {
		// Read when writing, not earlier: the file may have been renamed while the save was running.
		const path = s.savedAudioPath ?? s.audioSourcePath;
		return path ? (audioEmbed(path) ?? `Audio: \`${path}\``) : null;
	}

	/** The memo and transcript, as far as the settings include them. */
	private callouts(s: MeetingSession): string[] {
		const parts: string[] = [];
		if (this.plugin.settings.includeMemo && s.memo.trim()) {
			parts.push('', calloutBlock('quote', 'Memo', s.memo.trim(), true));
		}
		if (this.plugin.settings.includeTranscript && s.transcript.trim()) {
			parts.push('', calloutBlock('note', 'Transcript', s.transcript.trim(), true));
		}
		return parts;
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
