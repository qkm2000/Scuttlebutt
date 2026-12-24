import { Platform } from 'obsidian';

/** A source that couldn't be captured, with the reason and what to do about it. */
export interface DegradedSource {
	source: string;
	reason: string;
	hint: string;
}

export interface StartResult {
	systemAudio: boolean;
	degraded: DegradedSource[];
}

// Minimal shape of the Electron surface reached via Obsidian's exposed
// `window.require('electron').remote` (@electron/remote). Only the two calls
// the loopback capture below needs.
interface ElectronRemote {
	desktopCapturer: {
		getSources(opts: { types: string[]; thumbnailSize: { width: number; height: number } }): Promise<
			Array<{ id: string; name: string }>
		>;
	};
	session: {
		defaultSession: {
			setDisplayMediaRequestHandler(handler: unknown): void;
		};
	};
}

function electronRemote(): ElectronRemote | null {
	try {
		const req = (window as unknown as { require?: (id: string) => unknown }).require;
		const remote = (req?.('electron') as { remote?: unknown } | undefined)?.remote as ElectronRemote | undefined;
		if (remote?.desktopCapturer?.getSources && remote?.session?.defaultSession) return remote;
	} catch {
		/* not Electron / remote unavailable */
	}
	return null;
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function systemAudioHint(): string {
	return Platform.isMacOS
		? 'On macOS, allow Screen Recording for Obsidian, or install a loopback device (e.g. BlackHole) and select it as the System audio device.'
		: 'On Windows, make sure screen capture is allowed, or select a loopback device (e.g. VB-CABLE output or Stereo Mix) as the System audio device.';
}

export class MeetingRecorder {
	private mediaRecorder: MediaRecorder | null = null;
	private stream: MediaStream | null = null;
	private sources: MediaStream[] = [];
	private audioContext: AudioContext | null = null;
	private chunks: Blob[] = [];
	private mimeType = 'audio/webm';
	private starting = false;

	isRecording(): boolean {
		return this.mediaRecorder?.state === 'recording';
	}

	isPaused(): boolean {
		return this.mediaRecorder?.state === 'paused';
	}

	/** True while a recording exists and is either capturing or paused. */
	isActive(): boolean {
		const st = this.mediaRecorder?.state;
		return st === 'recording' || st === 'paused';
	}

	pause(): void {
		if (this.mediaRecorder?.state === 'recording') this.mediaRecorder.pause();
	}

	resume(): void {
		if (this.mediaRecorder?.state === 'paused') this.mediaRecorder.resume();
	}

	async start(opts: {
		inputDeviceId?: string;
		systemAudioDeviceId?: string;
		captureSystemAudio: boolean;
	}): Promise<StartResult> {
		// A re-entrant start (double-click, ribbon + command) is a no-op — otherwise the
		// second call orphans the first mic MediaStream, leaving the mic captured.
		if (this.starting || this.isRecording()) return { systemAudio: false, degraded: [] };
		this.starting = true;
		try {
			// Microphone — the base track. Mic processing (echo cancellation, noise
			// suppression) is on; a system/loopback source below is captured raw so that
			// processing doesn't gate it.
			const micConstraints: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true };
			if (opts.inputDeviceId) micConstraints.deviceId = { exact: opts.inputDeviceId };
			const micStream = await navigator.mediaDevices.getUserMedia({ video: false, audio: micConstraints });
			this.sources = [micStream];
			let systemAudio = false;
			const degraded: DegradedSource[] = [];

			// System audio via Electron loopback: Obsidian never registers a
			// display-media handler, so plain getDisplayMedia() throws
			// NotSupportedError. Register one for this call only, answer with the
			// primary screen source + loopback audio (Chromium then taps the OS
			// output via WASAPI/CoreAudio — no virtual device needed).
			if (opts.captureSystemAudio) {
				try {
					const screen = await this.captureLoopbackAudio();
					// Keep the whole stream (incl. the dummy video track): Chromium
					// ties loopback audio to the display stream, so stopping the
					// video early would kill the audio. cleanup() stops it all.
					this.sources.push(screen);
					systemAudio = true;
				} catch (err) {
					degraded.push({
						source: 'System audio (screen capture)',
						reason: errText(err),
						hint: systemAudioHint(),
					});
				}
			}

			// System audio as a second *input* device (e.g. BlackHole on macOS,
			// VB-CABLE/Stereo Mix on Windows). Mixed with the mic into one track.
			// Tried when loopback above was off or failed.
			if (!systemAudio && opts.systemAudioDeviceId && opts.systemAudioDeviceId !== opts.inputDeviceId) {
				try {
					const sysStream = await navigator.mediaDevices.getUserMedia({
						video: false,
						audio: { deviceId: { exact: opts.systemAudioDeviceId } },
					});
					this.sources.push(sysStream);
					systemAudio = true;
				} catch (err) {
					degraded.push({
						source: 'System audio device',
						reason: errText(err),
						hint: 'Pick the loopback device again in Settings → Capture (it may have been disconnected), or turn on "Capture system audio" instead.',
					});
				}
			}

			// A single source records directly; multiple sources are mixed into one track.
			this.stream = this.sources.length > 1 ? this.mix(this.sources) : micStream;

			// First supported mime wins; the ctor throws on unsupported ones, so
			// probe by constructing rather than trusting isTypeSupported alone.
			const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
			this.mediaRecorder = null;
			for (const mime of candidates) {
				try {
					this.mediaRecorder = new MediaRecorder(this.stream, { mimeType: mime });
					this.mimeType = mime;
					break;
				} catch {
					/* try next candidate */
				}
			}
			if (!this.mediaRecorder) this.mediaRecorder = new MediaRecorder(this.stream);
			this.chunks = [];
			this.mediaRecorder.ondataavailable = (e) => {
				if (e.data && e.data.size > 0) this.chunks.push(e.data);
			};
			this.mediaRecorder.start(1000);
			return { systemAudio, degraded };
		} catch (err) {
			// A failure after getUserMedia (e.g. the MediaRecorder ctor throwing) must not
			// leave mic/loopback tracks or the AudioContext open.
			this.cleanup();
			throw err;
		} finally {
			this.starting = false;
		}
	}

	/**
	 * Capture whole-device output via Electron's display-media loopback.
	 * The video track is a throwaway 320px/1fps stub — loopback audio is only
	 * handed over alongside a video track. Throws when unavailable.
	 */
	private async captureLoopbackAudio(): Promise<MediaStream> {
		const remote = electronRemote();
		if (!remote) {
			throw new Error('Electron desktop capture is unavailable in this Obsidian build');
		}
		const sources = await remote.desktopCapturer.getSources({
			types: ['screen'],
			thumbnailSize: { width: 0, height: 0 },
		});
		const primary = sources[0];
		if (!primary) throw new Error('No screen source available for system-audio loopback');
		const ses = remote.session.defaultSession;
		ses.setDisplayMediaRequestHandler((_req: unknown, cb: (arg: unknown) => void) =>
			cb({ video: { id: primary.id, name: primary.name }, audio: 'loopback' })
		);
		try {
			const stream = await navigator.mediaDevices.getDisplayMedia({
				video: { width: { max: 320 }, height: { max: 200 }, frameRate: 1 },
				audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
			});
			if (stream.getAudioTracks().length === 0) {
				stream.getTracks().forEach((t) => t.stop());
				throw new Error('Screen capture returned no audio track');
			}
			return stream;
		} catch (err) {
			throw new Error(`Screen capture failed: ${errText(err)}`);
		} finally {
			ses.setDisplayMediaRequestHandler(null);
		}
	}

	/** Mix several audio streams down to a single MediaStream via the Web Audio graph. */
	private mix(streams: MediaStream[]): MediaStream {
		this.audioContext = new AudioContext();
		const dest = this.audioContext.createMediaStreamDestination();
		for (const s of streams) {
			for (const track of s.getAudioTracks()) {
				this.audioContext.createMediaStreamSource(new MediaStream([track])).connect(dest);
			}
		}
		return dest.stream;
	}

	stop(): Promise<Blob> {
		return new Promise((resolve) => {
			if (!this.mediaRecorder) {
				resolve(new Blob());
				return;
			}
			this.mediaRecorder.onstop = () => {
				const blob = new Blob(this.chunks, { type: this.mimeType });
				this.cleanup();
				resolve(blob);
			};
			this.mediaRecorder.stop();
		});
	}

	getMimeType(): string {
		return this.mimeType;
	}

	private cleanup() {
		// Stop every raw source (mic + any system/loopback + display) as well as the
		// final (possibly mixed) stream, so no device is left in use.
		for (const s of this.sources) {
			for (const track of s.getTracks()) track.stop();
		}
		this.sources = [];
		if (this.stream) {
			for (const track of this.stream.getTracks()) track.stop();
			this.stream = null;
		}
		if (this.audioContext) {
			this.audioContext.close().catch(() => {});
			this.audioContext = null;
		}
		this.mediaRecorder = null;
		this.chunks = [];
	}

	abort() {
		if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
			try {
				this.mediaRecorder.stop();
			} catch {
				/* ignore */
			}
		}
		this.cleanup();
	}
}
