// Decides whether replacing a session would lose work. Pure (type-only imports) so it can be
// unit-tested and so every path that replaces a session asks the same question.
import type { MeetingSession } from './types';

/** Everything the user can produce or edit, as one comparable string. */
export function contentFingerprint(s: MeetingSession): string {
	return JSON.stringify([s.summary, s.transcript, s.memo, s.title, s.tags, s.participants]);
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
 * True when discarding `s` would destroy something that exists nowhere else. Status is
 * deliberately ignored: a failed run or save leaves work just as unsaved.
 */
export function hasUnsavedWork(s: MeetingSession): boolean {
	const typed = s.summary || s.transcript || s.memo || s.title || s.tags.length || s.participants.length;
	if (!typed && !hasRecordedAudio(s)) return false;
	return s.savedNotePath === null || s.savedFingerprint !== contentFingerprint(s);
}
