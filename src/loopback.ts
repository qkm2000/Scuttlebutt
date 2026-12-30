// Records what the computer plays, on Windows. Electron supports this only there: on macOS the
// track ends at once or stays silent, depending on the Electron version.

interface ElectronRemote {
	desktopCapturer: {
		getSources(opts: { types: string[]; thumbnailSize: { width: number; height: number } }): Promise<{ id: string; name: string }[]>;
	};
	session: { defaultSession: { setDisplayMediaRequestHandler(handler: unknown): void } };
}

function electronRemote(): ElectronRemote | undefined {
	const load = (window as unknown as { require?: (id: string) => { remote?: ElectronRemote } | undefined }).require;
	return load?.('electron')?.remote;
}

/**
 * The sound of the whole computer. The stream also holds a tiny video track, which must be kept
 * until the recording ends: stopping it can end the sound too.
 */
export async function captureComputerSound(): Promise<MediaStream> {
	const remote = electronRemote();
	if (!remote?.desktopCapturer || !remote.session) throw new Error('Not available in this version of Obsidian.');
	const [screen] = await remote.desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
	if (!screen) throw new Error('No screen to capture sound from.');
	const session = remote.session.defaultSession;
	// Obsidian has no handler of its own, so ours answers this one request and is then removed.
	session.setDisplayMediaRequestHandler((_request: unknown, answer: (streams: unknown) => void) =>
		answer({ video: { id: screen.id, name: screen.name }, audio: 'loopback' })
	);
	try {
		const stream = await navigator.mediaDevices.getDisplayMedia({
			video: { width: { max: 320 }, height: { max: 200 }, frameRate: 1 },
			audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
		});
		if (!stream.getAudioTracks().some((t) => t.readyState === 'live')) {
			for (const track of stream.getTracks()) track.stop();
			throw new Error('Windows gave no sound.');
		}
		return stream;
	} finally {
		session.setDisplayMediaRequestHandler(null);
	}
}
