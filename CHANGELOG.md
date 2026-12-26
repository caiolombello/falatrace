## 1.0.0 — complete deletion, out of alpha

- **Delete everything about a recording.** Deleting a recording now also deletes its notes, choices, revisions, reviewed summaries, managed exports, speakers, subtitles, frames, action states, client choice and caches. The media and the published results still go to the Trash. Copies elsewhere stay. See [privacy](docs/PRIVACY.md#deleting-a-recording).
- **In the Studio and the CLI.** **Delete recording…** in the meeting's menu and `falatrace library delete <job-id> --yes` do the same as the terminal interface. A recording being captured, processed or backed up is refused, and a deletion that could not finish can be repeated.
- **Out of alpha.** Documented settings, commands and `--json` fields are stable within 1.x. Every limit that was not tested stays listed in [evidence and limits](docs/EVIDENCE-AND-LIMITS.md#not-yet-demonstrated), and the open validation gates moved after 1.0 in the [roadmap](docs/ROADMAP.md).
- **Gemini Transcribe 1.** `gemini-transcribe-1` is the default model of the Gemini provider. It takes recordings up to 2h30. Transcripts have speakers only up to 14 min 50 s; longer ones have word times without speakers. `gemini-3.5-transcribe` can still be set in `transcription.geminiModel`.
- **Dependencies.** `ws` 8.23.4 (earlier versions had an advisory), `obs-websocket-js` 5.0.9 and `openai` 6.49.
- **Releases.** The Linux build and signing workflow publish versions without a suffix as the latest release. The Mac download stays at alpha.22.
- **Checks.** Offline suite, the 18 Studio journeys, and installation, upgrade from alpha.23, rollback and removal of both Linux packages in containers. See [1.0.0](docs/RELEASE-1.0.0.md).

## 0.2.0-alpha.23 — Linux packages

- **Install.** Ubuntu 26.04 and Fedora 45 x86-64 packages include Studio and the CLI, with signed downloads and optional APT/DNF channels.
- **Site.** Localized search metadata, sharing cards and native downloads at falatrace.com.
- **Checks.** Installation, test upgrade, Qt startup and removal in isolated environments, plus automatic capture with virtual audio on Fedora. See [limits](docs/ALPHA23.md).

## 0.2.0-alpha.22 — FalaTrace on macOS

- **Recording and call detection on macOS.** A native helper records the microphone and the system audio (macOS 14.2 or newer), and the screen when you choose *Tela e áudio*, and detects calls in Chrome, Brave, Edge, Safari, Orion, Zoom, Teams and Slack. Linux behaviour is unchanged.
- **Background work through launchd.** Processing, live transcript, model downloads, retention, timers, the call monitor and reminders run as launchd jobs.
- **Notifications, reminders and calendar.** Notices have buttons, reminders work before meetings, and `calendar.macos` reads the macOS Calendar.
- **The Studio as a Mac app.** API keys are kept in the Keychain and `falatrace studio autostart` opens it at login.
- **Voices have to be learned again.** The publisher replaced the ERes2Net model on 2026-11-19 and the pin follows the new file, on Linux too. Voice recognition also runs on Apple Silicon.
- **Raycast extension** in `integrations/raycast`, installed from source.
- **A DMG to download** for Apple Silicon and macOS 14.4 or newer, not notarized, with the licences of the Qt and Bun it carries. From source there are also `make dmg`, a Homebrew formula and an optional local signing identity.
- **Checks.** On macOS 27 (Apple Silicon) the offline suite ran 2,730 passing, 7 skipped and no failing tests across 258 files, and Biome reports 0 errors. The 18 Studio journeys run in public CI. A real call was recorded and processed on that Mac. See [ALPHA22.md](docs/ALPHA22.md) and [MACOS.md](docs/MACOS.md).

## 0.2.0-alpha.21 — automatic recording follows audio device changes

- Automatic recording follows the system defaults for microphone and desktop audio independently. Devices explicitly selected for capture stay pinned.
- OBS refreshes the active PulseAudio source during capture. GPU Screen Recorder uses its automatic device selectors. The audio-only backend moves the recording stream in place when possible.
- If a device change interrupts audio-only capture, recording can resume in the same session. Finalization joins the available segments without re-encoding and marks the resumption with a chapter. Audio can be missing while a device reconnects.
- The call monitor reuses PipeWire events and groups rapid updates. The audio-only backend joins segments only when it has multiple playable parts.

## 0.2.0-alpha.20 — clearer AI settings

- **Every AI choice in one place.** Settings groups what chooses an AI — the new **Visão geral da IA**, Perguntar e receitas, Processamento e IA, Transcrição ao vivo, Chaves de API and **Modelos locais** (was Modelos) — under *Inteligência artificial*. The overview shows who transcribes, writes the notes, answers questions and runs the live transcript, whether each stays on this computer, a warning when a chosen provider has no key, and a way to each page.
- **A shorter Ask setup.** Three choices — this computer, your account or tool, an API key — with the chosen one's settings in one panel below them. *Sua conta ou ferramenta* lists Sign in with ChatGPT and the Claude Code, Codex, Gemini (agy) and OpenCode tools together, connected first, each saying whose account and cost it uses; an ACP agent and the context size are under *Mais opções*. Saved values are unchanged.
- **Fixes.** The installed tools no longer show "(undefined)" (the bridge now sends each tool's command); "Modelo padrão" reads "Modelo de notas padrão"; "1 alteração não salva" instead of "alteração(ões)"; scroll bars show on Settings pages and dialogs whenever they scroll; text fields, combo boxes and text areas get 3:1 borders.
- **Checks.** Every Settings section (top, middle and end) and each Ask choice rendered before and after at four window sizes and both themes, and the whole Studio (800 scenes) after, with no new clipping, overlap, low-contrast text or layout loop; an independent visual QA pass rejected one wording round (a no-usage-charge promise for tools that may bill by usage) and approved the correction. On the release machine all 18 Studio journeys pass (975 assertions across 207 screens) and the offline suite keeps the same environment-only failures as untouched alpha.19 there; Biome reports 0 errors. See [ALPHA20.md](docs/ALPHA20.md).

## 0.2.0-alpha.19 — readable notes with the video open

- **Room to read under the video.** The video pane above a meeting's notes is sized from the area under the tabs — up to 55 %, always leaving the document about 280 px (62 % in cinema), never taller than the 16:9 picture — instead of 45 % of the whole page: at 1366×768 the notes get about 280 px instead of 180. A divider under the video sets its height for the session (drag, or Up and Down; double click or Home for automatic), always leaving the document at least 160 px.
- **Cinema in tall windows.** The notes go beside the video only when the room left for it is wider than tall; a tall half-screen window stacks them instead of drawing black bands around the picture.
- **Captions and speakers follow the picture.** The caption sits right under the letterboxed picture (or over its lower edge), at most three or four lines and 36 em wide, sized from the picture; the speaker chip sits just above it. mpv no longer draws its own subtitles or messages.
- **Primary buttons readable in the light theme.** The `onAccent` colour never applied (QML reads `on` + capital letter as a change handler), so primary buttons and checkboxes painted black on green; renamed `accentInk`. Combo box popups keep a readable highlighted row in both themes and elide long choices.
- **Scroll bars that show** in the notes, transcript and speaker lists, sidebar, Home, Actions, People, Clients, Ask, live notes and pickers whenever there is more to scroll.
- **Smaller fixes.** Player clock at 13 px with hours (1:02:05); an outlined CC switch when off; full-opacity "Sem cliente" chip; readable disabled quick-start card in the setup assistant.
- **Checks.** 766 Studio scenes at 19 window sizes and both themes, plus the reporter's 4K screen at 145 %, rendered before and after: low-contrast texts went from 379 to none and no new clipping or overlap appeared; an independent visual QA pass approved the change. On the release machine the offline suite ran 2,594 passing and 34 failing tests across 248 files (32,663 assertions), the same environment-only failures as untouched alpha.18 there; all 18 Studio journeys pass (975 assertions across 207 screens) and Biome reports 0 errors; the type checks, short of the Anthropic SDK in that machine's `node_modules`, pass in CI. See [ALPHA19.md](docs/ALPHA19.md).

## 0.2.0-alpha.18 — Ask recall, streaming and formatted answers

- **Questions about this week.** Ask prioritizes meetings in the requested local calendar period while keeping relevant older excerpts. Broad questions and keyword misses also read transcript passages within the shared context budget, including when the question and recording use different languages. Answers distinguish meeting dates from deadlines and leave the user's speaker identity unconfirmed unless established.
- **Antigravity streaming.** The subscription CLI now forwards answer deltas before `agy` exits, keeps thoughts and tool output out of the answer, and checks the final result without duplicating streamed text.
- **Markdown in the Studio.** Ask renders headings, emphasis, lists, tables and code during streaming and when reopening conversations. Checked citations open the recording moment; copying preserves the original Markdown. Raw HTML, images and external links remain passive text.
- **Consent for whole transcripts.** When a question may send whole transcripts — a calendar period, no search hit, or one chosen meeting that fits the context budget — the consent card now warns "Esta pergunta pode enviar a transcrição completa das reuniões, não apenas trechos."; the consent key semantics are unchanged.
- **Broad recall gap markers.** Library packs keep one […] gap marker per window jump, so the model no longer reads separate passages as continuous speech.
- **Raw HTML escaped once.** Raw HTML blocks in assistant Markdown are escaped a single time; before, they showed as literal `&amp;lt;` entities.
- **Output callback failures stop the child.** When an output callback (for example `onDelta` while streaming) throws, the CLI child process is stopped at once instead of hanging until its timeout.
- **Checks.** On the release machine the type, desktop type, Biome (0 errors, 587 warnings) and CLI build checks pass, and the offline suite ran 2,560 passing and 68 failing tests across 248 files (32,236 assertions) — 67 environment-only failures (FFmpeg 8.1.3 without libx264, a bun wrapper re-executed without bun mode by child-process fixtures, no strace) and one millisecond-tie flake in a Proton archive test that passes in isolation. Public CI on the same source (PR #10's head) recorded 2,628 offline passes across 248 files (33,041 assertions), the type, desktop type, Biome and build checks, and all 18 Studio journeys (975 assertions; ask-ux 117 across 12 screens). See [ALPHA18.md](docs/ALPHA18.md).

## 0.2.0-alpha.17 — KOrganizer calendar, agy for Gemini, and four fixes

- **KOrganizer calendar.** `calendar.kde` (off by default) reads the calendars checked in KOrganizer from Akonadi's SQLite database, read-only, to name recordings after their meeting and to feed reminders and pre-meeting briefs. Recurring events are expanded in their own time zone, with moved and cancelled occurrences, and declined invitations and all-day entries are left out. Settings: **Agenda e lembretes** and **Calendário**.
- **The Gemini choice runs agy.** Google replaced the Gemini CLI with the Antigravity CLI (`agy`) for personal accounts. The subscription CLI choice `gemini` now runs `agy` whenever it is installed, and the legacy `gemini` only where it is not. Like the other tools that cannot switch their own tools off, it answers only once you accepted that.
- **Installed agents told apart.** Claude Agent and Codex over ACP now say when only the `claude-agent-acp` / `codex-acp` adapter is missing; Gemini over ACP says agy answers through the command line only; OpenCode and agy show as found instead of "not signed in".
- **Sign in with ChatGPT.** The token requests now carry `resource=https://api.openai.com/v1`, which OpenAI requires; without it the sign-in ended with "O ChatGPT não confirmou o login".
- **Proton Drive backup.** Long folder listings (a month with about a hundred recordings) were cut at 100 000 characters and failed as invalid JSON; the output of `proton-drive` is now read whole.
- **Known voices on FFmpeg 8.** Speaker audio is cut with `atrim`, because FFmpeg 8.0's `aselect` let the whole track through.
- **Checks.** See [ALPHA17.md](docs/ALPHA17.md).

## 0.2.0-alpha.16 — the Studio opens on Qt 6.10

- **Studio on Qt 6.10.** Alpha.15's Ask panel named a variable `short`, a word the Qt 6.10 QML engine (the system Qt of Ubuntu 26.04) refuses as an identifier, so the whole Studio failed to load with "Type AskPanel unavailable". The variable is renamed, and a new test refuses declarations and parameters in the Studio's QML and JavaScript named with any word Qt 6.10 reserves, each confirmed against libQt6Qml 6.10.2. The Studio journeys in CI run on PySide6 6.11, which accepts some of these words, so they could not catch it.
- **Checks.** See [ALPHA16.md](docs/ALPHA16.md).

## 0.2.0-alpha.15 — notes during the meeting, AI that completes them, and a redesigned Studio

- **Notes during the meeting.** A notepad saved per capture keeps the moment each line was typed, measured from the start of the recording; editing a line keeps its time, and two windows never overwrite each other. In the Studio the notepad is the page while you record, and **My notes** on the meeting page afterwards. Notes are private files on this computer. CLI: `notes show|edit|path`.
- **AI notes that complete yours, with citations.** Summaries now follow a template: your notes stay as your items under the section they fit, and AI items complete them with what was said, each citing transcript segments; uncertain items are marked, and notes the model did not use are listed instead of dropped. Unknown note or segment ids fail the summary. `summary.md` marks your items with `✎` and every item with the time of its first citation. Existing summaries are unchanged until regenerated.
- **Templates and summary language.** Nine built-in templates (general, 1:1, stand-up, planning, retrospective, sales discovery, incident postmortem, hiring interview, user research) and custom ones as JSON files next to the configuration, with an editor in Settings. Each meeting gets your choice, the default, a template matched from the calendar title, transcript keywords or note headings, or the model's pick in the same request. `summary.language` writes in the conversation's language (`auto`) or a fixed one. Regeneration from the reviewed transcript takes a template, a language and the notes, and saves the choice for that recording; like before, it runs only with Ollama on this computer. CLI: `templates list|show|init|delete`.
- **Ask your meetings.** Questions about one meeting, a person, a client or the whole library, answered only from excerpts and citing every sentence with markers checked against what was sent. A local library index (keyword search, plus meaning-based search through the local Ollama when `assistant.embeddingModel` is set) finds the passages. Providers: Ollama on this computer (default), API keys for OpenAI, OpenRouter, Anthropic (official SDK), Gemini, xAI, Groq, Mistral, DeepSeek, Together or any OpenAI-compatible endpoint, ACP agents (Codex, Claude, Gemini CLI, OpenCode, Kiro, Copilot, Cursor, goose, Qwen, Grok or a custom command) started in an empty folder with a minimal environment that holds no FalaTrace secrets and in their most restrictive mode, every tool permission refused, subscription CLIs run once per question (`claude`, `codex`, `gemini`, `opencode`) in read-only or plan modes; an agent that can still run tools of its own (all but goose and the `claude` CLI) answers only once you accepted that for it in Settings (`assistant.agentToolsAccepted`), and Sign in with ChatGPT. The destination is shown first; anything outside the computer needs consent, Ollama cloud models included. Conversations are kept locally. CLI: `ask`, `library refresh|search`, `assistant status|detect|models|login-chatgpt|logout-chatgpt`.
- **Recipes.** Ten built-in tasks for the assistant (follow-up email, risks, postmortem document, executive summary, next steps, Slack update, open questions, formal minutes, prepare my next meeting, what did I promise) and custom recipes with variables, with an editor in Settings. Meeting titles and names reach the model as data, never as part of the task. CLI: `recipes list|show|run`.
- **People, clients and actions.** People from confirmed speaker names, calendar guests and known voices, with rename, alias, merge and hide; clients from the timesheet catalog, editable with a backup, plus per-recording client choices; every action item (summary actions and unchecked note to-dos) with an open, done or dismissed status that survives regeneration. CLI: `people list|show|rename|merge|alias|hide`, `clients list|show|add|rename|delete|assign`, `actions list|done|reopen|dismiss`.
- **Reminders and a brief.** An optional user service notifies shortly before a Google or GNOME calendar meeting, with **Gravar** or **Pular esta gravação** depending on the recording mode, and up to three lines on what earlier meetings with the same people, series or client left open. A record or skip decision is honoured by the call monitor for that meeting's own call only: never for a call already going on, and a pause set later wins. Calendar ids are stored as salted hashes. CLI: `reminders status|test|install-service|uninstall-service`.
- **Live transcript.** An optional preview while recording, from a separate low-priority FFmpeg tap: Whisper.cpp on this computer, or OpenAI (about US$0.27/h) or Groq (about US$0.04/h) in chunks (prices checked 2026-10-25). With a provider outside this computer, turning it on is consent for every capture's audio, and turning it back on during a capture asks again for that provider. The lines are pruned 30 days after the capture and deleted with the recording. The final transcript is still made after the meeting. CLI: `live show`.
- **Share.** A meeting's notes as Markdown to the clipboard, an Obsidian vault (never overwriting your edits), a Notion page, a Slack webhook or an AI app (ChatGPT, Claude or Gemini on the web, Claude Desktop through the clipboard, or a terminal with `claude`, `codex`, `gemini` or `opencode`), after a preview. Notion, Slack and AI apps need consent each time, bound to the destination the preview showed; a local log records the destination and content hash, never the content. CLI: `share <job-id> --to … [--include summary|summary+notes|full] [--dry-run] [--yes]`.
- **Media retention.** `media.retention` can keep only the audio or only the transcript once the transcript is verified, the jobs are settled, backups are complete and speaker work is done or `media.graceDays` passed. With the archive on, media the archive never registered is kept until `falatrace archive backfill` registers it. Notes, transcript, summaries, questions and sharing keep working; remote and backup copies are never touched. CLI: `media status|retention|remove`.
- **Faster first notes.** With local processing, `processing.fastPath` processes a recording as soon as it stops. A clickable "Notas prontas" notification opens the meeting in the Studio through `falatrace://` links (`studio open`). First-use milestones (setup, first recording, first summary) are recorded locally, never sent.
- **A redesigned Studio.** A sidebar with Home, Actions, People, Clients and the meetings grouped by day, with search through the transcripts. A meeting opens on its notes (your lines and the AI's, citations that play the moment, actions you can tick, the template chip and **Generate again…**), with the transcript, speakers and agent access on tabs and the player in a strip below. Starting a recording opens the notepad, with an optional live transcript beside it. Home lists the next meetings with their brief and record or skip choice, the open actions and the first-notes card. Ask opens beside any page (Ctrl+J), and **Send** shares after a preview. A shortcuts dialog (F1). Tooltips show plain text.
- **Watching the recording.** A video recording shows **Watch the recording** with a film tile and opens with the video expanded; an audio-only one shows **Listen to the recording**. Cinema mode puts the notes beside the video on a wide window, or below it; full screen (F or a double click) keeps the captions and the speaker overlay, and Esc leaves it first. Citations seek and keep the size.
- **Settings for the new features.** Six new sections (notes and summaries, Ask and recipes, calendar and reminders, live transcript, sharing, privacy and retention), sixteen in all, in three groups. Every provider or agent choice says in one line what leaves the computer and what it costs. Keys for the assistant presets, `NOTION_TOKEN` and `SLACK_WEBHOOK_URL` are saved write-only and tested with one read-only request. The reminders service can be applied and disabled there.
- **Setup quick start.** **Quick start (recommended)** goes straight to the review with audio only, processing on this computer, the fast path on and automatic recording off. **Download what is missing** starts the Whisper and Ollama downloads early, with their size and an estimated time; Finish waits for them and can finish by itself when they end. **Record a 1-minute test** records a short conversation that stops by itself and opens the meeting; Home shows how long the first notes took.
- **Speaker names.** After a diarization, the microphone track of FalaTrace's own captures suggests the account's name for the speaker heard there while the computer is quiet (local only). **Sugerir nomes…** in the Speakers tab can also send the diarizer's turns to the configured summary model, after showing where they go, to find names said in the conversation; a suggestion is kept only when its quote is a literal excerpt that contains the name. **Usar** prefills the review and **Aplicar sugestões** saves one human revision. CLI: `speakers suggest|queue|status`.
- **Known voices, on this computer.** With `speakers.voices` on and voice recognition downloaded from Models (about 48 MiB: the sherpa-onnx runtime and the 3D-Speaker ERes2Net model, both Apache-2.0, pinned by size and SHA-256 and never a project dependency), confirmed names teach a 512-number signature per person, and later recordings suggest "voz · 78% de semelhança" when a person is clearly closest. Signatures only, never audio; `falatrace voices` lists and deletes them. Off by default.
- **Google Calendar, directly.** With an OAuth desktop client of your own Google Cloud project (`google.clientId` and `GOOGLE_CLIENT_SECRET`) and **Connect Google account** in Integrations (or `falatrace google connect`), a call's meeting title comes from Google before the GNOME calendar, and a conversation request also carries the names invited to the recording's event. PKCE on `127.0.0.1`; only the refresh token is kept, privately, and **Disconnect** revokes it. Scopes: `openid email calendar.events.owned.readonly`.
- **Simpler CLI help, in Portuguese.** `falatrace help` opens with a one-line pitch and lists commands by task (record, process, notes, ask, people and actions, share, configure, services, advanced); details moved to `falatrace help <command>`. Streamed answers are made terminal-safe.
- **Fixes from the final review.** Ollama cloud models count as leaving the computer (consent asked, no fast path, never labelled "neste computador"), also through a custom API on this computer; changing a custom ACP agent's arguments asks for consent again; the **Generate notes…** consent names the meeting notes it sends; Ask's consent counts the meetings instead of showing NaN; retention never deletes media the archive never registered, and a stale running regeneration no longer keeps media forever; a capture's notes stay reachable from its recording beyond the 2,000-file scan, and the capture's stop stores where its media ends; a fast-path job is no longer stranded by its unit's 90-minute limit; planning new notes no longer outlives the Studio's 30-second request limit; a recording at its 32-request limit says so; turning notes or live on in Settings takes effect without a restart; in the Studio, the template picker opens inside the window and lists are read again on each opening, actions that need removed media are off everywhere, window shortcuts leave the focused control its own keys, Ask's consent and problem cards stay in view with the focus, Tab leaves the notepad and other multi-line inputs, and the warning notice is readable in both themes.
- **Other fixes.** Local processing no longer waits forever for a call monitor that is not installed; deleting a job also deletes its calendar link, its live transcript, the conversations about it and its share log; a remote processing plan no longer claims to send the notes (a remote worker never receives them); a stopped legacy recording whose job could not be queued is returned with a warning instead of a failed stop (the alpha.14 known issue).
- **Docs.** A shorter README with real screenshots of the new Studio, and new guides: [notes and templates](docs/NOTES-AND-TEMPLATES.md), [assistant](docs/ASSISTANT.md), [people, clients and actions](docs/PEOPLE-CLIENTS-ACTIONS.md), [reminders and live transcript](docs/REMINDERS-AND-LIVE.md), [sharing](docs/SHARING.md), [privacy and data](docs/PRIVACY.md), [evidence and limits](docs/EVIDENCE-AND-LIMITS.md) and [development](docs/DEVELOPMENT.md).
- **Checks.** 2,583 offline tests, 0 failures across 243 files (32,550 assertions), including a guides test that ties the README, quickstarts and guides to the code (links and anchors, cited commands and flags, Studio button labels, provider, template and recipe tables, data locations), plus type checks, the desktop type check, Biome (0 errors) and the CLI build. All 18 Studio journeys pass with the real QML offscreen (205 screens, 955 assertions), every step waiting for the state it needs instead of a fixed delay: settings 279, process 31, agent 11, desktop-ui 16, local 43, scope 13, planner 12, heavy 5, speakers 36, retention 35, notes 61, live 37, ask 97, home 42, entities 47, share 42, templates 98, video 50. Providers, agents, calendars, Notion, Slack and AI apps were exercised only against fakes; voice matching only on the sherpa-onnx sample voices (3 of 3 people recognized), not on Portuguese speech. See [ALPHA15.md](docs/ALPHA15.md).

## 0.2.0-alpha.14 — everything configurable from the Studio

- **First-use assistant.** Six steps (language and consent, capture with a five-second audio test, processing presets with model downloads and the OpenAI key, automatic recording, review, services). Nothing is saved or installed before Finish, the OpenAI key included, and the first save writes every explicit choice.
- **Settings for every option** in ten sections, including the remote worker, OBS, archive, Proton Drive, S3, timesheet, AI context, calendar, retention and visual review limits. Path fields get a native picker; diagnostics link to the section that fixes each problem.
- **API keys in the Studio.** Keys are saved write-only to a private `secrets.env` next to the configuration, reach background processing, and can be tested against the provider (model list only) and removed. The CLI gains `falatrace keys status|set|remove|test`. Diagnostics explain session-only keys, readable key files and shadowed keys; a rejected legacy key file is never used, even through a service's environment.
- **Model downloads on request.** Official Whisper models are downloaded in the background and verified by size and SHA-256, and count as installed only after that check; the Ollama model is pulled only from an Ollama on this computer. Running downloads and pulls can be cancelled. CLI: `falatrace models list|download|ollama-pull`.
- **Services and timers.** Apply, restart or disable the call monitor, tray and the processing, archive and Proton backup timers, with next and last runs and a warning when a service still uses an older configuration. Desktop notifications when processing finishes or fails (`processing.notifyOnCompletion`).
- **Process any recording.** **Process…** shows the plan (create, queue or retry), duration and where transcription and summary run, names the remote worker, marks destinations that leave the computer, and queues only after consent bound to that plan and worker.
- **Connect an assistant.** For an active agent grant, the AI access dialog shows the command that registers FalaTrace's MCP server with Claude Code, Codex CLI or Gemini CLI, with one server name per grant. Nothing is installed or run by the Studio.
- **English interface.** The Studio follows the system language (Portuguese or English) or `studio.language`; bridge messages are translated too, and a test keeps every string covered.
- **Configuration backups.** Restore, export without keys (never over the configuration in use) and import into the draft. The 20 most recent backups are kept.
- **Install from source.** `make install-studio` and `make uninstall-studio` add and remove the Studio, `recording-studio` launcher, menu entry and icon; `run.ts` falls back to the system Qt headers.
- **Fixes.** The automatic backend follows the configured recording backend; a legacy recording can be stopped from the Studio; compiled binaries generate correct service commands; an unknown `backend` value is refused when the configuration loads; an IPv6 remote worker reaches rsync and sshfs in brackets; unused `features` defaults were removed.
- **Docs and checks.** New [quickstart](docs/QUICKSTART.md), [configuration reference](docs/CONFIGURATION.md) and [example configuration](docs/config.example.json). CI runs Biome on the new modules and the offscreen Studio journeys with PySide6 pinned by hash.

## 0.2.0-alpha.13 — Studio settings and first-use setup

- Add a **Configurações** dialog to the Studio with four tabs: automatic recording (per-app switches, mode, timing), capture and audio (backend, devices listed from PipeWire/PulseAudio, encoder, profile, recordings folder), processing and AI (transcription/summary providers, models, Ollama URL, local/remote, automatic processing) and services and diagnostics. It opens once automatically when no configuration exists.
- Saving publishes only the changed fields from an explicit allowlist, with the existing revision check, private backup and preservation of unknown keys and secrets. API keys are reported as present/absent with their source, never read or written by the Studio.
- Read-only diagnostics check FFmpeg, Whisper.cpp and its model file, Ollama on loopback with installed models, API key presence and the recording backend, without recording, transcribing or contacting external hosts.
- Apply/restart or disable the call monitor and (re)install the tray from the Studio; refused during an active capture. Diagnostics flag a monitor running with an older configuration or a stale recordings folder. Generated units now prefer the stable `~/.local/bin` link of the running release.
- The previous privacy screen remains available as **Rotas e privacidade…**.

## 0.2.0-alpha.12 — more call apps and a redesigned Studio

- Rebuild the Studio presentation with a single-file component system (buttons, fields, chips, cards, dialogs and inline SVG icons) on the FalaTrace tokens; follow the desktop color scheme and keep the manual light/dark switch.
- Open on a library overview with counts, recent recordings and first-use guidance; empty, loading, error and disconnected states explain what happened and offer the next action.
- Keep capture state, **Gravar…**/**Parar captura** and **Pausar novas gravações**/**Retomar automação…** in the header; capture consent keeps Cancel focused by default.
- Recording view: metadata chips, recording actions in the header, a wider tabbed panel, transcript segments with inline review, a plain-text structured summary with source-time buttons and a structured AI-context view (copying still exports the original JSON). Model and user text are never rendered as rich text.
- Keyboard: the library list joins the Tab order (arrows move, Enter/Space open) and recent-recording cards are focusable.
- Consent, budgets, stale-response guards, the bridge protocol and test-referenced IDs/functions are unchanged. Verification and limits: [UX verification](docs/UX-VERIFICATION.md#studio-redesign--unreleased).
- Load the Studio library faster: meeting titles are read with bounded concurrency, concurrent library reads (forced or not) share one build and a redundant revision check was removed (283 recordings: ~5.5 s → ~1.65 s; identical output). At startup the Studio shows the last complete list from a private presentation-only snapshot (~0.2 s) and replaces it with the fresh list.
- OpenAI summaries size their input to the chosen model's context window, measured in UTF-8 bytes so a single request cannot exceed it in any language (unknown models assume 128k tokens). Meetings longer than the 24k-character default no longer fail as a refused paid multi-request split; checkpoints saved under the earlier budget are reused. Ollama keeps the configured character budget; the explicit paid-budget guard is unchanged.
- Raise the OpenAI summary output cap to 16,384 tokens for reasoning models and report a truncated reply explicitly.
- Default OpenAI summary and timesheet classification model: `gpt-6-luna` (was `gpt-4o-mini`). Existing configurations and recorded jobs keep their model.
- The About dialog shows the installed release directory and commit from its manifest, so local builds with the same version are distinguishable.
- Fix a Studio freeze of ~15–20 s after the library loads: recent recordings were sorted with `Date.parse` on numeric timestamps, which fell back to Qt's slow date parser for every comparison (and left the order wrong). The packaged Studio now also requests the saved library on connection, keeps it when a fresh list fails, and creates the snapshot directory when missing.
- Automatic call detection recognises more apps through one explicit allowlist (`src/calls/apps.ts`): Chromium, Google Chrome, Brave, Microsoft Edge, Vivaldi, Opera, Firefox, the native Zoom client and Teams for Linux are on by default; Discord, Signal, Telegram and Element are opt-in (`callDetection.apps.<id>: true`) because they also carry personal calls. Matching stays exact by process binary/name/ID; Electron apps that announce themselves as "Chromium input" (ChatGPT, editors) are not treated as Chromium, and Snap Chromium is told apart from Chrome on the shared `chrome` binary. Existing app switches are preserved and older network probes remain accepted. Fixture coverage only; native acceptance per app is still pending.
- OpenAI summary limits recognise the verified `gpt-4.1` (1,047,576 tokens) and `gpt-5`/`gpt-5-mini`/`gpt-5-nano` (400,000) context windows.

## 0.2.0-alpha.11 — reviewed source, exports and Studio summary consent

- Add revision-bound transcript/speaker corrections and undo, reviewed consumers and snapshot-bound JSON/Markdown/SRT/WebVTT export.
- Compose explicit local summary plan, destination/input/cost disclosure, consent, generation and cancellation in the Studio; preserve disabled settings and separate frame consent.
- Bind visual evidence to reviewed revisions, reject summary redirects and protect legacy processing from stale writes.
- Preserve configuration through onboarding save/cancel/conflict/recovery; add non-executable removal planning without claiming unified deletion.
- Candidate verification: 759 offline tests, six checks and 8 Qt summary journeys; synthetic inference does not establish real model/capture quality. See [alpha.11 scope](docs/ALPHA11.md).

## 0.2.0-alpha.10 — experimental transcript, audio and title fixes

- Keep verified local transcripts available after later summary failure, with explicit artifact readiness and provenance; never implicitly reprocess on retrieval.
- Refuse paid transcription dispatch for complete digital silence or unknown measurement, preserving the original media; retain short/quiet/late signal eligibility.
- Recover eligible cancelled startup without overlapping captures; surface selected/default audio warnings without automatic retargeting.
- Flush the audio-only FFmpeg output to avoid startup buffering; synthetic PCM/duration/track metadata remain equal to control.
- Preserve existing Studio titles or show date/time/timezone fallback, update headers safely and distinguish older displayed content from current processing.
- Frozen behavior candidate: 607 offline tests passed in one aggregated suite. See [alpha.10 scope and verification limits](docs/ALPHA10.md). Source-only Linux; follow-default/headsets and full native downstream remain unqualified.

## 0.2.0-alpha.9 — experimental detector and Studio reading fixes

- Preserve a known PipeWire node state when a delta omits it; explicitly invalid or unknown state still fails closed. Persisted monitor state must be a string.
- Decode streamed UTF-8 across byte boundaries and enforce the existing 16 MiB parser limit in bytes.
- Keep long captions readable in a bounded scrollable area; improve keyboard focus, two accessible field names, contrast and the footer in short windows.
- Distinguish missing or unresolved media from recording availability; no automatic capture, provider dispatch, retry or driver changes.
- Add synthetic detector, parser and missing-source regressions. The consolidated candidate passed 562 offline tests; these are the frozen candidate results, separate from release checks and CI.
- A deliberately paused synthetic H264 frame was visually confirmed on one AMD/Wayland setup. Forced llvmpipe remained unreliable; broader playback, native capture, physical audio/AVsync, assistive technology and real model quality remain unqualified. See [alpha.9 scope](docs/ALPHA9.md).

## 0.2.0-alpha.8 — experimental caption UI fix

- Keep the caption preference operable during missing-track/loading states; focused Space toggles captions instead of playback.
- Prefer existing segment captions, with a reviewed, explicitly automatic/partial fallback from existing timed diarizer utterances.
- Preserve canonical transcript and speaker artifacts; approximate block text never becomes caption text.
- No automatic provider dispatch, generation, capture, remote-worker repair or acoustic quality certification.

## 0.2.0-alpha.6 — experimental source alpha

- Default omitted timesheet automation and AI classification flags to false, including existing enabled profiles; preserve explicit choices and configuration bytes.
- Keep a pending native-build marker through failure or interruption; retry compilation before execution and clear the marker only after a new regular output exists. Verification covers one serial build runner.
- Resolve exact client codes before aliases; preserve punctuation-distinct codes and refuse ambiguous normalized matches.
- Remove stale client context only after checking a regular file's complete generation marker and identity; preserve unmarked, unreadable unknown and symbolic-link files.
- Document the existing optional local time-entry catalog with custom client/task identities, empty initial catalogs and preserved legacy identifiers. No corporate submission adapter is added.
- Show the running Studio version and local build ID in About, with the connected CLI version and a mismatch notice; align MCP version metadata with the package. Published-version status is not checked over the network.
- Reviewed candidate: 486 offline tests passed, 0 failed, 3,835 assertions across 81 files in 108.98 seconds. See [alpha.6 scope and validation limits](docs/ALPHA6.md). Source-only Linux release; no extra dependencies, bundled models/native runtimes or public binaries.

## 0.2.0-alpha.5 — experimental source alpha

- Persistent, explicit grants for named agents and selected recordings; separate frames-only installation opt-in for current/future registered media, with pause, revocation and operator exclusions.
- Local JPEG retrieval with verified/unknown timestamps, source hashes, private TTL and lifetime installation budgets. No implicit grants or provider authentication claims.
- Separate OpenAI/Google analysis adapters, disabled by default; partial observations, without complete-summary regeneration or durable visual memory.
- Studio navigation, fixed consent/error actions, visible keyboard focus and immediately accessible capture stop.
- Equivalent Portuguese and English landing pages with accessible language links and honest experimental limits.
- 447 offline tests passed. Synthetic fixtures/stub transports do not certify native capture, actual model quality or billing. No extra dependencies or public binary distribution.

## 0.2.0-alpha.2 — experimental source alpha

Production Studio visual consent/adapter/summary path with persistent root guard; Opus-reviewed findings fixed and offline/synthetic validation documented. No installed-model/capture quality certification, or redistributed binaries.

# 0.2.0-alpha.1 — experimental source alpha

- Add source-margin identity, dark/light Studio themes, compact layout, deliberate capture/resume confirmation and stale-response/focus guards.
- Preserve CLI structured output and add journey-level UX verification with synthetic Qt renders.
- Introduce FalaTrace branding and an MIT license for author-owned code; preserve legacy recording-cli configuration/state identifiers.
- Preserve existing configuration on init and separate installation from privileged OS dependencies; uninstall keeps data.
- Default fresh installs to explicit local processing with automation disabled.
- Retain failed media and unknown content; invalidate derived memory before local deletion and report preserved remote scope.
- Add source/parameter fingerprints, private atomic artifacts and fail-closed transcript cache.
- Add bounded long-summary chunks with resumable checksums and global transcript references.
- Add opt-in internal transcript-linked visual selection, budget ledger, selective extraction and explicit frame TTL.
- Propagate cancellation and remove hidden SDK retries; preserve review warnings/provenance.
- Include offline synthetic regression, benchmark and scripted demonstration tools.

Native capture/desktop compatibility and semantic model quality are unvalidated in real environments. Visual selection is an internal API without a CLI toggle. No binary/model/native-runtime distribution is part of this release.

## 0.2.0-alpha.4

- Shareable MIT FalaTrace skill with real command/output references, bounded retrieval, explicit-consent visual guidance and synthetic contract validation.
- Version/help use the package version; previous alpha.3 tag remains unchanged.

## 0.2.0-alpha.3

- Transcript-first scoped review, persistent policy/consent/attempt guards and processing admission. Call-light remains opt-in; native/model/call-performance limits remain explicit.
