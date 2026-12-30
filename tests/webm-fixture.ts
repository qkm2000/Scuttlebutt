// Builds small WebM files element by element, the way MediaRecorder lays them out.

export const ID = {
	ebml: [0x1a, 0x45, 0xdf, 0xa3],
	segment: [0x18, 0x53, 0x80, 0x67],
	seekHead: [0x11, 0x4d, 0x9b, 0x74],
	seek: [0x4d, 0xbb],
	seekId: [0x53, 0xab],
	seekPosition: [0x53, 0xac],
	info: [0x15, 0x49, 0xa9, 0x66],
	scale: [0x2a, 0xd7, 0xb1],
	duration: [0x44, 0x89],
	tracks: [0x16, 0x54, 0xae, 0x6b],
	cluster: [0x1f, 0x43, 0xb6, 0x75],
	timestamp: [0xe7],
	block: [0xa3],
	group: [0xa0],
	inner: [0xa1],
	cues: [0x1c, 0x53, 0xbb, 0x6b],
	cuePoint: [0xbb],
	cueTrack: [0xb7],
	cuePosition: [0xf1],
};

const join = (parts: ArrayLike<number>[]): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
};

/** A known-size element. Sizes below 127 use one byte, larger ones four. */
export function el(id: number[], ...content: ArrayLike<number>[]): Uint8Array<ArrayBuffer> {
	const body = join(content);
	const n = body.length;
	const size = n < 127 ? [0x80 | n] : [0x10, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
	return join([id, size, body]);
}

/** An element of unknown size, as live muxers write Segment and Cluster. */
export const open = (id: number[], ...content: ArrayLike<number>[]) =>
	join([id, [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], ...content]);

export const uint = (value: number, width = 4): number[] =>
	Array.from({ length: width }, (_, i) => Math.floor(value / 256 ** (width - 1 - i)) % 256);

/** Track 1, relative time, flags, then a little "audio". */
export const block = (time: number) => el(ID.block, [0x81, (time >> 8) & 0xff, time & 0xff, 0x80, 1, 2, 3]);

export const header = el(ID.ebml, el([0x42, 0x82], new TextEncoder().encode('webm')));
export const info = el(ID.info, el(ID.scale, uint(1_000_000)));
export const tracks = el(ID.tracks, el([0xae], [0]));

/** Exactly what MediaRecorder produces: unknown sizes and no Duration. Ends at 1020 ms. */
export function webm(): Uint8Array<ArrayBuffer> {
	return join([
		header,
		open(
			ID.segment,
			info,
			tracks,
			open(ID.cluster, el(ID.timestamp, [0]), block(0), block(20)),
			open(ID.cluster, el(ID.timestamp, uint(1000, 2)), block(0), block(20))
		),
	]);
}

export { join };
