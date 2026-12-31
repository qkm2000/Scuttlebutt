# Changelog

All notable changes to Scuttlebutt are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
follows [Semantic Versioning](https://semver.org/).

## [1.4.0] - Unreleased

Long meetings, better WhisperX support, and warnings that don't disappear. The speaker
labels, model list, typed model names, default tags setting, Windows system audio and the
ideas for the warnings and long meetings come from
[@spades1404](https://github.com/spades1404) in
[#6](https://github.com/qkm2000/Scuttlebutt/pull/6). Recording into a folder and adding to
an existing note are ideas from [@hofster](https://github.com/hofster)'s
[fork](https://github.com/hofster/Scuttlebutt).

Planned for 1.5.0: several recordings in one meeting, also an idea from that fork.

### Added

- Right-click a folder and choose "Record meeting in this folder" to have the note saved
  there. The audio still goes to your audio folder.
- "Add to note…" puts a meeting at the end of a note you already have. What is in the note
  stays as it is. Saving again updates only the meeting's own section, and if you have edited
  that section by hand, it is left alone and you are asked what to do.

- Meetings that are too long for the summary model are now summarized in parts, which are
  then combined. This only happens when the server says the text is too long. Context notes
  are shortened or left out first, and you are told what was cut. If a part fails, the run
  stops, so a summary never has an unnoticed gap.
- Warnings stay in the sidebar until you dismiss them or start a new meeting. Several are
  folded into one line, and repeats are counted.
- A warning when system audio has been silent since the recording started, so you find out
  during the call and not after it.
- On Windows, "Capture system audio" records the computer's sound with no extra software.
  macOS still needs a loopback device such as BlackHole.
- A model name can be typed as well as picked, for servers that don't list their models.
  "Test" keeps a name you typed and tells you when the server doesn't list it.
- "Test" can read the model list of a
  [WhisperX API server](https://github.com/Nyralei/whisperx-api-server), and selects the
  server's default model when you have not chosen one.
- A "Default tags" setting: the tags suggested when none in your vault fit.

### Changed

- When a system audio device is picked, "Capture system audio" is only used if that device
  can't be opened, so the same sound is not recorded twice.

### Fixed

- Speaker labels from a WhisperX API server are shown. They were dropped, with a notice
  that the server had returned none.
- You are told when a title or tags could not be generated.
- You are now always asked before an unsaved meeting is replaced. An imported clip that was
  not transcribed, because the run failed or was cancelled, used to be replaced silently.
- Questions about discarding or replacing something start on "Cancel", so pressing Enter
  twice no longer discards a meeting.
- "Cancel" could be missed if a run moved on to its next step at the same moment, and the
  result then appeared anyway.
- Cancelling while a finished summary is being named and tagged now says that the summary
  was kept.

## [1.3.0] - Lifeline (2026-12-30)

A big safety and bugfix release. The goal: Scuttlebutt should never lose a meeting,
and never send or run anything you did not ask for.

### Added

- Crash recovery: a recording is kept on this device, with your memo, transcript,
  summary, title, tags and participants, until its note is saved. If Obsidian quits,
  crashes or reloads first, you are offered it again.
- A "Recover unsaved recordings" command, so you can get to them at any time.
- A recording that could not be transcribed can be saved to your vault, as can a memo
  on its own.
- A confirmation before an unsaved meeting is discarded, before text you edited is
  replaced by a new transcription or summary, and before a stored recording is deleted.
- Notices when a summary was cut off at the length limit or because the connection
  closed.
- The default microphone is used, with a notice, when the selected one is missing.
  The device settings show a missing device as unavailable.
- The sidebar and settings can be used from the keyboard and with a screen reader, and
  animations follow the system's reduced motion setting.

### Changed

- "New", recording and importing wait until a note has finished saving, so a failed
  save loses nothing.
- System audio is recorded unprocessed. It used to go through echo cancellation and
  noise suppression, which could muffle the other side of a call.
- Notes and audio files are dated by when the meeting was recorded, not when it was
  saved.
- "Replace" keeps the note's creation date and any properties you added.
- An update is announced once for each version, not at every start.

### Security and privacy

- Generated text is made inert before it is shown or saved, so a summary can't load
  images from the web, which could leak what was said, or run code through other
  plugins. In practice a space is added after "!" or "<" where Markdown would act on
  it, and code blocks in unusual languages become plain text.
- Turning the plugin off stops a running transcription or summary. Nothing is sent
  afterwards.
- An API key you cleared can no longer come back, and one saved in data.json is no
  longer ignored in favour of an older one. You are told when secure storage is
  unavailable or a key cannot be read or removed.
- A recording that could not be deleted is reported as such.
- The README lists everything that is sent to your summary server, including up to 100
  of your vault's tag names.
- Releases are built without write access to the repository, and published by a
  separate step.

### Fixed

Recording

- The start / stop command stops a paused recording.
- Losing the microphone or the system audio no longer loses the recording. You are told
  which one went, and recording goes on while any source is left.
- A recorder error is reported as such, and a recording that stops with nothing
  captured says so.
- A finished recording that cannot be read no longer leaves the sidebar stuck.
- Text you type while the microphone prompt is open is no longer discarded: the
  recording does not start, and you are told why.
- Turning the plugin off while the microphone prompt is open releases the microphone.
- Recordings carry their length, so the audio player's progress bar works. Imported
  files are left as they are.

Transcription and summaries

- A cancelled, failed or empty run keeps the previous transcript or summary, and one
  that finishes after you have moved on no longer writes into the new meeting.
- Servers that block direct (CORS) requests no longer transcribe each recording twice,
  and Cancel takes effect at once with them.
- Transcribing again without speakers is only tried when the server rejected the
  speaker request, not after a timeout or a wrong key.
- Web pages, error replies and errors in the middle of a stream are reported instead of
  being used as text. A reply made of thinking only is shown under "Model thinking".
- Servers that reject the reasoning parameters are retried once without them, and a
  summary that cannot be streamed is requested in one piece when that can help.
- A transcription reply with an empty "text" field is read from its other fields.
- Files with quotes in their name upload correctly.
- A blank generated title or tag list keeps the current one, a silent clip is no longer
  titled "EMPTY", and changes you make while they are generated are kept.
- Section headings and code blocks in a summary are left as the model wrote them.
- Long summaries no longer slow Obsidian down while they stream.

Saving

- A failed save keeps the meeting open, and its error goes away once a save works.
- Saving again reuses the audio file already written, and the command asks Replace or
  New like the sidebar button does.
- A note, audio file or context note that is renamed or moved is still found.
- An audio file with "#" in its path plays in the note. Obsidian can't embed one, so a
  copy is saved to your audio folder.
- Long titles in Chinese, Japanese and similar scripts no longer make saving fail on
  some systems.
- Saving works when a folder exists with different capitalisation.
- The note's title heading follows the title, unless you edited the heading.
- Properties are always quoted, and tags in any language and with emoji are kept.

Sidebar and settings

- Playback goes on, and your cursor, selection and scroll position stay put, when the
  sidebar updates. A finished step no longer switches tabs while you are typing.
- A participant or tag you typed without pressing Enter is no longer lost, and Enter
  accepts Chinese and Japanese input suggestions without adding half a name.
- A memo typed during a recording that captured nothing stays visible.
- The summary and transcript boxes are read-only while being generated, and
  generation is refused while recording.
- Run options you did not change follow the settings. A recording or run already under
  way keeps the ones it started with.
- Settings changed on another synced device are no longer overwritten.
- Emptying a number box in settings no longer saves 0, which meant "wait forever" for
  timeouts.
- A failed endpoint test keeps the saved model and model list, and the test no longer
  accepts a cached reply.
- Refusing microphone access no longer wipes the saved device list.
- A long recording is released from memory after "New".

## [1.2.0] - Safe Harbor (2026-09-09)

### Added

- Settings are now organized into tabs (General, Transcription, Summary, Capture,
  Output) that switch instantly, replacing the navigable pages.
- Configurable token budgets: set the summary length limit and the per-level
  reasoning headroom that used to be fixed. Kept in an "advanced" section,
  collapsed by default, with a note that too-small budgets can truncate output.
- Note filename template with {{date}} and {{title}} tokens and a live preview,
  so you control how saved notes are named.
- Built-in update check: once a day Scuttlebutt checks GitHub for a newer release
  and, if there is one, shows a notice with a jump to Community plugins. A new
  General tab shows the installed version and a toggle to turn checks off.
- A reset-to-default button on every free-text and numeric setting.

### Changed

- Default transcription language is now "auto" (the server detects the spoken
  language) instead of English.
- Bumped the CI and release GitHub Actions off the deprecated Node 20 runtime.

### Security

- API keys (transcription and summary) are now stored in Obsidian's secret
  storage, backed by your operating system's keychain, instead of the plugin's
  data.json. A key saved by an earlier version is migrated automatically on first
  launch and scrubbed from data.json.

### Fixed

- Settings dropdowns no longer stretch to fit the selected option; they keep a
  consistent width.

## [1.1.1] - Careened (2026-09-09)

### Changed

- Settings now use Obsidian's declarative settings API (1.13+): every setting
  is indexed by Obsidian's settings search, and the four sections
  (Transcription, Summary, Capture, Output) are navigable pages. Recording,
  transcription, and summarizing behavior is unchanged.
- Raised the minimum Obsidian version to 1.13.0, required by the declarative
  settings API and the sidebar reveal API. Users on older Obsidian continue to
  receive 1.1.0.
- The release workflow now runs ESLint (Obsidian's plugin-review ruleset), and a
  new CI workflow lints, typechecks, and tests on every push and pull request, so
  review issues are caught before a release is cut.

### Fixed

- Switching to the Transcript or Memo tab while a summary was streaming made the
  whole sidebar flicker (it re-rendered on every token). Streaming now updates in
  place only on the Summary tab.
- Resolved every Obsidian plugin-review finding, with no change in behavior:
  replaced direct element style assignment with CSS classes, dropped use of APIs
  newer than the declared minimum version, tightened types to remove unsafe `any`
  handling of network and JSON data, cleaned up redundant regex escapes, and
  explicitly marked intentionally un-awaited promises.

## [1.1.0] - Squared Away (2026-09-09)

### Added

- **Pause and resume a recording.** A split control in the sidebar (Pause/Resume
  and Stop) and a "Pause / resume recording" command (bindable to a hotkey) let
  you pause an in-progress recording and pick it back up later. The recording is
  captured as one continuous file and transcribed as a single clip.

### Changed

- Releases are now built and published by GitHub Actions with build provenance
  attestations for main.js, manifest.json, and styles.css.
- Added a Data and privacy section to the README covering what the plugin
  accesses locally and what it sends to your configured servers.
- Added a strict TypeScript typecheck to the build and pinned the Obsidian API
  version for reproducible builds.

### Fixed

- Recording duration (in the timer, status bar, and saved filename) now excludes
  paused time, so it reflects the actual recorded audio length.
- Saving is blocked while a transcription or summary is still running, so a
  partial summary can no longer be saved as a finished note.
- "New" during a running job now asks for confirmation and cancels the job
  cleanly instead of silently discarding it.
- Cancelling a job and immediately starting another no longer shows a phantom
  error or breaks the new job's Cancel button.
- Starting a recording twice in quick succession no longer leaves the microphone
  captured in the background.
- "Save again" now offers to replace the existing note in place instead of
  always creating a numbered copy.
- Frontmatter values containing backslashes are escaped correctly, so notes with
  such titles or participants stay valid.
- A slow but healthy streaming summary is no longer cut off by the request
  timeout; only a genuine stall (no output for the timeout window) times out.
- Editing settings no longer rebuilds the sidebar and its audio player on every
  keystroke.

## [1.0.4] — Loose Lips (2026-09-07)

### Added

- **Streaming summaries.** The summary now streams in token by token instead of
  appearing all at once — far less waiting on slower local models. Toggle it in
  Settings → Summary ("Stream summary", on by default) or per recording. Falls
  back to a single request automatically on servers that can't stream.
- **Model thinking, shown separately.** For reasoning models (e.g. Qwen3), the
  `<think>` reasoning is captured and shown in a collapsible "Model thinking"
  section under the summary — hidden by default, and streamed live when enabled.
  It's never written into the saved note.
- **Reasoning effort control.** A new "Reasoning effort" setting (Off / Low /
  Medium / High / Extra high / Max), also available per recording. "Off" disables
  thinking (recommended for summaries); higher levels enable it and reserve token
  headroom so the reasoning never crowds out the answer.
- **Regenerate title or tags on their own.** Small refresh buttons beside the
  Title and Tags fields re-run just that piece from the current summary.
- **Run options.** The per-recording controls (Identify speakers · Thinking ·
  Stream summary) now live in one collapsible "Run options" section in the
  sidebar. They seed from your settings and stick until you press "New".

### Changed

- Default request timeouts are now 300 s for both Transcription and Summary.
- Dropdowns are a consistent fixed width that no longer resizes with the selected
  option, and shrink to fit a narrow pane instead of squishing labels.
- The input-device list is cached, so your selected devices show immediately after
  a reload without having to re-detect them.

### Fixed

- **Thinking models no longer return a blank summary, title, and tags.** Models
  like Qwen3 spent the whole token budget on `<think>` and returned nothing;
  their reasoning is now stripped from the answer and given its own headroom.

## [1.0.3] — All Hands (2026-08-12)

### Added

- **Mix in system audio.** A new "System audio device" picker (Settings →
  Capture) records a second input alongside the microphone and mixes them into
  one track — point it at a loopback device (e.g. BlackHole on macOS) to capture
  meeting/system audio. The screen-share capture remains as an alternative.
- **Cancel a running job.** Transcription and summarization now run over a
  cancellable request, with a Cancel button beside the progress bar; your audio
  and any existing work are kept.
- **Configurable request timeouts.** Each server (Transcription, Summary) has
  its own timeout in seconds, where `0` means wait indefinitely — handy for long
  recordings on a slow or busy server. Each has a reset-to-default button.
- **Per-recording speaker identification.** The "Identify speakers" toggle also
  lives in the sidebar now, seeded from the global default, so diarization can be
  flipped per recording.

### Fixed

- Tag and participant inputs keep focus after Enter, so several can be added in a
  row without the cursor jumping away.
- Settings actions no longer scroll the page back to the top — the endpoint-URL
  and prompt reset buttons, and "Detect input devices", update in place.
- The device/model dropdowns no longer stretch the settings row when they hold
  long names.

## [1.0.2] — Roll Call (2026-07-27)

- **Speaker identification (diarization).** An "Identify speakers" toggle
  (Settings → Transcription, off by default). With a diarizing endpoint,
  transcripts are split into `Speaker 1:` / `Speaker 2:` turns, merging
  consecutive turns from the same speaker. Endpoints that can't diarize fall
  back to a flat transcript with a heads-up notice, so nothing breaks.
- **Reset-to-default buttons** on the Transcription and Summary endpoint URLs —
  one click to restore the default.

## [1.0.1] — Maiden Voyage (2026-07-24)

First public release.

- Record or import meeting audio from the sidebar.
- Transcription via any OpenAI-compatible speech endpoint.
- Auto-summary via any OpenAI-compatible chat endpoint, with an LLM-generated
  title and tags in an anarlog-style format.
- Context files to steer the summary, and a single consolidated note per meeting.
