// Decides whether replacing a session would lose work. Pure (type-only imports) so it can be
// unit-tested and so every path that replaces a session asks the same question.
import type { MeetingSession, SessionText } from './types';

/** Everything the user can produce or edit, as one comparable string. */
export function contentFingerprint(s: MeetingSession): string {
	return JSON.stringify([s.summary, s.transcript, s.memo, s.title, s.tags, s.participants]);
}

/** A copy of the session's text, to be stored with its recording. */
export function sessionText(s: SessionText, summary = s.summary): SessionText {
	return {
		transcript: s.transcript,
		memo: s.memo,
		summary,
		title: s.title,
		tags: [...s.tags],
		participants: [...s.participants],
		contextFiles: [...s.contextFiles],
		generatedSummary: s.generatedSummary,
		generatedTranscript: s.generatedTranscript,
		generatedHeading: s.generatedHeading,
		// Missing on recordings stored by an earlier version.
		noteFolder: s.noteFolder ?? null,
	};
}

export function hasText(t: SessionText): boolean {
	return !!(
		t.transcript ||
		t.memo ||
		t.summary ||
		t.title ||
		t.tags.length ||
		t.participants.length ||
		t.contextFiles.length
	);
}

/** Audio recorded here, which exists nowhere else. An imported clip still has its source file. */
function hasRecordedAudio(s: MeetingSession): boolean {
	return s.audioData !== null && s.audioRecorded;
}

/** True when there is something worth writing to a note, even if nothing could be transcribed. */
export function canSave(s: MeetingSession): boolean {
	return !!(s.summary.trim() || s.transcript.trim() || s.memo.trim()) || hasRecordedAudio(s);
}

/** True when the user has typed, generated or loaded anything, so the sidebar must show it. */
export function hasContent(s: MeetingSession): boolean {
	return !!(
		s.audioData ||
		s.summary ||
		s.transcript ||
		s.memo ||
		s.title ||
		s.tags.length ||
		s.participants.length
	);
}

/**
 * True when `s` holds a meeting that is not in a note yet. An imported clip counts from the
 * start, so that whether the user is asked does not depend on how far its run got. Status is
 * deliberately ignored: a failed run or save leaves work just as unsaved.
 */
export function hasUnsavedWork(s: MeetingSession): boolean {
	const typed = s.summary || s.transcript || s.memo || s.title || s.tags.length || s.participants.length;
	if (!typed && !s.audioData) return false;
	return s.savedNotePath === null || s.savedFingerprint !== contentFingerprint(s);
}
