// Decides whether replacing a session would lose work. Pure (type-only imports) so it can be
// unit-tested and so every path that replaces a session asks the same question.
import type { MeetingSession } from './types';

/** Everything the user can produce or edit, as one comparable string. */
export function contentFingerprint(s: MeetingSession): string {
	return JSON.stringify([s.summary, s.transcript, s.memo, s.title, s.tags, s.participants]);
}

/**
 * True when discarding `s` would destroy something that exists nowhere else. Status is
 * deliberately ignored: a failed run or save leaves work just as unsaved. An imported clip
 * on its own doesn't count, because its source file is still there.
 */
export function hasUnsavedWork(s: MeetingSession): boolean {
	const recorded = s.audioData !== null && s.audioRecorded;
	if (!(s.summary || s.transcript || s.memo || recorded)) return false;
	return s.savedNotePath === null || s.savedFingerprint !== contentFingerprint(s);
}
