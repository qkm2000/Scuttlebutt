// Paths a user relies on that nothing else covers: the update check, context notes, screen share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeStream, FakeTrack, reviewed, settle, setup } from './harness';
import { http, notices } from './stubs/obsidian';
import { MeetingRecorder } from '../src/recorder';

test('the update check runs at most once a day, stays quiet on failure, and can be turned off', async () => {
	const { plugin } = await setup();
	let requests = 0;
	http.handler = async () => {
		requests++;
		throw new Error('offline');
	};
	notices.length = 0;
	await plugin.maybeCheckForUpdate();
	await plugin.maybeCheckForUpdate();
	assert.equal(requests, 1);
	assert.deepEqual(notices, []);
	plugin.settings.lastUpdateCheck = 0;
	plugin.settings.updateCheckEnabled = false;
	await plugin.maybeCheckForUpdate();
	assert.equal(requests, 1);
});

test('chosen context notes reach the summary request, and a missing one is named', async () => {
	const env = await setup();
	const s = reviewed(env);
	await env.vault.create('agenda.md', 'Discuss the launch');
	s.contextFiles = ['agenda.md', 'gone.md'];
	let docs: unknown;
	const summarize = env.ai.summarize.bind(env.ai);
	env.ai.summarize = (input, opts) => {
		docs = (input as unknown as { contextDocs: unknown }).contextDocs;
		return summarize(input, opts);
	};
	void env.plugin.regenerateSummary();
	await settle();
	assert.deepEqual(docs, [{ path: 'agenda.md', content: 'Discuss the launch' }]);
	assert.match(notices.join(), /missing, skipped: gone\.md/);
});

test('screen-share audio is mixed in and its video is not kept; declining leaves the microphone', async () => {
	const devices = navigator.mediaDevices as unknown as { getDisplayMedia?: () => Promise<FakeStream> };
	const audio = new FakeTrack();
	const video = new FakeTrack();
	let videoStopped = false;
	video.stop = () => void (videoStopped = true);
	const screen = new FakeStream([audio]);
	screen.getVideoTracks = () => [video];
	try {
		devices.getDisplayMedia = async () => screen;
		const lost: string[] = [];
		const recorder = new MeetingRecorder();
		const shared = await recorder.start({
			captureSystemAudio: true,
			onSourceLost: (which, left) => lost.push(`${which}/${left}`),
		});
		assert.equal(shared.systemAudio, true);
		assert.equal(videoStopped, true);
		audio.disconnect();
		assert.deepEqual(lost, ['system audio/microphone']);
		recorder.abort();

		devices.getDisplayMedia = async () => {
			throw new Error('declined');
		};
		const declined = new MeetingRecorder();
		assert.equal((await declined.start({ captureSystemAudio: true })).systemAudio, false);
		assert.equal(declined.isActive(), true);
		declined.abort();
	} finally {
		delete devices.getDisplayMedia;
	}
});
