import { Notice, TFile } from 'obsidian';
import { errorMessage, mergeTags, sanitizeGenerated, structureSummary } from './utils';
import type { MeetingSession } from './types';
import { HttpError, ThinkingOnlyError } from './ai';
import type { Fit } from './long-summary';
import { ConfirmModal } from './modals';
import type ScuttlebuttPlugin from './main';

/** Statuses that can mean the speaker parameters were the problem. The bundled server answers 500. */
const RETRY_WITHOUT_SPEAKERS = new Set([400, 415, 422, 500, 501]);

/** True when there is text that differs from what was last generated, so someone typed it. */
function isHandEdited(current: string, generated: string | null): boolean {
	return !!current.trim() && current !== generated;
}

/** Transcribes and summarizes a session, and names and tags it. */
export class Pipeline {
	// In-flight transcription/summary request, so the user can cancel it. Each run owns
	// its own AbortController; catch handlers classify a user abort via controller.signal.aborted.
	activeController: AbortController | null = null;
	// The summary a running summarization is replacing, so that a partial one is never kept.
	readonly replacing = new WeakMap<MeetingSession, string>();

	constructor(private readonly plugin: ScuttlebuttPlugin) {}

	/** Fix the options for a run that is starting, so later settings changes don't reach it. */
	private takeRunOptions(s: MeetingSession): void {
		s.diarize = this.plugin.runOption(s, 'diarize');
		s.reasoningEffort = this.plugin.runOption(s, 'reasoningEffort');
		s.stream = this.plugin.runOption(s, 'stream');
	}

	async runPipeline(keepOptions = false): Promise<void> {
		if (this.plugin.isBusy()) {
			new Notice('A transcription or summary is already running.');
			return;
		}
		const s = this.plugin.session;
		if (s.audioData && !(await this.mayRetranscribe(s))) return;
		if (!keepOptions) this.takeRunOptions(s);
		const ok = await this.transcribeStep(s);
		if (!ok || this.plugin.session !== s) return;

		// Summarize (+ title + tags), if enabled and configured. A summary typed or edited by
		// hand is only replaced with the user's say-so. The status stays busy while asking.
		let summarize = !!(this.plugin.settings.autoSummarize && this.plugin.settings.llmEndpoint && this.plugin.settings.llmModel);
		if (summarize && isHandEdited(s.summary, s.generatedSummary)) {
			summarize = await this.confirmReplaceText('summary');
			if (this.plugin.session !== s) return;
		}
		if (summarize) {
			await this.summarizeInternal(s);
		} else {
			this.plugin.setStatus(s, s.summary ? 'ready' : 'recorded');
			this.plugin.setProgress(s, 'Transcript ready. Review, then summarize when ready.', 100);
			this.plugin.showTab(s, 'transcript');
			this.plugin.refreshViews();
			window.setTimeout(() => this.plugin.clearProgressIfIdle(s), 4000);
		}
	}

	/** Re-run transcription on the current audio, leaving any existing summary in place. */
	async retranscribe(): Promise<void> {
		const s = this.plugin.session;
		if (!s.audioData) {
			new Notice('No audio to transcribe.');
			return;
		}
		if (this.plugin.isBusy()) {
			new Notice('A transcription or summary is already running.');
			return;
		}
		if (!(await this.mayRetranscribe(s))) return;
		this.takeRunOptions(s);
		const ok = await this.transcribeStep(s);
		if (!ok || this.plugin.session !== s) return;
		this.plugin.setStatus(s, s.summary ? 'ready' : 'recorded');
		this.plugin.setProgress(s, 'Transcript updated.', 100);
		this.plugin.showTab(s, 'transcript');
		this.plugin.refreshViews();
		window.setTimeout(() => this.plugin.clearProgressIfIdle(s), 4000);
	}

	/**
	 * Ask before a new transcription replaces a hand-edited one. Resolves false if the user
	 * keeps theirs, or things moved on while the question was open.
	 */
	private async mayRetranscribe(s: MeetingSession): Promise<boolean> {
		// Resolves at once when unedited, so nothing can slip in before the run is marked busy.
		if (!isHandEdited(s.transcript, s.generatedTranscript)) return true;
		const agreed = await this.confirmReplaceText('transcript');
		return agreed && this.plugin.session === s && !this.plugin.isBusy();
	}

	/** Dismissing the question in any way keeps the user's text. */
	private confirmReplaceText(what: 'summary' | 'transcript'): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			new ConfirmModal(
				this.plugin.app,
				`You have edited the ${what}. Replace your version with a newly generated one?`,
				'Replace',
				() => resolve(true),
				() => resolve(false)
			).open();
		});
	}

	/** Generating would take the session out of 'recording', so it has to wait. */
	private refuseWhileCapturing(): boolean {
		if (!this.plugin.isCapturing()) return false;
		new Notice('Stop the recording first.');
		return true;
	}

	/**
	 * Transcribe the session's audio into it. Returns false if it failed, was cancelled, or
	 * the session was replaced meanwhile.
	 */
	private async transcribeStep(s: MeetingSession): Promise<boolean> {
		if (this.plugin.unloaded) return false;
		if (!s.audioData) {
			new Notice('No audio to transcribe.');
			return false;
		}
		s.error = null;
		s.warnings = s.warnings.filter((w) => w.step !== 'transcribe');
		this.plugin.setStatus(s, 'transcribing');
		this.plugin.setProgress(s, 'Transcribing audio…', 30);
		this.plugin.refreshViews();
		const name = s.audioName || 'recording.webm';
		const wantSpeakers = s.diarize;
		const controller = new AbortController();
		this.activeController = controller;
		let result: { text: string; hasSpeakers: boolean };
		let fellBack = false;
		try {
			try {
				result = await this.plugin.ai.transcribe(s.audioData, name, s.audioMime, wantSpeakers, controller.signal);
			} catch (diarErr) {
				// Only a server that may have choked on the speaker parameters is worth asking
				// again. Anything else would just fail, or time out, a second time.
				if (controller.signal.aborted || this.plugin.session !== s || !wantSpeakers) throw diarErr;
				if (!(diarErr instanceof HttpError) || !RETRY_WITHOUT_SPEAKERS.has(diarErr.status)) throw diarErr;
				fellBack = true;
				this.plugin.warn(s, 'transcribe', 'Speaker identification failed. Transcribed without speaker labels.');
				this.plugin.setProgress(s, 'Retrying without speaker identification…', 30);
				this.plugin.refreshViews();
				result = await this.plugin.ai.transcribe(s.audioData, name, s.audioMime, false, controller.signal);
			}
		} catch (err) {
			if (this.plugin.unloaded || this.plugin.session !== s) return false;
			if (controller.signal.aborted) {
				this.finishCancelled(s);
				return false;
			}
			s.error = errorMessage(err);
			this.plugin.setStatus(s, 'error');
			this.plugin.setProgress(s, '', 0);
			this.plugin.refreshViews();
			new Notice('Transcription failed: ' + s.error);
			return false;
		} finally {
			if (this.activeController === controller) this.activeController = null;
		}
		if (this.plugin.unloaded || this.plugin.session !== s) return false;
		// The uncancellable fallback request can still answer after a cancel.
		if (controller.signal.aborted) {
			this.finishCancelled(s);
			return false;
		}
		// A blank result must not wipe a transcript the user already has.
		if (!result.text.trim()) {
			s.error = 'Transcription returned no text. The clip may be silent or in an unsupported format.';
			this.plugin.setStatus(s, 'error');
			this.plugin.setProgress(s, '', 0);
			this.plugin.refreshViews();
			return false;
		}
		s.transcript = sanitizeGenerated(result.text);
		s.generatedTranscript = s.transcript;
		this.plugin.recoveryFlow.saveDraft(s);
		// Diarization was requested and the request *succeeded*, but the endpoint gave
		// back no speaker labels — it silently ignored the request. Say so, so a flat
		// transcript doesn't look like the feature is broken. (Skip if we already fell
		// back above, which explained the flat result.)
		if (wantSpeakers && !fellBack && !result.hasSpeakers) {
			this.plugin.warn(s, 'transcribe', 'The server returned no speaker labels. It may not support speaker identification.');
		}
		return true;
	}

	async regenerateSummary(): Promise<void> {
		if (this.refuseWhileCapturing()) return;
		const s = this.plugin.session;
		if (!s.transcript.trim()) {
			new Notice('Nothing to summarize yet.');
			return;
		}
		if (this.plugin.isBusy()) {
			new Notice('A transcription or summary is already running.');
			return;
		}
		if (isHandEdited(s.summary, s.generatedSummary)) {
			if (!(await this.confirmReplaceText('summary'))) return;
			if (this.plugin.session !== s || this.plugin.isBusy() || this.refuseWhileCapturing()) return;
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
		if (this.plugin.unloaded || this.refuseWhileCapturing()) return;
		const s = this.plugin.session;
		const basis = s.summary || s.transcript;
		if (!basis.trim()) {
			new Notice('Summarize or transcribe first.');
			return;
		}
		if (this.plugin.isBusy()) {
			new Notice('Wait for the current step to finish, or cancel it first.');
			return;
		}
		this.takeRunOptions(s);
		// The inputs stay usable during the request, so note what they held when it started.
		const titleBefore = s.title;
		const tagsBefore = [...s.tags];
		const controller = new AbortController();
		this.activeController = controller;
		s.error = null;
		this.plugin.setStatus(s, 'summarizing');
		this.plugin.setProgress(s, piece === 'title' ? 'Naming…' : 'Tagging…', 80);
		this.plugin.refreshViews();
		try {
			// A blank result keeps what is there.
			let updated = false;
			// Set when something the user did during the request was preserved.
			let kept: string | null = null;
			if (piece === 'title') {
				const title = sanitizeGenerated(await this.plugin.ai.generateTitle(basis, controller.signal, s.reasoningEffort));
				if (this.plugin.unloaded) return;
				if (title.trim()) {
					if (s.title === titleBefore) s.title = title;
					else kept = 'Kept the title you typed while a new one was being generated.';
					updated = true;
				}
			} else {
				const tags = (
					await this.plugin.ai.generateTags(s.title, basis, this.getVaultTags(), controller.signal, s.reasoningEffort)
				).map(sanitizeGenerated);
				if (this.plugin.unloaded) return;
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
			if (this.plugin.session !== s) return;
			if (!updated) {
				this.plugin.setStatus(s, s.summary ? 'ready' : 'recorded');
				this.plugin.setProgress(s, '', 0);
				this.plugin.refreshViews();
				new Notice(`The model returned no ${piece}. Your current ${piece} ${piece === 'title' ? 'was' : 'were'} kept.`);
				return;
			}
			this.plugin.setStatus(s, 'ready');
			this.plugin.recoveryFlow.saveDraft(s);
			// A kept title means nothing changed, so don't claim it did.
			const unchanged = piece === 'title' && kept !== null;
			this.plugin.setProgress(s, unchanged ? '' : piece === 'title' ? 'Title updated.' : 'Tags updated.', 100);
			this.plugin.refreshViews();
			if (kept) new Notice(kept);
			window.setTimeout(() => this.plugin.clearProgressIfIdle(s), 3000);
		} catch (err) {
			if (this.plugin.unloaded || this.plugin.session !== s) return;
			if (controller.signal.aborted) {
				this.finishCancelled(s);
				return;
			}
			this.plugin.setStatus(s, s.summary ? 'ready' : 'recorded');
			this.plugin.setProgress(s, '', 0);
			this.plugin.refreshViews();
			new Notice(`${piece === 'title' ? 'Title' : 'Tag'} generation failed: ${errorMessage(err)}`);
		} finally {
			if (this.activeController === controller) this.activeController = null;
		}
	}

	private async summarizeInternal(s: MeetingSession): Promise<void> {
		if (this.plugin.unloaded) return;
		// Kept so a cancelled, failed or blank run puts back what was there (maybe hand-edited).
		const previousSummary = s.summary;
		const previousReasoning = s.reasoning;
		// Tags already there are the user's choice. Ones typed during this run are merged.
		const hadTags = s.tags.length > 0;
		let truncated = false;
		let endedEarly = false;
		let fit: Fit | null = null;
		this.replacing.set(s, previousSummary);
		const restorePrevious = () => {
			s.summary = previousSummary;
			s.reasoning = previousReasoning;
		};
		s.error = null;
		s.warnings = s.warnings.filter((w) => w.step !== 'summarize');
		s.summary = '';
		s.reasoning = '';
		this.plugin.setStatus(s, 'summarizing');
		this.plugin.setProgress(s, 'Summarizing…', 60);
		this.plugin.showTab(s, 'summary');
		this.plugin.refreshViews();

		// Created before the first await, so Cancel works from the moment it is shown.
		const controller = new AbortController();
		this.activeController = controller;
		try {
			try {
				const contextDocs = await this.readContextDocs(s);
				if (this.plugin.unloaded || this.plugin.session !== s) return;
				const result = await this.plugin.ai.summarize(
					{
						transcript: s.transcript,
						memo: s.memo,
						participants: s.participants.join(', '),
						contextDocs,
						date: s.startedAt === null ? undefined : new Date(s.startedAt),
					},
					{
						signal: controller.signal,
						reasoning: s.reasoningEffort,
						onPart: (index, total) => {
							if (this.plugin.unloaded || this.plugin.session !== s || controller.signal.aborted) return;
							this.plugin.setProgress(s, `Summarizing part ${index} of ${total}…`, 60 + Math.round((20 * index) / total));
							this.plugin.refreshViews();
						},
						onDelta: s.stream
							? (answer, reasoning) => {
									if (this.plugin.session !== s) return;
									s.summary = sanitizeGenerated(answer);
									s.reasoning = reasoning;
									this.plugin.updateStreamingViews();
							  }
							: undefined,
					}
				);
				if (controller.signal.aborted) throw new DOMException('Request cancelled', 'AbortError');
				if (!result.summary.trim()) throw new Error('The model returned an empty summary.');
				s.summary = sanitizeGenerated(result.summary);
				s.reasoning = result.reasoning;
				truncated = !!result.truncated;
				endedEarly = !!result.endedEarly;
				fit = result;
			} catch (err) {
				restorePrevious();
				if (this.plugin.unloaded || this.plugin.session !== s) return;
				if (controller.signal.aborted) {
					this.finishCancelled(s);
					return;
				}
				// The reply may be sitting in the thinking, so leave it where it can be read.
				if (err instanceof ThinkingOnlyError) s.reasoning = err.reasoning;
				s.error = errorMessage(err);
				this.plugin.setStatus(s, 'error');
				this.plugin.setProgress(s, '', 0);
				this.plugin.refreshViews();
				new Notice('Summarization failed: ' + s.error);
				return;
			}
			if (this.plugin.unloaded || this.plugin.session !== s) return;
			// The new summary is complete, so it is the one to keep from here on.
			this.replacing.delete(s);
			if (fit) this.warnAboutFit(s, fit);
			if (truncated) {
				this.plugin.warn(
					s,
					'summarize',
					'The summary was cut off at the length limit. You can raise the summary length limit in settings, then regenerate.'
				);
			}
			if (endedEarly) {
				this.plugin.warn(
					s,
					'summarize',
					'The connection closed before the summary was finished, so its end may be missing. Regenerate it to try again.'
				);
			}

			// Title + tags are best-effort; failures here don't block the summary
			// (and a cancel only skips them: the summary is already complete).
			this.plugin.setProgress(s, 'Naming & tagging…', 85);
			this.plugin.refreshViews();
			const basis = s.summary || s.transcript;

			if (this.plugin.settings.generateTitle && !s.title.trim()) {
				try {
					const title = sanitizeGenerated(await this.plugin.ai.generateTitle(basis, controller.signal, s.reasoningEffort));
					// One typed while we were waiting wins.
					if (!s.title.trim()) s.title = title;
				} catch (err) {
					if (!controller.signal.aborted) {
						console.warn('Scuttlebutt: title generation failed', err);
						if (this.plugin.session === s) this.plugin.warn(s, 'summarize', 'No title could be generated.');
					}
				}
			}
			if (this.plugin.session === s && !controller.signal.aborted && this.plugin.settings.generateTags && !hadTags) {
				try {
					const tags = await this.plugin.ai.generateTags(s.title, basis, this.getVaultTags(), controller.signal, s.reasoningEffort);
					s.tags = mergeTags(s.tags, tags.map(sanitizeGenerated));
				} catch (err) {
					if (!controller.signal.aborted) {
						console.warn('Scuttlebutt: tag generation failed', err);
						if (this.plugin.session === s) this.plugin.warn(s, 'summarize', 'No tags could be generated.');
					}
				}
			}
			if (this.plugin.unloaded || this.plugin.session !== s) return;

			// Note shape: a single title H1, then the overview, then ## / smaller
			// sections. Uses the generated title (falls back to "Summary").
			s.generatedHeading = s.title.trim() || 'Summary';
			s.summary = structureSummary(s.summary, s.generatedHeading);
			s.generatedSummary = s.summary;
			this.plugin.recoveryFlow.saveDraft(s);

			if (controller.signal.aborted) {
				this.finishCancelled(s, 'The summary was already finished, so it was kept.');
				return;
			}
			this.plugin.setStatus(s, 'ready');
			this.plugin.setProgress(s, 'Summary ready. Review and save.', 100);
			this.plugin.refreshViews();
			window.setTimeout(() => this.plugin.clearProgressIfIdle(s), 4000);
		} finally {
			this.replacing.delete(s);
			if (this.activeController === controller) this.activeController = null;
		}
	}

	/** Say what was cut for a meeting that was too long for the model. */
	private warnAboutFit(s: MeetingSession, fit: Fit): void {
		if (fit.parts > 0) {
			this.plugin.warn(
				s,
				'summarize',
				`The transcript was too long for the model, so it was summarized in ${fit.parts} parts. Small details may be missing.`
			);
		}
		if (fit.docs === 'shortened') {
			this.plugin.warn(s, 'summarize', 'Only the start of the longer context notes was used, to fit the model.');
		} else if (fit.docs === 'none') {
			this.plugin.warn(s, 'summarize', 'The context notes were left out, to fit the model.');
		}
	}

	/** Abort the in-flight transcription/summary request, if any. */
	cancelActive(): void {
		if (!this.activeController) return;
		this.activeController.abort();
		this.plugin.setProgress(this.plugin.session, 'Cancelling…', this.plugin.session.progressPct);
		this.plugin.refreshViews();
	}

	/** Reset the UI to a usable state after the user cancels, keeping any existing work. */
	private finishCancelled(s: MeetingSession, message = 'Cancelled.'): void {
		if (this.plugin.unloaded || this.plugin.session !== s) return;
		s.error = null;
		this.plugin.setStatus(s, s.summary ? 'ready' : s.audioData ? 'recorded' : 'idle');
		this.plugin.setProgress(s, '', 0);
		this.plugin.refreshViews();
		new Notice(message);
	}

	private async readContextDocs(s: MeetingSession): Promise<{ path: string; content: string }[]> {
		const docs: { path: string; content: string }[] = [];
		for (const path of s.contextFiles) {
			const file = this.plugin.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) {
				try {
					docs.push({ path, content: await this.plugin.app.vault.cachedRead(file) });
				} catch {
					if (this.plugin.session === s) this.plugin.warn(s, 'summarize', `Could not read context file: ${path}`);
				}
			} else if (this.plugin.session === s) {
				this.plugin.warn(s, 'summarize', `Context file missing, skipped: ${path}`);
			}
		}
		return docs;
	}

	private getVaultTags(): string[] {
		try {
			// getTags() is an undocumented (but stable) MetadataCache method not in the typings.
			const cache = this.plugin.app.metadataCache as unknown as { getTags?: () => Record<string, number> };
			const tags = cache.getTags?.();
			if (!tags) return [];
			return Object.keys(tags)
				.map((t) => t.replace(/^#/, ''))
				.slice(0, 100);
		} catch {
			return [];
		}
	}
}
