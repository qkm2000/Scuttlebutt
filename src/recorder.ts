import { Platform } from 'obsidian';
import { captureComputerSound } from './loopback';

/** How often system audio is checked for sound, and how many checks without any mean silence (45s). */
const SOUND_CHECK_MS = 250;
const SILENT_CHECKS = 180;
/** Quieter than anything audible (-80 dB), but above rounding noise. */
const SOUND_LEVEL = 0.0001;

/** Why a recording ended without being asked to. */
export type StopReason = 'mic-lost' | 'sources-lost' | 'error';

export class MeetingRecorder {
	private mediaRecorder: MediaRecorder | null = null;
	private stream: MediaStream | null = null;
	private sources: MediaStream[] = [];
	private audioContext: AudioContext | null = null;
	private soundTimer: number | null = null;
	private chunks: Blob[] = [];
	private mimeType = 'audio/webm';
	private starting = false;
	private aborts = 0; // lets a start() still waiting on a permission prompt see an abort()
	private stopPromise: Promise<Blob> | null = null;
	// Set while a stop() is waiting for the recorder; resolves it with the captured chunks.
	private settleStop: (() => void) | null = null;

	/** True while a recording exists and is either capturing or paused. */
	isActive(): boolean {
		const st = this.mediaRecorder?.state;
		return st === 'recording' || st === 'paused';
	}

	/** True from start until the chunks have been handed over, even if the browser already stopped. */
	hasRecording(): boolean {
		return this.mediaRecorder !== null;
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
		/** Called with each chunk as it is captured. */
		onChunk?: (chunk: Blob) => void;
		/** Called once if the recording ends without stop() being called (e.g. mic unplugged). */
		onUnexpectedStop?: (blob: Blob, reason: StopReason) => void;
		/** Called if one source is lost but recording carries on with the others. */
		onSourceLost?: (lost: string, remaining: string) => void;
		/** Called with false if system audio stays silent from the start, then true once it is heard. */
		onSystemSound?: (heard: boolean) => void;
	}): Promise<{ systemAudio: boolean; micFallback?: boolean }> {
		// A re-entrant start (double-click, ribbon + command) is a no-op — otherwise the
		// second call orphans the first mic MediaStream, leaving the mic captured.
		// The same goes for a paused or not-yet-finalized recording, whose chunks must survive.
		if (this.starting || this.isActive() || this.hasRecording()) return { systemAudio: false };
		this.starting = true;
		const aborts = this.aborts;
		const abandoned = () => this.aborts !== aborts;
		try {
		// Microphone — the base track. Mic processing (echo cancellation, noise
		// suppression) is on; a system/loopback source below is captured raw so that
		// processing doesn't gate it.
		const micConstraints: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true };
		if (opts.inputDeviceId) micConstraints.deviceId = { exact: opts.inputDeviceId };
		let micStream: MediaStream;
		let micFallback = false;
		try {
			micStream = await navigator.mediaDevices.getUserMedia({ video: false, audio: micConstraints });
		} catch (err) {
			// Only a missing device falls back. A refusal must stay a refusal.
			const name = (err as { name?: string } | null)?.name;
			if (!opts.inputDeviceId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw err;
			delete micConstraints.deviceId;
			micStream = await navigator.mediaDevices.getUserMedia({ video: false, audio: micConstraints });
			micFallback = true;
		}
		this.sources = [micStream];
		if (abandoned()) {
			this.cleanup();
			return { systemAudio: false };
		}
		let systemAudio = false;

		// System audio as a second *input* device (e.g. a BlackHole/aggregate loopback
		// on macOS). This is the reliable way to capture system/meeting audio; it's
		// mixed with the mic into one track.
		if (opts.systemAudioDeviceId && opts.systemAudioDeviceId !== opts.inputDeviceId) {
			try {
				const sysStream = await navigator.mediaDevices.getUserMedia({
					video: false,
					// Processing is on by default and would gate or muffle the remote side.
					audio: {
						deviceId: { exact: opts.systemAudioDeviceId },
						echoCancellation: false,
						noiseSuppression: false,
						autoGainControl: false,
					},
				});
				this.sources.push(sysStream);
				systemAudio = true;
			} catch {
				/* device unavailable — degrade to whatever else we have */
			}
		}

		// The computer's own sound. Only without the device above, or it would be recorded twice.
		if (opts.captureSystemAudio && !systemAudio) {
			try {
				if (Platform.isWin) {
					this.sources.push(await captureComputerSound());
					systemAudio = true;
				} else {
					const screen = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
					if (screen.getAudioTracks().length > 0) {
						this.sources.push(new MediaStream(screen.getAudioTracks()));
						systemAudio = true;
					}
					screen.getVideoTracks().forEach((t) => t.stop());
				}
			} catch (err) {
				console.warn('Scuttlebutt: could not capture system audio', err);
			}
		}

		if (abandoned()) {
			this.cleanup();
			return { systemAudio: false };
		}

		// A single source records directly; multiple sources are mixed into one track.
		this.stream = this.sources.length > 1 ? this.mix(this.sources) : micStream;

		const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
		this.mimeType = candidates.find((t) => MediaRecorder.isTypeSupported(t)) ?? 'audio/webm';

		const recorder = new MediaRecorder(this.stream, { mimeType: this.mimeType });
		this.mediaRecorder = recorder;
		this.chunks = [];
		// Events can arrive after abort() or cleanup, so each handler checks it is still current.
		recorder.ondataavailable = (e) => {
			if (this.mediaRecorder !== recorder || !e.data || e.data.size === 0) return;
			this.chunks.push(e.data);
			opts.onChunk?.(e.data);
		};
		// A recorder that stops without reporting an error has lost its input.
		let reason: StopReason = this.sources.length > 1 ? 'sources-lost' : 'mic-lost';
		recorder.onstop = () => {
			if (this.mediaRecorder !== recorder) return;
			if (this.settleStop) {
				this.settleStop();
				return;
			}
			const blob = this.takeBlob();
			opts.onUnexpectedStop?.(blob, reason);
		};
		// An error is followed by a final chunk and `stop`, so finalizing waits for those.
		// Ask for the stop in case the recorder hasn't gone inactive by itself.
		recorder.onerror = (e) => {
			console.warn('Scuttlebutt: recorder error', e);
			reason = 'error';
			if (this.mediaRecorder === recorder && recorder.state !== 'inactive') recorder.stop();
		};
		recorder.start(1000);
		if (systemAudio && opts.onSystemSound) this.watchSound(this.sources.slice(1), recorder, opts.onSystemSound);
		// `ended` only fires when the device goes away, never for tracks we stop ourselves.
		const live = new Set(this.sources);
		const kind = (s: MediaStream) => (s === micStream ? 'microphone' : 'system audio');
		for (const source of this.sources) {
			for (const track of source.getAudioTracks()) {
				track.addEventListener('ended', () => {
					if (this.mediaRecorder !== recorder || !live.delete(source)) return;
					if (live.size > 0) {
						opts.onSourceLost?.(kind(source), [...new Set([...live].map(kind))].join(' and '));
					} else if (recorder.state !== 'inactive') {
						recorder.stop();
					}
				});
			}
		}
		return { systemAudio, micFallback };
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
	 * Notice system audio that never carries any sound, as with a device nothing plays to. Stops at
	 * the first sound: a call may well go quiet later on.
	 */
	private watchSound(sources: MediaStream[], recorder: MediaRecorder, report: (heard: boolean) => void): void {
		const context = this.audioContext;
		if (!context) return;
		const analyser = context.createAnalyser();
		analyser.fftSize = 16384;
		for (const s of sources) context.createMediaStreamSource(new MediaStream(s.getAudioTracks())).connect(analyser);
		const samples = new Float32Array(analyser.fftSize);
		let checks = 0;
		this.soundTimer = window.setInterval(() => {
			if (this.mediaRecorder !== recorder || recorder.state !== 'recording') return;
			analyser.getFloatTimeDomainData(samples);
			if (samples.some((v) => Math.abs(v) > SOUND_LEVEL)) {
				this.stopWatchingSound();
				if (checks >= SILENT_CHECKS) report(true);
			} else if (++checks === SILENT_CHECKS) {
				report(false);
			}
		}, SOUND_CHECK_MS);
	}

	private stopWatchingSound(): void {
		if (this.soundTimer !== null) window.clearInterval(this.soundTimer);
		this.soundTimer = null;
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
		if (this.stopPromise) return this.stopPromise;
		const recorder = this.mediaRecorder;
		if (!recorder) return Promise.resolve(new Blob());
		const promise = new Promise<Blob>((resolve) => {
			this.settleStop = () => {
				this.settleStop = null;
				this.stopPromise = null;
				resolve(this.takeBlob());
			};
		});
		this.stopPromise = promise;
		if (recorder.state === 'inactive') {
			// The browser stopped it first. Its last chunk and `stop` event may still be queued,
			// so give them a moment, but don't hang if they have already gone by.
			window.setTimeout(() => {
				if (this.mediaRecorder === recorder) this.settleStop?.();
			}, 500);
		} else {
			recorder.stop();
		}
		return promise;
	}

	/** Build the recording from the captured chunks and release every device. */
	private takeBlob(): Blob {
		const blob = new Blob(this.chunks, { type: this.mimeType });
		this.cleanup();
		return blob;
	}

	getMimeType(): string {
		return this.mimeType;
	}

	private cleanup() {
		this.stopWatchingSound();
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
		this.aborts++;
		// A stop() already in flight still gets its chunks.
		if (this.settleStop) {
			this.settleStop();
			return;
		}
		const recorder = this.mediaRecorder;
		// Detach first, so the `stop` this causes isn't taken for an unexpected one.
		this.mediaRecorder = null;
		if (recorder && recorder.state !== 'inactive') {
			try {
				recorder.stop();
			} catch {
				/* ignore */
			}
		}
		this.cleanup();
	}
}
