import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withWebmDuration } from '../src/webm';
import { block, el, header, ID, info, join, open, tracks, uint, webm } from './webm-fixture';

const patch = (data: Uint8Array<ArrayBuffer>) => new Uint8Array(withWebmDuration(data.slice().buffer));

function indexOf(data: Uint8Array, part: ArrayLike<number>, from = 0): number {
	for (let i = from; i + part.length <= data.length; i++) {
		let j = 0;
		while (j < part.length && data[i + j] === part[j]) j++;
		if (j === part.length) return i;
	}
	return -1;
}

/** The float64 Duration stored in the file. */
function duration(data: Uint8Array): number {
	const at = indexOf(data, [...ID.duration, 0x88]);
	assert.ok(at >= 0, 'no Duration');
	return new DataView(data.buffer, data.byteOffset + at + 3, 8).getFloat64(0);
}

// Makes the Segment big enough for a four-byte size field.
const padding = el([0xec], new Uint8Array(200));
const audio = (data: Uint8Array) => data.subarray(indexOf(data, ID.cluster));
const clusters = [el(ID.cluster, el(ID.timestamp, [0]), block(0)), el(ID.cluster, el(ID.timestamp, uint(5000, 2)), block(40))];

test('a live recording gets its duration from the last block', () => {
	const input = webm();
	const out = patch(input);
	assert.equal(duration(out), 1020);
	assert.equal(out.length, input.length + 11);
	assert.deepEqual(audio(out), audio(input));
	// Info's size covers the new element, so Tracks follows it directly.
	const at = indexOf(out, ID.info);
	assert.equal(indexOf(out, ID.tracks), at + 5 + (out[at + 4] & 0x7f));
	// Running it again changes nothing.
	assert.deepEqual(patch(out), out);
});

test('known-size elements, and the Segment size, are kept consistent', () => {
	const input = join([header, el(ID.segment, info, tracks, ...clusters, padding)]);
	const out = patch(input);
	assert.equal(duration(out), 5040);
	const at = header.length + 4;
	assert.equal(out[at], 0x10); // four-byte size field
	const size = (out[at + 1] << 16) | (out[at + 2] << 8) | out[at + 3];
	assert.equal(size, out.length - at - 4);
});

test('a Segment size field that is too narrow is widened', () => {
	// 120 bytes of content fits one size byte; 131 does not.
	const content = join([info, el(ID.cluster, el(ID.timestamp, [9]), block(1))]);
	const padded = join([content, el([0xec], new Uint8Array(118 - content.length))]);
	const out = patch(join([header, el(ID.segment, padded)]));
	assert.equal(duration(out), 10);
	assert.equal(out[header.length + 4], 0x40);
	assert.equal(((out[header.length + 4] & 0x3f) << 8) | out[header.length + 5], padded.length + 11);
});

test('an existing Duration is replaced, whatever its width', () => {
	const stale = new Uint8Array(8);
	new DataView(stale.buffer).setFloat64(0, 1);
	for (const old of [stale, new Uint8Array(4)]) {
		const withOld = el(ID.info, el(ID.duration, old), el(ID.scale, uint(1_000_000)));
		const out = patch(join([header, open(ID.segment, withOld, ...clusters)]));
		assert.equal(duration(out), 5040);
		assert.equal(indexOf(out, ID.duration, indexOf(out, ID.duration) + 1), -1);
	}
});

test('duration stays in the file time units when the scale is not the default', () => {
	const coarse = el(ID.info, el(ID.scale, uint(100_000_000)));
	const out = patch(join([header, open(ID.segment, coarse, ...clusters)]));
	assert.equal(duration(out), 5040);
});

test('block groups and negative relative times are read', () => {
	const group = el(ID.group, el(ID.inner, [0x81, 0xff, 0xf6, 0x00, 1]));
	const out = patch(join([header, open(ID.segment, info, open(ID.cluster, el(ID.timestamp, uint(100, 2)), group))]));
	assert.equal(duration(out), 90);
});

test('SeekHead and Cues positions move with the bytes they point at', () => {
	const seek = (position: number) =>
		el(ID.seekHead, el(ID.seek, el(ID.seekId, ID.cluster), el(ID.seekPosition, uint(position))));
	const cues = (position: number) => el(ID.cues, el(ID.cuePoint, el(ID.cueTrack, el(ID.cuePosition, uint(position)))));
	const clusterAt = seek(0).length + info.length + tracks.length;
	const input = join([header, el(ID.segment, seek(clusterAt), info, tracks, ...clusters, cues(clusterAt), padding)]);
	const out = patch(input);
	const segmentBody = header.length + 8; // id and four-byte size
	const moved = indexOf(out, ID.cluster, indexOf(out, ID.tracks)) - segmentBody;
	assert.equal(moved, clusterAt + 11);
	assert.ok(indexOf(out, [...ID.seekPosition, 0x84, ...uint(moved)]) >= 0);
	assert.ok(indexOf(out, [...ID.cuePosition, 0x84, ...uint(moved)]) >= 0);
});

test('anything not understood comes back as the very same buffer', () => {
	const whole = webm();
	const cases: Record<string, Uint8Array<ArrayBuffer>> = {
		empty: new Uint8Array(),
		ogg: new TextEncoder().encode('OggS not a webm file at all'),
		'cut inside a size': whole.subarray(0, header.length + 6).slice(),
		'no clusters': join([header, open(ID.segment, info, tracks)]),
		'no info': join([header, open(ID.segment, ...clusters)]),
		'no timestamp': join([header, open(ID.segment, info, open(ID.cluster, block(5)))]),
		'unknown element': join([header, open(ID.segment, info, ...clusters, el([0x81], [1]))]),
		'zeros after': join([whole, new Uint8Array(64)]),
		'a second file': join([whole, whole]),
	};
	for (const [name, data] of Object.entries(cases)) {
		const buffer = data.slice().buffer;
		assert.equal(withWebmDuration(buffer), buffer, name);
	}
});

test('a recording cut off anywhere keeps its bytes and gets the length of what is intact', () => {
	const whole = webm();
	const text = (d: Uint8Array) => Buffer.from(d).toString('latin1');
	// End offsets of the blocks at 20, 1000 and 1020 ms, found by looking for each block.
	const ends = [20, 1000, 1020].map((_, i) => {
		let at = -1;
		for (let n = 0; n <= i + 1; n++) at = text(whole).indexOf(text(block(n % 2 ? 20 : 0)), at + 1);
		return at + block(0).length;
	});
	assert.equal(ends[2], whole.length);
	for (let cut = ends[0]; cut <= whole.length; cut++) {
		const data = whole.slice(0, cut);
		const out = new Uint8Array(withWebmDuration(data.buffer));
		const at = text(out).indexOf('\x44\x89\x88');
		assert.ok(at > 0, `no duration when cut at ${cut}`);
		const expected = cut >= ends[2] ? 1020 : cut >= ends[1] ? 1000 : 20;
		assert.equal(new DataView(out.buffer).getFloat64(at + 3), expected, `cut at ${cut}`);
		// Everything after Info, including the partial tail, is untouched.
		const tail = text(data).indexOf(text(tracks));
		assert.ok(text(out).endsWith(text(data).slice(tail)), `bytes changed when cut at ${cut}`);
	}
});

test('random damage never throws or shortens the file', () => {
	const input = webm();
	let seed = 1;
	const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
	for (let i = 0; i < 5000; i++) {
		const data = input.slice();
		for (let j = 0; j <= random(3); j++) data[random(data.length)] = random(256);
		const out = withWebmDuration(data.buffer);
		assert.ok(out.byteLength >= data.length);
	}
});

test('three hours of 20 ms blocks are walked quickly', () => {
	const one = block(0);
	const second = join(Array.from({ length: 50 }, () => one));
	const parts = Array.from({ length: 3 * 3600 }, (_, i) => open(ID.cluster, el(ID.timestamp, uint(i * 1000)), second));
	const input = join([header, open(ID.segment, info, ...parts)]);
	const started = Date.now();
	const out = patch(input);
	assert.equal(out.length, input.length + 11);
	assert.ok(Date.now() - started < 2000);
});
