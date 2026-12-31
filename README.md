# Scuttlebutt

> _Scuttlebutt_ (n.): the ship's gossip — the talk, the news, what everyone's discussing.

A local-first meeting companion that lives in your Obsidian sidebar, inspired by [anarlog](https://anarlog.so). Record (or import) a meeting, transcribe it against your local Whisper/vLLM server, auto-summarize it with your local LLM, review the **Summary / Transcript / Memo** side-by-side, then save one tidy note with a clean title and tags.

Local-first: everything runs against endpoints you configure. No cloud, no accounts.

## Why "Scuttlebutt"?

On old sailing ships, the **scuttlebutt** was the cask of drinking water the crew gathered around — a *scuttle* (a hole cut in something) tapped into a *butt* (a large barrel). It was the ship's water cooler, and because sailors swapped news and gossip while drinking there, "scuttlebutt" came to mean **the talk, the rumors, the news — what everyone's discussing**.

That's exactly what this plugin captures: the scuttlebutt of your meetings, turned into notes you can keep.

## What it does

```
record | import  →  transcribe  →  summarize (+ title + tags)  →  review in sidebar  →  save note
```

- **Record** microphone audio (optionally mixing in system audio) right from the sidebar, with a live timer, an in-sidebar audio player, and a status-bar indicator so you can keep working.
- **Import** an existing audio clip from your vault or upload one from disk.
- **Transcribe** via any OpenAI-compatible speech endpoint (vLLM Whisper, `whisper.cpp` server, etc.). Re-transcribe from the Transcript tab any time.
- **Summarize** via any OpenAI-compatible chat endpoint. Follows anarlog's style: a short overview, then `##` sections of concrete bullets with decisions and action items.
- **Context files** — pick any vault notes (agenda, prior meetings) to steer the summary.
- **Review** everything in the sidebar: edit the summary, transcript, memo, title, and tags before saving.
- **Save** a single note: properties (`date created`, `tags`, `participants`), the audio player, the summary, and the transcript/memo tucked into collapsible callouts.
- **Save where you want** - right-click a folder and choose **Record meeting in this folder**, or use **Add to note…** to put the meeting at the end of a note you already have. The rest of that note is not changed.
- **Recover** - a recording and its text are kept on this device until the note is saved, so a crash or quit does not lose the meeting. Run **Recover unsaved recordings** from the command palette at any time.

## Elegant, anarlog-style output

- **Title** — the LLM proposes a super-concise topic title (no punctuation clutter).
- **Tags** — 3–5 specific tags, reusing your existing vault tags where relevant and falling back to a sensible default vocabulary (`Product`, `Engineering`, `Research`, `Design`, …).
- **File name** — `YYYY-MM-DD - Topic Title.md` by default (the template is a setting), so notes sort chronologically and read cleanly.

## Install (from source)

```bash
npm install
npm run build           # or: node esbuild.js --watch  (watch mode)
bash install.sh ~/path/to/your/vault
```

Then enable it in **Settings → Community plugins → Scuttlebutt**, and click the **mic** ribbon icon to open the sidebar.

## Configure

Open **Settings → Scuttlebutt**. There are two endpoints; each has a **URL**, **API key**, **Test**, and **Model** dropdown. Click **Test** to validate the endpoint and load its model list — on success the dropdown fills in, on failure the error is shown and your saved model is kept. If the server doesn't list its models, type the name.

For speaker labels, use a transcription server that supports diarization, such as [whisperx-api-server](https://github.com/Nyralei/whisperx-api-server), and turn on **Identify speakers**.

- **Transcription** — your Whisper/vLLM server, e.g. `http://localhost:8000/v1`
- **Summary** — your LLM/vLLM server, e.g. `http://localhost:8001/v1`

Other options: input device (see below), spoken/summary language, auto-summarize, title & tag suggestion, output folders, save-audio, and the summary system prompt (with a reset-to-default button).

## Development

```bash
npm run build     # typecheck and bundle the plugin to ./main.js
npm test          # run the tests (Node's built-in test runner)
npm run typecheck # src, then the tests (tsconfig.test.json)
npm run lint
```

The pure logic lives in three modules:

- `src/utils.ts` - file naming, tag and transcript parsing, multipart encoding and the like.
- `src/webm.ts` - writes the length into a finished WebM recording, which `MediaRecorder` leaves out.
- `src/session-guard.ts` - decides whether replacing the current meeting would lose work.

`src/recovery.ts` keeps a copy of each recording in IndexedDB until its note is saved. Obsidian- and DOM-dependent code lives mainly in `src/main.ts` (lifecycle, commands and the current session), `src/capture.ts`, `src/pipeline.ts`, `src/note-writer.ts`, `src/recovery-flow.ts`, `src/settings-store.ts`, `src/view.ts`, `src/recorder.ts` and `src/settings-tab.ts`.

The tests include plugin-level ones that run the shipped plugin, sidebar and recorder against a stub of the Obsidian API (`tests/stubs/obsidian.ts`) and a fake microphone, vault and AI server (`tests/harness.ts`). The two recovery stores share one contract test, using `fake-indexeddb`. They do not replace a check in real Obsidian.

### Releasing

Releases are built and published by GitHub Actions (`.github/workflows/release.yml`). To cut one:

1. Bump the version in `manifest.json`, `package.json`, and `versions.json`, and add a `CHANGELOG.md` entry.
2. Commit, then tag with the exact version (no `v` prefix) and push the tag:

   ```bash
   git tag 1.0.5 && git push origin 1.0.5
   ```

CI verifies the tag matches `manifest.json`, runs the checks and builds in a job without write access. A second job attests the assets and publishes the release with `main.js`, `manifest.json`, and `styles.css` attached individually.

## Notes on system audio

On **Windows**, turn on **Settings → Capture → Capture system audio** to record the computer's sound with no extra software. This has not been tried on every version of Obsidian; if nothing is heard for 45 seconds, Scuttlebutt warns you.

On **macOS**, plugins **cannot** capture system audio the way a native app (like anarlog, which uses Core Audio process taps) can. To record the other side of a call on macOS, install a loopback device such as [BlackHole](https://existential.audio/blackhole/), send your Mac's sound to it (a Multi-Output Device lets you keep hearing it), and pick it under **Settings → Capture → System audio device**. Leave **Input device** on your microphone: Scuttlebutt mixes the two, and only the microphone goes through echo cancellation and noise suppression. When system audio can't be captured, Scuttlebutt tells you and continues with the microphone.

## Data & privacy

Scuttlebutt keeps your data on your machine and your own servers. Specifically:

- It **lists file names in your vault** only to power three pickers: "Pick an audio clip" (audio files), "Add a context note" and "Add to note…" (markdown files). This listing stays local — nothing is uploaded unless you explicitly pick a file.
- It sends **audio** to the transcription (Whisper/vLLM) server you configure.
- It sends the summarization server you configure what it needs to write the summary, title and tags: the **transcript, your memo, the participants, and the path and text of any context notes you choose**.
- To reuse your tags, it also sends that server **up to 100 of the tag names in your vault**. With **tag suggestions** turned off this only happens when you press the button that regenerates the tags.
- Once a day it asks **GitHub** whether a newer release exists. No vault or meeting data is sent. Turn it off under **Settings → General → Notify me about updates**.
- Until a meeting's note is saved, its **recording and text are also kept on this device** (in Obsidian's local app storage, not in your vault, so they are not synced) so that it can be recovered after a crash or quit. Recordings you never restore or delete stay there.
- **Generated text is made inert** before it is shown or saved, so a summary can't load images from the web or run code in your vault.
- Nothing else leaves your machine. There is no telemetry, and there are no other third-party services beyond the servers you point it at.

Release assets (`main.js`, `manifest.json`, `styles.css`) are built in GitHub Actions with [build provenance attestations](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds), so you can cryptographically verify they were built from this repository:

```bash
gh attestation verify main.js --repo qkm2000/Scuttlebutt
```

## Notes

- The UI is styled entirely with Obsidian's own theme variables, so it adapts to any light/dark theme.
- Requests use the browser's `fetch`, so they can be cancelled and streamed. If a server doesn't allow that (no CORS headers), they go through Obsidian's `requestUrl` instead.
- Desktop only (recording uses the microphone).

## License

MIT © Kar Min
