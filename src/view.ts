import { Component, ItemView, MarkdownRenderer, Notice, WorkspaceLeaf, setIcon } from 'obsidian';
import { formatDuration, normalizeTag, recordedMs, ReasoningLevel } from './utils';
import { AUDIO_EXTENSIONS, MeetingSession, ReviewTab, VIEW_TYPE_SCUTTLEBUTT, Warning } from './types';
import { FileSuggestModal } from './modals';
import { canSave, hasContent } from './session-guard';
import type ScuttlebuttPlugin from './main';

// Fields that take typed text, whose caret is worth keeping across a render.
const TEXT_FIELDS = ['title', 'participants', 'tags', 'summary', 'transcript', 'memo'];

const REVIEW_TABS: { id: ReviewTab; label: string }[] = [
	{ id: 'summary', label: 'Summary' },
	{ id: 'transcript', label: 'Transcript' },
	{ id: 'memo', label: 'Memo' },
];

// Two views can be open at once (popout windows), so element ids carry a view number.
let viewCount = 0;

export class ScuttlebuttView extends ItemView {
	private readonly uid = `mh-view-${++viewCount}`;
	private timer: number | null = null;
	private timerEl: HTMLElement | null = null;
	private audioUrl: string | null = null;
	private audioUrlFor: ArrayBuffer | null = null;
	// Kept across renders: a new element would stop playback and go back to the start.
	private audioEl: HTMLAudioElement | null = null;
	// Focusable elements of the last render by name, to find the same one in the next.
	private readonly fields = new Map<string, HTMLElement>();
	private warningsOpen = false;
	private renderedSession: MeetingSession | null = null;
	private rendering = false;
	// Where the next render should put focus, when not where it was.
	private focusNext: string | null = null;
	private chipCommits: (() => void)[] = [];
	private addBtn: HTMLButtonElement | null = null;
	private saveBtn: HTMLButtonElement | null = null;
	// Owns the children of the rendered Markdown, so they go when it does.
	private preview: Component | null = null;
	// Stays in the DOM between renders, or screen readers would not announce it.
	private liveEl: HTMLElement | null = null;
	private announced = '';
	private progressEl: HTMLElement | null = null;
	// Kept so a settings change can update the run options without a re-render.
	private runOptionEls: { diarize: HTMLInputElement; stream: HTMLInputElement; thinking: HTMLSelectElement } | null =
		null;
	// Disclosure state, kept across re-renders (both collapsed by default).
	private runOptionsOpen = false;
	private reasoningOpen = false;
	// Live targets for a streaming summary, updated in place without a full re-render.
	private streamSummaryEl: HTMLTextAreaElement | null = null;
	private streamReasoningEl: HTMLElement | null = null;
	// Per-element "follow the stream" flag (true = stick to bottom). A WeakMap keeps
	// this off the DOM nodes and lets it be garbage-collected with them.
	private readonly stick = new WeakMap<HTMLElement, boolean>();

	constructor(leaf: WorkspaceLeaf, private plugin: ScuttlebuttPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_SCUTTLEBUTT;
	}
	getDisplayText(): string {
		return 'Scuttlebutt';
	}
	getIcon(): string {
		return 'mic';
	}

	async onOpen(): Promise<void> {
		this.render();
	}

	async onClose(): Promise<void> {
		this.commitPending();
		this.stopTimer();
		this.rendering = true;
		this.unloadPreview();
		this.revokeAudioUrl();
		this.contentEl.empty();
		this.liveEl = null;
		this.renderedSession = null;
		this.fields.clear();
		this.rendering = false;
	}

	private unloadPreview(): void {
		this.preview?.unload();
		this.preview = null;
	}

	private revokeAudioUrl(): void {
		this.audioEl?.pause();
		this.audioEl = null;
		if (this.audioUrl) {
			URL.revokeObjectURL(this.audioUrl);
			this.audioUrl = null;
		}
		this.audioUrlFor = null;
	}

	private get s(): MeetingSession {
		return this.plugin.session;
	}

	updateTimer(): void {
		if (this.timerEl) {
			this.timerEl.setText(formatDuration(recordedMs(this.s.activeMs, this.s.segmentStartedAt, Date.now())));
		}
	}

	/** Add a participant or tag that was typed but not confirmed with Enter. */
	commitPending(): void {
		for (const commit of this.chipCommits) commit();
	}

	/** True while the user is typing in one of this view's fields. */
	isEditing(): boolean {
		const active = this.contentEl.ownerDocument.activeElement;
		return TEXT_FIELDS.some((key) => {
			const el = this.fields.get(key) as HTMLInputElement | undefined;
			return !!el && el === active && !el.readOnly;
		});
	}

	/** Name a focusable element so that focus can return to it after a render. */
	private keep<T extends HTMLElement>(key: string, el: T): T {
		this.fields.set(key, el);
		return el;
	}

	private startTimer(): void {
		if (this.timer !== null) return;
		this.timer = window.setInterval(() => this.updateTimer(), 1000);
		this.registerInterval(this.timer);
	}

	private stopTimer(): void {
		if (this.timer !== null) {
			window.clearInterval(this.timer);
			this.timer = null;
		}
	}

	// ---- rendering -------------------------------------------------------

	render(): void {
		this.stopTimer();
		const s = this.s;
		const root = this.contentEl;
		// Nothing typed, selected or scrolled may follow from one meeting into another.
		const before = this.renderedSession === s ? this.snapshot() : null;
		if (this.renderedSession !== s) this.warningsOpen = false;
		this.renderedSession = s;

		// Removing the focused field fires blur, which must not count as leaving it.
		this.rendering = true;
		this.unloadPreview();
		// Audio is cached by its data, and released as soon as the session lets go of it.
		if (this.audioUrlFor !== s.audioData) this.revokeAudioUrl();
		const playing = !!this.audioEl && !this.audioEl.paused && !this.audioEl.ended;
		this.timerEl = null;
		this.streamSummaryEl = null;
		this.streamReasoningEl = null;
		this.progressEl = null;
		this.runOptionEls = null;
		this.saveBtn = null;
		this.addBtn = null;
		this.chipCommits = [];
		this.fields.clear();
		root.addClass('mh-root');
		if (this.liveEl?.parentElement === root) {
			for (const child of Array.from(root.children)) if (child !== this.liveEl) child.remove();
		} else {
			root.empty();
			this.liveEl = root.createDiv({ cls: 'mh-sr-only', attr: { role: 'status', 'aria-live': 'polite' } });
			this.announced = '';
		}

		this.renderHeader(root);
		this.renderWarnings(root);
		this.renderCapture(root);

		if (hasContent(s) || s.status !== 'idle') {
			this.renderMeta(root);
			this.renderContext(root);
			this.renderReview(root);
			this.renderActions(root);
		} else {
			this.renderEmpty(root);
		}

		this.renderProgress(root);
		this.announce();
		this.restore(before);
		if (playing && this.audioEl?.paused) void this.audioEl.play().catch(() => {});
		this.focusNext = null;
		this.rendering = false;

		if (s.status === 'recording') this.startTimer();
	}

	/** What a render would lose: focus, caret, scroll positions and unconfirmed chip text. */
	private snapshot() {
		const active = this.contentEl.ownerDocument.activeElement;
		const focus = [...this.fields].find(([, el]) => el === active)?.[0] ?? null;
		const field = focus && TEXT_FIELDS.includes(focus) ? (active as HTMLTextAreaElement) : null;
		const scroll = new Map<string, number>();
		for (const [key, el] of this.fields) scroll.set(key, el.scrollTop);
		// Live streaming boxes, and those of them the user has scrolled up in.
		const live = new Set<string>();
		const detached = new Set<string>();
		for (const [key, el] of [
			['summary', this.streamSummaryEl],
			['reasoning', this.streamReasoningEl],
		] as const) {
			if (!el) continue;
			live.add(key);
			if (this.stick.get(el) === false || this.fromBottom(el) > ScuttlebuttView.STREAM_STICK_PX) {
				detached.add(key);
			}
		}
		return {
			focus,
			caret: field ? ([field.selectionStart, field.selectionEnd] as const) : null,
			paneScroll: this.contentEl.scrollTop,
			scroll,
			live,
			detached,
			chips: ['participants', 'tags'].map(
				(key) => [key, (this.fields.get(key) as HTMLInputElement | undefined)?.value ?? ''] as const
			),
		};
	}

	private restore(before: ReturnType<ScuttlebuttView['snapshot']> | null): void {
		for (const [key, value] of before?.chips ?? []) {
			const input = this.fields.get(key) as HTMLInputElement | undefined;
			if (input && value) input.value = value;
		}
		for (const [key, top] of before?.scroll ?? []) {
			const el = this.fields.get(key);
			if (el) el.scrollTop = top;
		}
		// A live box follows the end of the text, unless the user had scrolled up in it. One that
		// has only just turned live stays where it was, as when a title is being regenerated.
		for (const [key, el] of [
			['summary', this.streamSummaryEl],
			['reasoning', this.streamReasoningEl],
		] as const) {
			if (!el) continue;
			if (before?.detached.has(key)) this.stick.set(el, false);
			else if (before?.live.has(key) || !before?.scroll.has(key)) el.scrollTop = el.scrollHeight;
		}
		this.contentEl.scrollTop = before?.paneScroll ?? 0;

		const key = before?.focus ? (this.focusNext ?? before.focus) : null;
		const target = key ? this.fields.get(key) : undefined;
		if (!target) return;
		target.focus({ preventScroll: true });
		if (key === before?.focus && before?.caret) {
			const [start, end] = before.caret;
			(target as HTMLTextAreaElement).setSelectionRange(start, end);
		}
	}

	/** Tell screen readers about a new status or error, and only a new one. */
	private announce(): void {
		const message = this.s.error ? `Error: ${this.s.error}` : this.statusLabel();
		if (message === this.announced) return;
		this.announced = message;
		this.liveEl?.setText(message);
	}

	private renderHeader(root: HTMLElement): void {
		const header = root.createDiv('mh-header');
		const brand = header.createDiv('mh-brand');
		setIcon(brand.createSpan('mh-brand-icon'), 'mic');
		brand.createSpan({ text: 'Scuttlebutt', cls: 'mh-brand-title' });

		const pill = header.createDiv({ cls: ['mh-pill', `mh-pill-${this.statusTone()}`] });
		pill.createSpan('mh-pill-dot');
		pill.createSpan({ text: this.statusLabel() });
	}

	/** One warning in full, or a line that opens the list of several. */
	private renderWarnings(root: HTMLElement): void {
		const warnings = this.s.warnings;
		if (warnings.length === 0) return;
		const box = root.createDiv('mh-warnings');
		setIcon(box.createSpan('mh-warnings-icon'), 'alert-triangle');
		const body = box.createDiv('mh-warnings-body');
		const describe = (w: Warning) => (w.count > 1 ? `${w.text} (×${w.count})` : w.text);
		if (warnings.length === 1) {
			body.createDiv({ text: describe(warnings[0]) });
		} else {
			const toggle = this.keep(
				'warnings',
				body.createEl('button', {
					cls: 'mh-warnings-toggle',
					text: `${warnings.length} warnings`,
					attr: { 'aria-expanded': String(this.warningsOpen) },
				})
			);
			toggle.onclick = () => {
				this.warningsOpen = !this.warningsOpen;
				this.render();
			};
			if (this.warningsOpen) {
				const list = this.keep('warnings-list', body.createEl('ul', { cls: 'mh-warnings-list' }));
				for (const w of warnings) list.createEl('li', { text: describe(w) });
			}
		}
		const dismiss = box.createEl('button', {
			cls: 'mh-warnings-dismiss',
			text: '×',
			attr: { 'aria-label': 'Dismiss warnings' },
		});
		dismiss.onclick = () => {
			this.s.warnings = [];
			this.render();
		};
	}

	private statusTone(): string {
		if (this.s.paused) return 'paused';
		switch (this.s.status) {
			case 'recording':
				return 'rec';
			case 'transcribing':
			case 'summarizing':
			case 'saving':
				return 'busy';
			case 'ready':
				return 'ok';
			case 'error':
				return 'err';
			default:
				return 'idle';
		}
	}

	private statusLabel(): string {
		if (this.s.paused) return 'Paused';
		switch (this.s.status) {
			case 'recording':
				return 'Recording';
			case 'recorded':
				return 'Recorded';
			case 'transcribing':
				return 'Transcribing';
			case 'summarizing':
				return 'Summarizing';
			case 'ready':
				return 'Ready';
			case 'saving':
				return 'Saving';
			case 'error':
				return 'Error';
			default:
				return 'Idle';
		}
	}

	private renderCapture(root: HTMLElement): void {
		const s = this.s;
		const card = root.createDiv('mh-capture');
		const recording = s.status === 'recording';

		const busy = s.status === 'transcribing' || s.status === 'summarizing' || s.status === 'saving';
		if (recording) {
			const live = card.createDiv({ cls: ['mh-record-live', s.paused ? 'is-paused' : 'is-recording'] });

			const display = live.createDiv('mh-record-display');
			const eq = display.createDiv({ cls: ['mh-eq', s.paused ? 'is-paused' : ''] });
			for (let i = 0; i < 4; i++) eq.createSpan('mh-eq-bar');
			this.timerEl = display.createSpan({
				cls: 'mh-timer',
				text: formatDuration(recordedMs(s.activeMs, s.segmentStartedAt, Date.now())),
			});
			if (s.paused) display.createSpan({ cls: 'mh-timer-note', text: 'paused' });

			const actions = live.createDiv('mh-record-actions');
			const pauseBtn = this.keep('pause', actions.createEl('button', { cls: 'mh-pause-btn' }));
			setIcon(pauseBtn.createSpan('mh-record-icon'), s.paused ? 'play' : 'pause');
			pauseBtn.createSpan({ text: s.paused ? 'Resume' : 'Pause' });
			pauseBtn.disabled = busy;
			pauseBtn.onclick = () => this.plugin.togglePause();

			const stopBtn = this.keep('stop', actions.createEl('button', { cls: 'mh-stop-btn' }));
			setIcon(stopBtn.createSpan('mh-record-icon'), 'square');
			stopBtn.createSpan({ text: 'Stop' });
			stopBtn.disabled = busy;
			stopBtn.onclick = () => this.plugin.stopRecording();
		} else {
			const recordBtn = this.keep('record', card.createEl('button', { cls: 'mh-record-btn' }));
			setIcon(recordBtn.createSpan('mh-record-icon'), 'mic');
			recordBtn.createSpan({ text: 'Start recording', cls: 'mh-record-label' });
			recordBtn.disabled = busy;
			recordBtn.onclick = () => this.plugin.toggleRecording();
		}

		const importRow = card.createDiv('mh-import-row');
		const vaultBtn = this.keep('vault', importRow.createEl('button', { cls: 'mh-ghost-btn' }));
		setIcon(vaultBtn.createSpan('mh-ghost-icon'), 'folder-open');
		vaultBtn.createSpan({ text: 'From vault' });
		vaultBtn.disabled = recording || busy;
		vaultBtn.onclick = () => this.pickAudioFromVault();

		const diskBtn = this.keep('upload', importRow.createEl('button', { cls: 'mh-ghost-btn' }));
		setIcon(diskBtn.createSpan('mh-ghost-icon'), 'upload');
		diskBtn.createSpan({ text: 'Upload' });
		diskBtn.disabled = recording || busy;
		diskBtn.onclick = () => this.uploadAudioFromDisk();

		this.renderRunOptions(card, recording || busy);

		if (s.audioName && s.status !== 'recording') {
			const clip = card.createDiv('mh-clip');
			setIcon(clip.createSpan('mh-clip-icon'), 'audio-file');
			clip.createSpan({ text: s.audioName, cls: 'mh-clip-name' });
			if (s.status === 'recorded' || s.status === 'error') {
				const proc = this.keep('transcribe', clip.createEl('button', { cls: 'mh-clip-action', text: 'Transcribe' }));
				proc.onclick = () => this.plugin.runPipeline();
			}

			if (s.audioData) {
				if (this.audioEl) {
					card.appendChild(this.audioEl);
				} else {
					this.audioEl = card.createEl('audio', { cls: 'mh-audio', attr: { controls: 'true' } });
					this.audioUrl = URL.createObjectURL(new Blob([s.audioData], { type: s.audioMime }));
					this.audioUrlFor = s.audioData;
					this.audioEl.src = this.audioUrl;
				}
				this.keep('audio', this.audioEl);
			}
		}
	}

	/**
	 * Collapsible per-recording run options (speakers · thinking · streaming).
	 * A new session (from "New", a recording, or an import) seeds these from the global
	 * settings; after that they stick until the next "New", so choices made here aren't lost
	 * when a recording starts. The disclosure is collapsed by default.
	 */
	private renderRunOptions(card: HTMLElement, disabled: boolean): void {
		const s = this.s;

		const det = card.createEl('details', { cls: 'mh-runopts' });
		det.open = this.runOptionsOpen;
		det.ontoggle = () => {
			this.runOptionsOpen = det.open;
		};
		const summary = this.keep('runopts', det.createEl('summary', { cls: 'mh-runopts-summary' }));
		setIcon(summary.createSpan('mh-diar-icon'), 'sliders-horizontal');
		summary.createSpan({ text: 'Run options' });

		const bodyEl = det.createDiv('mh-runopts-body');

		// Checkboxes grouped together.
		const checks = bodyEl.createDiv('mh-runopts-group');

		const diarToggle = checks.createEl('label', { cls: 'mh-diar' });
		const diarCb = this.keep('diarize', diarToggle.createEl('input', { attr: { type: 'checkbox' } }));
		diarCb.disabled = disabled;
		setIcon(diarToggle.createSpan('mh-diar-icon'), 'users');
		diarToggle.createSpan({ text: 'Identify speakers' });
		diarCb.onchange = () => {
			s.diarize = diarCb.checked;
			s.chosenOptions.add('diarize');
		};

		const streamToggle = checks.createEl('label', { cls: 'mh-diar' });
		const streamCb = this.keep('stream', streamToggle.createEl('input', { attr: { type: 'checkbox' } }));
		streamCb.disabled = disabled;
		setIcon(streamToggle.createSpan('mh-diar-icon'), 'zap');
		streamToggle.createSpan({ text: 'Stream summary' });
		streamCb.onchange = () => {
			s.stream = streamCb.checked;
			s.chosenOptions.add('stream');
		};

		// Dropdowns grouped together.
		const selects = bodyEl.createDiv('mh-runopts-group');

		const thinkTag = selects.createDiv('mh-diar');
		setIcon(thinkTag.createSpan('mh-diar-icon'), 'brain');
		thinkTag.createSpan({ text: 'Thinking' });
		const thinkSel = this.keep(
			'thinking',
			thinkTag.createEl('select', { cls: 'mh-think-select', attr: { 'aria-label': 'Thinking' } })
		);
		const THINK_OPTIONS: [ReasoningLevel, string][] = [
			['off', 'Off'],
			['low', 'Low'],
			['medium', 'Medium'],
			['high', 'High'],
			['xhigh', 'Extra high'],
			['max', 'Max'],
		];
		for (const [val, label] of THINK_OPTIONS) thinkSel.createEl('option', { value: val, text: label });
		thinkSel.disabled = disabled;
		thinkSel.onchange = () => {
			s.reasoningEffort = thinkSel.value as ReasoningLevel;
			s.chosenOptions.add('reasoningEffort');
		};

		this.runOptionEls = { diarize: diarCb, stream: streamCb, thinking: thinkSel };
		this.updateRunOptions();
	}

	/**
	 * Show the options a run would use. While recording or running, that is the ones it started
	 * with, whatever the settings say now.
	 */
	updateRunOptions(): void {
		const els = this.runOptionEls;
		if (!els) return;
		const s = this.s;
		const fixed =
			this.plugin.isCapturing() ||
			s.status === 'recording' ||
			s.status === 'transcribing' ||
			s.status === 'summarizing';
		els.diarize.checked = fixed ? s.diarize : this.plugin.runOption(s, 'diarize');
		els.stream.checked = fixed ? s.stream : this.plugin.runOption(s, 'stream');
		els.thinking.value = fixed ? s.reasoningEffort : this.plugin.runOption(s, 'reasoningEffort');
	}

	private renderEmpty(root: HTMLElement): void {
		const empty = root.createDiv('mh-empty');
		setIcon(empty.createDiv('mh-empty-icon'), 'sparkles');
		empty.createEl('p', {
			cls: 'mh-empty-text',
			text: 'Record a meeting or import an audio clip. Add any notes as context, and a summary is written for you.',
		});
	}

	/** A × button. */
	private removeButton(
		parent: HTMLElement,
		cls: string,
		label: string,
		key: string,
		onRemove: (fromKeyboard: boolean) => void
	): void {
		const x = this.keep(
			key,
			parent.createEl('button', { cls, text: '×', attr: { type: 'button', 'aria-label': label } })
		);
		// A click with no mouse button behind it (detail 0) came from the keyboard.
		x.onclick = (e: MouseEvent) => onRemove(e.detail === 0);
	}

	/**
	 * The chips of one list, with the box that adds to it. Adding a chip does not re-render,
	 * so the box keeps focus and the next entry can be typed straight away.
	 */
	private renderChips(
		field: HTMLElement,
		s: MeetingSession,
		list: 'participants' | 'tags',
		id: string,
		noun: string,
		placeholder: string,
		prefix: string,
		clean: (value: string) => string
	): void {
		const wrap = field.createDiv('mh-tags');
		const input = this.keep(
			list,
			wrap.createEl('input', { cls: 'mh-tag-input', attr: { type: 'text', id, placeholder } })
		);
		const addChip = (value: string) => {
			const chip = wrap.createSpan('mh-tag');
			wrap.insertBefore(chip, input);
			chip.createSpan({ text: prefix + value });
			this.removeButton(chip, 'mh-tag-x', `Remove ${noun} ${value}`, `${list}:${value}`, (fromKeyboard) => {
				s[list] = s[list].filter((v) => v !== value);
				// From the keyboard, carry on in the box rather than losing focus.
				if (fromKeyboard) this.focusNext = list;
				this.render();
			});
		};
		for (const value of s[list]) addChip(value);

		const commit = () => {
			const value = clean(input.value);
			input.value = '';
			if (!value || s[list].some((v) => v.toLowerCase() === value.toLowerCase())) return;
			s[list].push(value);
			addChip(value);
		};
		this.chipCommits.push(commit);
		input.onkeydown = (e: KeyboardEvent) => {
			// While composing (Chinese, Japanese...) Enter accepts the candidate, not the chip.
			if (e.key !== 'Enter' || e.isComposing) return;
			e.preventDefault();
			commit();
		};
		input.onblur = () => {
			// Not for a render, nor for switching to another window, where the box keeps focus.
			if (this.rendering || input.ownerDocument.activeElement === input) return;
			commit();
		};
	}

	private renderMeta(root: HTMLElement): void {
		const s = this.s;
		const meta = root.createDiv('mh-meta');
		const busy = s.status === 'summarizing' || s.status === 'transcribing' || this.plugin.isCapturing();
		const canGenerate = !!(s.summary || s.transcript);
		const titleId = `${this.uid}-title`;
		const partId = `${this.uid}-participants`;
		const tagsId = `${this.uid}-tags`;

		const titleField = meta.createDiv('mh-field');
		const titleHead = titleField.createDiv('mh-label-row');
		titleHead.createEl('label', { text: 'Title', cls: 'mh-label', attr: { for: titleId } });
		const titleRegen = this.keep(
			'title-regen',
			titleHead.createEl('button', {
				cls: 'mh-icon-btn',
				attr: { 'aria-label': 'Regenerate title', title: 'Regenerate title' },
			})
		);
		setIcon(titleRegen.createSpan(), 'refresh-cw');
		titleRegen.disabled = busy || !canGenerate;
		titleRegen.onclick = () => this.plugin.regenerateTitle();
		const titleInput = this.keep(
			'title',
			titleField.createEl('input', {
				cls: 'mh-input',
				attr: { type: 'text', id: titleId, placeholder: 'Untitled meeting' },
			})
		);
		titleInput.value = s.title;
		titleInput.oninput = () => (s.title = titleInput.value);

		const partField = meta.createDiv('mh-field');
		partField.createEl('label', { text: 'Participants', cls: 'mh-label', attr: { for: partId } });
		this.renderChips(partField, s, 'participants', partId, 'participant', '+ name', '', (v) => v.trim());

		const tagsField = meta.createDiv('mh-field');
		const tagsHead = tagsField.createDiv('mh-label-row');
		tagsHead.createEl('label', { text: 'Tags', cls: 'mh-label', attr: { for: tagsId } });
		const tagsRegen = this.keep(
			'tags-regen',
			tagsHead.createEl('button', {
				cls: 'mh-icon-btn',
				attr: { 'aria-label': 'Regenerate tags', title: 'Regenerate tags' },
			})
		);
		setIcon(tagsRegen.createSpan(), 'refresh-cw');
		tagsRegen.disabled = busy || !canGenerate;
		tagsRegen.onclick = () => this.plugin.regenerateTags();
		this.renderChips(tagsField, s, 'tags', tagsId, 'tag', '+ tag', '#', normalizeTag);
	}

	private renderContext(root: HTMLElement): void {
		const s = this.s;
		const section = root.createDiv('mh-context');
		const head = section.createDiv('mh-section-head');
		head.createSpan({ text: 'Context files', cls: 'mh-section-title' });
		const add = this.keep('context-add', head.createEl('button', { cls: 'mh-mini-btn' }));
		setIcon(add.createSpan(), 'plus');
		add.createSpan({ text: 'Add' });
		add.onclick = () => this.pickContextFile();

		if (s.contextFiles.length === 0) {
			section.createDiv({ cls: 'mh-hint', text: 'Add notes (agenda, prior meetings) to steer the summary.' });
		} else {
			const list = section.createDiv('mh-chip-list');
			for (const path of s.contextFiles) {
				const chip = list.createDiv('mh-chip');
				setIcon(chip.createSpan('mh-chip-icon'), 'file-text');
				chip.createSpan({ text: path.split('/').pop() ?? path, cls: 'mh-chip-name', attr: { title: path } });
				this.removeButton(chip, 'mh-chip-x', `Remove context file ${path}`, `context:${path}`, (fromKeyboard) => {
					s.contextFiles = s.contextFiles.filter((p) => p !== path);
					if (fromKeyboard) this.focusNext = 'context-add';
					this.render();
				});
			}
		}
	}

	private renderReview(root: HTMLElement): void {
		const s = this.s;
		const section = root.createDiv('mh-review');

		const panelId = `${this.uid}-panel`;
		const tabs = section.createDiv({ cls: 'mh-tabs', attr: { role: 'tablist', 'aria-label': 'Review' } });
		const show = (id: ReviewTab) => {
			s.activeTab = id;
			this.render();
		};
		REVIEW_TABS.forEach((t, i) => {
			const active = s.activeTab === t.id;
			const btn = this.keep(
				`tab:${t.id}`,
				tabs.createEl('button', {
					cls: ['mh-tab', active ? 'is-active' : ''],
					text: t.label,
					attr: {
						type: 'button',
						role: 'tab',
						id: `${this.uid}-tab-${t.id}`,
						'aria-selected': String(active),
						'aria-controls': panelId,
						tabindex: active ? '0' : '-1',
					},
				})
			);
			btn.onclick = () => show(t.id);
			btn.onkeydown = (e: KeyboardEvent) => {
				const next = arrowTarget(e.key, i, REVIEW_TABS.length);
				if (next === null) return;
				e.preventDefault();
				this.focusNext = `tab:${REVIEW_TABS[next].id}`;
				show(REVIEW_TABS[next].id);
			};
		});

		const body = section.createDiv({
			cls: 'mh-review-body',
			attr: { role: 'tabpanel', id: panelId, 'aria-labelledby': `${this.uid}-tab-${s.activeTab}` },
		});
		if (s.activeTab === 'summary') this.renderSummaryTab(body);
		else if (s.activeTab === 'transcript') this.renderTranscriptTab(body);
		else this.renderMemoTab(body);
	}

	private renderSummaryTab(body: HTMLElement): void {
		const s = this.s;
		const streaming = s.status === 'summarizing' && s.stream;

		const bar = body.createDiv('mh-tab-bar');
		const regen = this.keep('summarize', bar.createEl('button', { cls: 'mh-mini-btn' }));
		setIcon(regen.createSpan(), 'refresh-cw');
		regen.createSpan({ text: s.summary ? 'Regenerate' : 'Summarize' });
		regen.disabled =
			!s.transcript || s.status === 'summarizing' || s.status === 'transcribing' || this.plugin.isCapturing();
		regen.onclick = () => this.plugin.regenerateSummary();

		// Preview/edit toggle isn't meaningful mid-stream.
		if (s.summary && !streaming) {
			const toggle = this.keep('preview', bar.createEl('button', { cls: 'mh-mini-btn' }));
			setIcon(toggle.createSpan(), s.previewSummary ? 'pencil' : 'eye');
			toggle.createSpan({ text: s.previewSummary ? 'Edit' : 'Preview' });
			toggle.onclick = () => {
				s.previewSummary = !s.previewSummary;
				this.render();
			};
		}

		if (streaming) {
			const area = this.keep(
				'summary',
				body.createEl('textarea', {
					cls: 'mh-textarea',
					attr: { placeholder: 'Summarizing…', 'aria-label': 'Summary' },
				})
			);
			area.readOnly = true;
			area.value = s.summary;
			this.streamSummaryEl = area;
			this.bindStreamScroll(area);
		} else if (s.previewSummary && s.summary) {
			const preview = body.createDiv('mh-markdown');
			this.preview = new Component();
			this.preview.load();
			void MarkdownRenderer.render(this.app, s.summary, preview, '', this.preview);
		} else {
			const area = this.keep(
				'summary',
				body.createEl('textarea', {
					cls: 'mh-textarea',
					attr: { placeholder: 'The summary will appear here after transcription.', 'aria-label': 'Summary' },
				})
			);
			area.value = s.summary;
			area.oninput = () => {
				s.summary = area.value;
				this.updateSaveButton();
			};
			// Whatever is typed now would be replaced by the result.
			area.readOnly = s.status === 'summarizing';
		}

		this.renderReasoning(body, streaming);
	}

	/** Collapsible "Model thinking" section — shown only when there's reasoning to show. */
	private renderReasoning(body: HTMLElement, streaming: boolean): void {
		const s = this.s;
		const show = !!s.reasoning || (streaming && s.reasoningEffort !== 'off');
		if (!show) return;
		const det = body.createEl('details', { cls: 'mh-reasoning' });
		det.open = this.reasoningOpen;
		const summary = this.keep('reasoning-summary', det.createEl('summary', { cls: 'mh-reasoning-summary' }));
		setIcon(summary.createSpan('mh-diar-icon'), 'brain');
		summary.createSpan({ text: 'Model thinking' });
		const content = this.keep('reasoning', det.createEl('pre', { cls: 'mh-reasoning-body' }));
		det.ontoggle = () => {
			this.reasoningOpen = det.open;
			// A closed box cannot be scrolled, so catch up when it opens mid-stream.
			if (det.open && streaming && this.stick.get(content) !== false) content.scrollTop = content.scrollHeight;
		};
		content.setText(s.reasoning || (streaming ? 'Thinking…' : ''));
		if (streaming) this.streamReasoningEl = content;
		this.bindStreamScroll(content);
	}

	/** Update the streaming summary/reasoning in place, without a full re-render. */
	updateStreaming(): void {
		const s = this.s;
		// The live stream targets exist only on the Summary tab. If the user has
		// switched to Transcript/Memo mid-stream, there's nothing to update in place —
		// and calling render() per token (to build a missing reasoning disclosure) would
		// repaint the whole pane on every delta, which reads as flicker. The current
		// summary/reasoning is read from the session when they switch back.
		if (s.activeTab !== 'summary') return;
		if (this.streamSummaryEl) {
			this.writeStreaming(this.streamSummaryEl, s.summary);
		}
		if (s.reasoning) {
			if (!this.streamReasoningEl) {
				// Reasoning started arriving after the first paint — do one full render so the
				// disclosure appears, then subsequent deltas update it in place.
				this.render();
				return;
			}
			this.writeStreaming(this.streamReasoningEl, s.reasoning);
		}
	}

	// How far from the bottom (px) still counts as "following" the stream.
	private static readonly STREAM_STICK_PX = 48;

	/**
	 * Follow the stream only while the user is at the bottom. Whether we're "stuck" is decided
	 * from the ACTUAL scroll position at write time (not just an event flag), so a scroll-up
	 * during fast streaming detaches even if its scroll event hasn't been processed yet — no
	 * tug-of-war with the autoscroll. When detached, the prior position is restored (writing a
	 * textarea's `.value` can itself jump to the bottom).
	 */
	private writeStreaming(el: HTMLTextAreaElement | HTMLElement, text: string): void {
		const dist = this.fromBottom(el);
		let stuck = this.stick.get(el) !== false;
		if (stuck && dist > ScuttlebuttView.STREAM_STICK_PX) {
			stuck = false; // user has scrolled up — stop following
			this.stick.set(el, false);
		}
		const prev = el.scrollTop;
		if (el.tagName === 'TEXTAREA') (el as HTMLTextAreaElement).value = text;
		else el.setText(text);
		el.scrollTop = stuck ? el.scrollHeight : prev;
	}

	private fromBottom(el: HTMLElement): number {
		return el.scrollHeight - el.scrollTop - el.clientHeight;
	}

	/**
	 * Wire a streaming element's stick-to-bottom behaviour: an upward wheel detaches
	 * immediately (any amount); scrolling back to the bottom re-attaches. Starts attached.
	 */
	private bindStreamScroll(el: HTMLElement): void {
		this.stick.set(el, true);
		el.addEventListener('wheel', (e: WheelEvent) => {
			if (e.deltaY < 0) this.stick.set(el, false);
		}, { passive: true });
		el.addEventListener('scroll', () => {
			if (this.fromBottom(el) < 4) this.stick.set(el, true);
		});
	}

	private renderTranscriptTab(body: HTMLElement): void {
		const s = this.s;
		const bar = body.createDiv('mh-tab-bar');
		const retry = this.keep('retranscribe', bar.createEl('button', { cls: 'mh-mini-btn' }));
		setIcon(retry.createSpan(), 'refresh-cw');
		retry.createSpan({ text: 'Re-transcribe' });
		retry.disabled = !s.audioData || s.status === 'transcribing' || s.status === 'summarizing';
		retry.setAttr('title', s.audioData ? 'Transcribe the audio again' : 'No audio available to re-transcribe');
		retry.onclick = () => this.plugin.retranscribe();

		const area = this.keep(
			'transcript',
			body.createEl('textarea', {
				cls: 'mh-textarea',
				attr: { placeholder: 'Transcript will appear here.', 'aria-label': 'Transcript' },
			})
		);
		area.value = s.transcript;
		area.oninput = () => {
			s.transcript = area.value;
			this.updateSaveButton();
		};
		area.readOnly = s.status === 'transcribing';
	}

	private renderMemoTab(body: HTMLElement): void {
		const s = this.s;
		body.createDiv({ cls: 'mh-hint', text: 'Your own notes. Used as context for the summary.' });
		const area = this.keep(
			'memo',
			body.createEl('textarea', {
				cls: 'mh-textarea',
				attr: { placeholder: 'Jot down agenda items or notes…', 'aria-label': 'Memo' },
			})
		);
		area.value = s.memo;
		area.oninput = () => {
			s.memo = area.value;
			this.updateSaveButton();
		};
	}

	private renderActions(root: HTMLElement): void {
		const s = this.s;
		if (s.noteFolder !== null && !s.savedNotePath) {
			root.createDiv({ cls: 'mh-hint', text: `Saves to folder: ${s.noteFolder}` });
		}
		const actions = root.createDiv('mh-actions');

		const save = this.keep('save', actions.createEl('button', { cls: 'mh-primary-btn' }));
		setIcon(save.createSpan(), 'save');
		save.createSpan({ text: s.savedNotePath ? 'Saved ✓  Save again' : 'Save note' });
		this.saveBtn = save;
		save.onclick = () => this.plugin.requestSaveNote();

		const add = this.keep('add', actions.createEl('button', { cls: 'mh-ghost-btn' }));
		setIcon(add.createSpan(), 'file-plus');
		add.createSpan({ text: 'Add to note…' });
		this.addBtn = add;
		add.onclick = () => this.plugin.requestAddToNote();
		this.updateSaveButton();

		const reset = this.keep('new', actions.createEl('button', { cls: 'mh-ghost-btn mh-reset' }));
		setIcon(reset.createSpan(), 'rotate-ccw');
		reset.createSpan({ text: 'New' });
		reset.disabled = s.status === 'recording';
		reset.onclick = () => void this.plugin.requestNewSession();

		if (s.savedNotePath) {
			const open = this.keep('open', actions.createEl('button', { cls: 'mh-ghost-btn' }));
			setIcon(open.createSpan(), 'external-link');
			open.createSpan({ text: 'Open' });
			open.onclick = () => this.app.workspace.openLinkText(s.savedNotePath!, '', false);
		}
	}

	/** Typing can make a meeting worth saving, or not, without a render. */
	private updateSaveButton(): void {
		const disabled = !canSave(this.s) || this.plugin.isBusy();
		if (this.saveBtn) this.saveBtn.disabled = disabled;
		if (this.addBtn) this.addBtn.disabled = disabled;
	}

	private renderProgress(root: HTMLElement): void {
		const s = this.s;
		if (!s.progressLabel && !s.error) return;
		const wrap = root.createDiv('mh-progress');
		this.progressEl = wrap;
		if (s.error) {
			const err = wrap.createDiv('mh-error');
			setIcon(err.createSpan('mh-error-icon'), 'alert-triangle');
			err.createSpan({ text: s.error });
		} else {
			const track = wrap.createDiv('mh-bar-track');
			const fill = track.createDiv('mh-bar-fill');
			fill.style.width = Math.max(4, Math.min(100, s.progressPct)) + '%';
			if (s.progressPct < 100) fill.addClass('is-animated');
			const row = wrap.createDiv('mh-progress-row');
			row.createDiv({ cls: 'mh-progress-label', text: s.progressLabel });
			if (s.status === 'transcribing' || s.status === 'summarizing') {
				const cancel = this.keep('cancel', row.createEl('button', { cls: 'mh-cancel-btn', text: 'Cancel' }));
				// On press, not only on click: a run that moves on in between re-renders the button,
				// and the browser then drops the click. Click still covers the keyboard.
				cancel.onpointerdown = (e: PointerEvent) => {
					if (e.button === 0) this.plugin.cancelActive();
				};
				cancel.onclick = () => this.plugin.cancelActive();
			}
		}
	}

	/**
	 * Take away a finished progress bar without re-rendering, which would move focus, the
	 * caret, scroll positions and audio playback.
	 */
	clearProgress(): void {
		if (this.s.error) return;
		this.progressEl?.remove();
		this.progressEl = null;
	}

	// ---- input handlers --------------------------------------------------

	private pickAudioFromVault(): void {
		const files = this.app.vault
			.getFiles()
			.filter((f) => AUDIO_EXTENSIONS.includes(f.extension.toLowerCase()));
		if (files.length === 0) {
			new Notice('No audio files found in this vault.');
			return;
		}
		new FileSuggestModal(this.app, files, (file) => void this.plugin.importFromVault(file), 'Pick an audio clip…').open();
	}

	private uploadAudioFromDisk(): void {
		const input = createEl('input', { attr: { type: 'file', accept: 'audio/*' } });
		input.onchange = async () => {
			const file = input.files?.[0];
			if (file) await this.plugin.importFromDisk(file);
		};
		input.click();
	}

	private pickContextFile(): void {
		const chosen = new Set(this.s.contextFiles);
		const files = this.app.vault.getMarkdownFiles().filter((f) => !chosen.has(f.path));
		if (files.length === 0) {
			new Notice('No more Markdown files to add.');
			return;
		}
		new FileSuggestModal(
			this.app,
			files,
			(file) => {
				this.s.contextFiles.push(file.path);
				this.render();
			},
			'Add a context note…'
		).open();
	}
}

/** The tab an arrow, Home or End key moves to from tab `i` of `count`, or null for other keys. */
export function arrowTarget(key: string, i: number, count: number): number | null {
	if (key === 'ArrowRight') return (i + 1) % count;
	if (key === 'ArrowLeft') return (i + count - 1) % count;
	if (key === 'Home') return 0;
	if (key === 'End') return count - 1;
	return null;
}
