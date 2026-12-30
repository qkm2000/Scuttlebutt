// MediaRecorder writes WebM with no Duration (it can't know it while streaming), so players
// treat a recording as endless and the progress bar sits near the right edge. This writes the
// real length into a finished file. Pure, so it can be unit-tested.
//
// Deliberately strict: anything it does not recognise is handed back untouched, because a
// recording with an odd progress bar is far better than a damaged one.

const EBML = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const SEEK_HEAD = 0x114d9b74;
const SEEK = 0x4dbb;
const SEEK_POSITION = 0x53ac;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const CLUSTER = 0x1f43b675;
const TIMESTAMP = 0xe7;
const POSITION = 0xa7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const CUES = 0x1c53bb6b;
const CUE_POINT = 0xbb;
const CUE_TRACK_POSITIONS = 0xb7;
const CUE_CLUSTER_POSITION = 0xf1;
const VOID = 0xec;
const CRC32 = 0xbf;
// Segment children that need no reading: Tracks, Tags, Chapters, Attachments, Void.
const SKIPPED = [0x1654ae6b, 0x1254c367, 0x1043a770, 0x1941a469, VOID];
// Segment children other than Void: any of these ends a cluster of unknown size.
const ENDS_CLUSTER = [CLUSTER, CUES, SEEK_HEAD, INFO, 0x1654ae6b, 0x1254c367, 0x1043a770, 0x1941a469];
// Cluster children that need no reading: PrevSize, SilentTracks, EncryptedBlock, Void.
const SKIPPED_IN_CLUSTER = [0xab, 0x5854, 0xaf, VOID];

interface Element {
	id: number;
	start: number;
	sizeAt: number;
	body: number; // first byte of the content
	end: number | null; // null when the size is unknown (live streams)
}

/** Where a number that points into the Segment is stored. */
interface Field {
	at: number;
	length: number;
}

function fail(): never {
	throw new Error('unrecognised WebM');
}

/** Number of bytes in the variable-length integer starting with `first`. */
function vintLength(first: number, max: number): number {
	for (let n = 1; n <= max; n++) if (first & (0x100 >> n)) return n;
	return fail();
}

function readUint(data: Uint8Array, at: number, length: number): number {
	let value = 0;
	for (let i = 0; i < length; i++) value = value * 256 + data[at + i];
	return Number.isSafeInteger(value) ? value : fail();
}

function writeUint(data: Uint8Array, at: number, length: number, value: number): void {
	for (let i = length - 1; i >= 0; i--) {
		data[at + i] = value % 256;
		value = Math.floor(value / 256);
	}
	if (value !== 0) fail();
}

/** Read the element header at `at`. The element must fit before `limit`. */
function readElement(data: Uint8Array, at: number, limit: number): Element {
	if (at >= limit) fail();
	const idLength = vintLength(data[at], 4);
	const sizeAt = at + idLength;
	if (sizeAt >= limit) fail();
	const sizeLength = vintLength(data[sizeAt], 8);
	const body = sizeAt + sizeLength;
	if (body > limit) fail();
	const marker = 0x100 >> sizeLength;
	let unknown = (data[sizeAt] & (marker - 1)) === marker - 1;
	let size = data[sizeAt] & (marker - 1);
	for (let i = sizeAt + 1; i < body; i++) {
		unknown = unknown && data[i] === 0xff;
		size = size * 256 + data[i];
	}
	const id = readUint(data, at, idLength);
	if (unknown) return { id, start: at, sizeAt, body, end: null };
	// Past the limit means truncated or corrupt.
	if (!(body + size <= limit)) fail();
	return { id, start: at, sizeAt, body, end: body + size };
}

/**
 * True if the data simply stops partway through the element at `at`. A recording restored
 * after a crash ends like this: MediaRecorder hands over chunks without regard for element
 * boundaries. Only element types that follow one another in a live cluster count, so other
 * damage is still refused.
 */
function isCutOff(data: Uint8Array, at: number): boolean {
	const left = data.length - at;
	const first = data[at];
	if (first === CLUSTER >>> 24) {
		// Only the header can be cut: a live cluster has no size to run past.
		for (let i = 0; i < Math.min(left, 4); i++) {
			if (data[at + i] !== ((CLUSTER >>> (24 - 8 * i)) & 0xff)) return false;
		}
		return left < 5 || left < 4 + vintLength(data[at + 4], 8);
	}
	if (first !== SIMPLE_BLOCK && first !== BLOCK_GROUP && first !== TIMESTAMP) return false;
	if (left < 2) return true;
	const sizeLength = vintLength(data[at + 1], 8);
	if (left < 1 + sizeLength) return true;
	let size = data[at + 1] & ((0x100 >> sizeLength) - 1);
	for (let i = 1; i < sizeLength; i++) size = size * 256 + data[at + 1 + i];
	return size > left - 1 - sizeLength;
}

/** Visit the children of a known-size element. */
function eachChild(data: Uint8Array, parent: Element, visit: (child: Element, end: number) => void): void {
	const limit = parent.end ?? fail();
	for (let at = parent.body; at < limit; ) {
		const child = readElement(data, at, limit);
		const end = child.end ?? fail();
		// A checksum would no longer match once we change something.
		if (child.id === CRC32) fail();
		visit(child, end);
		at = end;
	}
}

/** Timestamp of a block, relative to its cluster. */
function blockTime(data: Uint8Array, block: Element): number {
	const end = block.end ?? fail();
	if (block.body >= end) fail();
	const at = block.body + vintLength(data[block.body], 8); // skip the track number
	if (at + 3 > end) fail(); // two bytes of time and one of flags
	const raw = data[at] * 256 + data[at + 1];
	return raw >= 0x8000 ? raw - 0x10000 : raw;
}

/** Walk one cluster. Returns where it ends and the latest block time in it (-1 if none). */
function readCluster(
	data: Uint8Array,
	cluster: Element,
	limit: number,
	positions: Field[]
): { end: number; last: number } {
	const stop = cluster.end ?? limit;
	let time: number | null = null;
	let latest: number | null = null;
	let at = cluster.body;
	while (at < stop) {
		// Everything before the cut is intact; the leftover bytes are kept as they are.
		if (cluster.end === null && stop === data.length && isCutOff(data, at)) {
			at = stop;
			break;
		}
		const child = readElement(data, at, stop);
		// An unknown-size cluster runs until the next thing that can't be inside it.
		if (cluster.end === null && ENDS_CLUSTER.includes(child.id)) break;
		const end = child.end ?? fail();
		let block: Element | null = null;
		if (child.id === TIMESTAMP) time = readUint(data, child.body, end - child.body);
		else if (child.id === POSITION) positions.push({ at: child.body, length: end - child.body });
		else if (child.id === SIMPLE_BLOCK) block = child;
		else if (child.id === BLOCK_GROUP) {
			eachChild(data, child, (c) => {
				if (c.id === BLOCK) block = c;
			});
		} else if (!SKIPPED_IN_CLUSTER.includes(child.id)) fail();
		if (block) {
			const relative = blockTime(data, block);
			latest = latest === null ? relative : Math.max(latest, relative);
		}
		at = end;
	}
	if (latest === null) return { end: at, last: -1 };
	if (time === null) fail();
	return { end: at, last: time + latest };
}

function patch(data: Uint8Array): Uint8Array | null {
	const header = readElement(data, 0, data.length);
	if (header.id !== EBML || header.end === null) return null;
	const segment = readElement(data, header.end, data.length);
	if (segment.id !== SEGMENT) return null;
	const limit = segment.end ?? data.length;

	let info: Element | null = null;
	let last = -1;
	const positions: Field[] = [];
	for (let at = segment.body; at < limit; ) {
		const el = readElement(data, at, limit);
		if (el.id === CLUSTER) {
			const cluster = readCluster(data, el, limit, positions);
			last = Math.max(last, cluster.last);
			at = cluster.end;
			continue;
		}
		const end = el.end ?? fail();
		if (el.id === INFO) {
			if (info) fail();
			info = el;
		} else if (el.id === SEEK_HEAD) {
			eachChild(data, el, (seek) => {
				if (seek.id !== SEEK) return;
				eachChild(data, seek, (c, cEnd) => {
					if (c.id === SEEK_POSITION) positions.push({ at: c.body, length: cEnd - c.body });
				});
			});
		} else if (el.id === CUES) {
			eachChild(data, el, (point) => {
				if (point.id !== CUE_POINT) return;
				eachChild(data, point, (track) => {
					if (track.id !== CUE_TRACK_POSITIONS) return;
					eachChild(data, track, (c, cEnd) => {
						if (c.id === CUE_CLUSTER_POSITION) positions.push({ at: c.body, length: cEnd - c.body });
					});
				});
			});
		} else if (!SKIPPED.includes(el.id)) fail();
		at = end;
	}
	if (!info || info.end === null || last <= 0) return null;

	// Rebuild Info with every old child except Duration, then the new Duration. Block times
	// and Duration share the file's TimestampScale, so no unit conversion is needed.
	const kept: Uint8Array[] = [];
	eachChild(data, info, (child, end) => {
		if (child.id === TIMESTAMP_SCALE && readUint(data, child.body, end - child.body) === 0) fail();
		if (child.id !== DURATION) kept.push(data.subarray(child.start, end));
	});
	const duration = new Uint8Array(11);
	duration.set([DURATION >> 8, DURATION & 0xff, 0x88]);
	new DataView(duration.buffer).setFloat64(3, last);
	kept.push(duration);

	const size = kept.reduce((n, part) => n + part.length, 0);
	const sizeLength = Math.max(info.body - info.sizeAt, sizeLengthFor(size));
	const idLength = info.sizeAt - info.start;
	const infoLength = idLength + sizeLength + size;
	const delta = infoLength - (info.end - info.start);

	// A known-size Segment grows with it, in a wider size field if need be.
	const oldSegmentSizeLength = segment.body - segment.sizeAt;
	const segmentSize = segment.end === null ? null : segment.end - segment.body + delta;
	const segmentSizeLength =
		segmentSize === null ? oldSegmentSizeLength : Math.max(oldSegmentSizeLength, sizeLengthFor(segmentSize));
	const widened = segmentSizeLength - oldSegmentSizeLength;

	const out = new Uint8Array(data.length + delta + widened);
	out.set(data.subarray(0, segment.sizeAt));
	if (segmentSize === null) out.set(data.subarray(segment.sizeAt, segment.body), segment.sizeAt);
	else writeSize(out, segment.sizeAt, segmentSizeLength, segmentSize);
	out.set(data.subarray(segment.body, info.start), segment.body + widened);

	let at = info.start + widened;
	out.set(data.subarray(info.start, info.sizeAt), at);
	writeSize(out, at + idLength, sizeLength, size);
	at += idLength + sizeLength;
	for (const part of kept) {
		out.set(part, at);
		at += part.length;
	}
	out.set(data.subarray(info.end), at);

	// Positions count from the start of the Segment's content: move those that point past Info.
	for (const field of positions) {
		const value = readUint(data, field.at, field.length);
		if (segment.body + value < info.end) continue;
		const moved = field.at + widened + (field.at >= info.end ? delta : 0);
		writeUint(out, moved, field.length, value + delta); // fails if it no longer fits
	}
	return out;
}

/** Shortest size field for `size`. The all-ones value of each length means "unknown". */
function sizeLengthFor(size: number): number {
	let length = 1;
	while (size >= Math.pow(2, 7 * length) - 1) length++;
	return length;
}

function writeSize(data: Uint8Array, at: number, length: number, size: number): void {
	writeUint(data, at, length, size);
	data[at] |= 0x100 >> length;
}

/**
 * A copy of the recording with its duration filled in, or `data` itself when it is not a
 * WebM file we fully understand. Never throws and never drops audio.
 */
export function withWebmDuration(data: ArrayBuffer): ArrayBuffer {
	try {
		const out = patch(new Uint8Array(data));
		return out ? (out.buffer as ArrayBuffer) : data;
	} catch {
		return data;
	}
}
