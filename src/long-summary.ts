import { splitText } from './utils';

export interface ContextDoc {
	path: string;
	content: string;
}

/** The request was refused because it holds more text than the model can read. */
export class ContextLengthError extends Error {}

/** What had to give for a meeting to fit the model. */
export interface Fit {
	docs: 'full' | 'shortened' | 'none';
	/** How many parts the transcript was split into, or 0 if it was sent whole. */
	parts: number;
}

interface Steps<R> {
	docs: ContextDoc[];
	/** Write the summary from the transcript, or from the notes taken on its parts. */
	write(text: string, docs: ContextDoc[], fromNotes: boolean): Promise<R>;
	/** Take notes on one part. */
	takeNotes(part: string, index: number, total: number): Promise<string>;
}

/** What is kept of a context note that has to be shortened. */
const SHORT_DOC = 2000;
/** A part this small that is still refused means that splitting will not help. */
export const SMALLEST_PART = 2000;
/** Each round makes notes of the notes before it, so detail is lost. */
const MAX_ROUNDS = 4;

const TOO_LONG = 'This meeting is too long for the summary model, even in parts. Use a model with a larger context.';

/**
 * Summarize `transcript`, asking for no more than the model can read. Everything is sent whole
 * first. Only if that is refused are the context notes cut, then the transcript split. An error
 * in any part ends the run, so a summary never has an unnoticed gap.
 */
export async function summarizeToFit<R>(transcript: string, steps: Steps<R>): Promise<R & Fit> {
	let text = transcript;
	let parts = 0;
	for (let round = 0; ; round++) {
		const done = await writeWithDocs(text, steps, round > 0);
		if (done) return { ...done, parts };
		if (round === MAX_ROUNDS) throw new Error(TOO_LONG);
		const notes = await takeNotesInParts(text, steps);
		// Notes that hardly got shorter will not fit next time either.
		if (notes.length === 0 || notes.join('\n\n').length > text.length * 0.8) throw new Error(TOO_LONG);
		text = notes.join('\n\n');
		parts ||= notes.length;
	}
}

/** Try with the context notes whole, shortened, then left out. Null if none of these fit. */
async function writeWithDocs<R>(text: string, steps: Steps<R>, fromNotes: boolean): Promise<(R & Pick<Fit, 'docs'>) | null> {
	const shortened = steps.docs.map((d) =>
		d.content.length > SHORT_DOC ? { ...d, content: d.content.slice(0, SHORT_DOC) + '\n[shortened]' } : d
	);
	const attempts: [Fit['docs'], ContextDoc[]][] = [['full', steps.docs]];
	if (shortened.some((d, i) => d !== steps.docs[i])) attempts.push(['shortened', shortened]);
	if (steps.docs.length > 0) attempts.push(['none', []]);
	for (const [docs, list] of attempts) {
		try {
			return { ...(await steps.write(text, list, fromNotes)), docs };
		} catch (err) {
			if (!(err instanceof ContextLengthError)) throw err;
		}
	}
	return null;
}

async function takeNotesInParts<R>(text: string, steps: Steps<R>): Promise<string[]> {
	const queue = splitText(text, Math.ceil(text.length / 2));
	const notes: string[] = [];
	while (notes.length < queue.length) {
		const part = queue[notes.length];
		try {
			notes.push(await steps.takeNotes(part, notes.length + 1, queue.length));
		} catch (err) {
			if (!(err instanceof ContextLengthError)) throw err;
			if (part.length <= SMALLEST_PART) throw new Error(TOO_LONG);
			// The rest is most likely too long as well, so split all of it again.
			const rest = queue.splice(notes.length);
			const size = Math.max(SMALLEST_PART, Math.ceil(part.length / 2));
			for (const p of rest) queue.push(...splitText(p, size));
		}
	}
	return notes;
}
