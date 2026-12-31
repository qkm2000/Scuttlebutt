import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeRecorder, FakeStream, FakeTrack, media, openView, setup, settle } from './harness';
import { FakeEl, notices, Platform } from './stubs/obsidian';
import { MeetingRecorder } from '../src/recorder';

const texts = (root: FakeEl, cls: string) => root.all((e) => e.cls === cls).map((e) => e.text);

test('a warning is shown once however often it happens, and is gone with the next meeting', async () => {
	const env = await setup();
	const { root } = openView(env);
	const s = env.plugin.session;
	const box = () => root.all((e) => e.cls === 'mh-warnings');
	assert.equal(box().length, 0);

	env.plugin.warn(s, 'record', 'first');
	env.plugin.warn(s, 'record', 'first');
	assert.equal(s.warnings.length, 1);
	assert.ok(box()[0].all((e) => e.text === 'first (×2)').length === 1);

	env.plugin.warn(s, 'summarize', 'second');
	assert.deepEqual(texts(root, 'mh-warnings-toggle'), ['2 warnings']);
	assert.equal(root.all((e) => e.tag === 'li').length, 0);
	const toggle = () => root.all((e) => e.cls === 'mh-warnings-toggle')[0];
	toggle().onclick!();
	assert.equal(toggle().attrs['aria-expanded'], 'true');
	assert.deepEqual(root.all((e) => e.tag === 'li').map((e) => e.text), ['first (×2)', 'second']);

	env.plugin.unwarn(s, 'second');
	assert.equal(texts(root, 'mh-warnings-toggle').length, 0);
	root.all((e) => e.cls === 'mh-warnings-dismiss')[0].onclick!();
	assert.equal(box().length, 0);
	assert.deepEqual(env.plugin.freshSession().warnings, []);
});

test('a new run clears the warnings of its own step only', async () => {
	const env = await setup();
	const s = env.plugin.session;
	s.transcript = 'words';
	s.contextFiles = ['gone.md'];
	env.plugin.warn(s, 'record', 'mic');
	env.plugin.warn(s, 'summarize', 'old');
	for (let i = 0; i < 2; i++) {
		void env.plugin.regenerateSummary();
		await settle();
	}
	const left = s.warnings.map((w) => `${w.text} ${w.count}`);
	assert.deepEqual(left, ['mic 1', 'Context file missing, skipped: gone.md 1']);
});

test('what was cut to fit the model is said', async () => {
	const env = await setup();
	const s = env.plugin.session;
	s.transcript = 'words';
	const run = env.plugin.regenerateSummary();
	await settle();
	env.ai.summaries[0].resolve({ summary: 'done', reasoning: '', docs: 'none', parts: 6 } as never);
	await settle();
	env.ai.titles[0]?.resolve('T');
	await run;
	assert.match(s.warnings[0].text, /in 6 parts/);
	assert.match(s.warnings[1].text, /context notes were left out/);
});

test('system audio that stays silent is reported once, and taken back when it is heard', async () => {
	const { setInterval: realSet, clearInterval: realClear } = window;
	let check: (() => void) | null = null;
	Object.assign(window, { setInterval: (f: () => void) => ((check = f), 1), clearInterval: () => (check = null) });
	const pass = (ms: number) => {
		for (let t = 0; t < ms; t += 250) check?.();
	};
	try {
		const heard: boolean[] = [];
		const start = async () => {
			heard.length = 0;
			const r = new MeetingRecorder();
			await r.start({ captureSystemAudio: false, systemAudioDeviceId: 'loopback', onSystemSound: (h) => heard.push(h) });
			return r;
		};
		media.level = 0;
		let r = await start();
		pass(44_000);
		assert.deepEqual(heard, []);
		// A pause doesn't count as silence.
		r.pause();
		pass(60_000);
		assert.deepEqual(heard, []);
		r.resume();
		pass(120_000);
		assert.deepEqual(heard, [false]);
		media.level = 0.01;
		pass(1000);
		media.level = 0;
		pass(120_000);
		assert.deepEqual(heard, [false, true]);
		r.abort();

		media.level = 0.01;
		r = await start();
		pass(1000);
		media.level = 0;
		pass(120_000);
		assert.deepEqual(heard, []);
		r.abort();
	} finally {
		media.level = 0.5;
		Object.assign(window, { setInterval: realSet, clearInterval: realClear });
	}
});

test("Windows records the computer's sound, unless a system audio device is picked", async () => {
	const devices = navigator.mediaDevices as unknown as { getDisplayMedia?: () => Promise<unknown> };
	const w = window as unknown as { require?: unknown };
	const handlers: unknown[] = [];
	let asked = 0;
	const video = Object.assign(new FakeTrack(), { stopped: false });
	video.stop = () => void (video.stopped = true);
	const sound = new FakeStream([new FakeTrack()]);
	sound.getTracks = () => [...sound.tracks, video];
	w.require = () => ({
		remote: {
			desktopCapturer: { getSources: async () => [{ id: 'screen:1', name: 'Screen 1' }] },
			session: { defaultSession: { setDisplayMediaRequestHandler: (h: unknown) => handlers.push(h) } },
		},
	});
	devices.getDisplayMedia = async () => {
		asked++;
		let answer: unknown;
		(handlers[handlers.length - 1] as (r: unknown, cb: (a: unknown) => void) => void)({}, (a) => (answer = a));
		assert.deepEqual(answer, { video: { id: 'screen:1', name: 'Screen 1' }, audio: 'loopback' });
		return sound;
	};
	Platform.isWin = true;
	try {
		const r = new MeetingRecorder();
		assert.equal((await r.start({ captureSystemAudio: true })).systemAudio, true);
		assert.equal(handlers[handlers.length - 1], null);
		assert.equal(video.stopped, false);
		r.abort();
		assert.equal(video.stopped, true);

		const device = new MeetingRecorder();
		assert.equal((await device.start({ captureSystemAudio: true, systemAudioDeviceId: 'loopback' })).systemAudio, true);
		assert.equal(asked, 1);
		device.abort();

		// A track that is already over is not system audio, and neither is a missing Electron.
		sound.tracks[0].readyState = 'ended';
		video.stopped = false;
		const dead = new MeetingRecorder();
		assert.equal((await dead.start({ captureSystemAudio: true })).systemAudio, false);
		assert.equal(video.stopped, true);
		assert.equal(handlers[handlers.length - 1], null);
		assert.equal(dead.isActive(), true);
		dead.abort();
		delete w.require;
		const none = new MeetingRecorder();
		assert.equal((await none.start({ captureSystemAudio: true })).systemAudio, false);
		none.abort();
	} finally {
		Platform.isWin = false;
		delete w.require;
		delete devices.getDisplayMedia;
	}
});

test('missing system audio is warned about in the sidebar, not only in passing', async () => {
	const env = await setup();
	env.plugin.settings.captureSystemAudio = true;
	await env.plugin.startRecording();
	assert.match(env.plugin.session.warnings[0].text, /microphone only/);
	assert.ok(notices.some((n) => /microphone only/.test(n)));
	assert.equal(FakeRecorder.all[FakeRecorder.all.length - 1].state, 'recording');
	await env.plugin.stopRecording();
});
