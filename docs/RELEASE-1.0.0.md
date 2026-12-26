# FalaTrace 1.0.0

The first version without the alpha label. It closes the scope FalaTrace set for itself on Linux and makes deletion complete. It does not add new claims: what was not tested before and was not tested now is listed under [limits](#limits).

[Install on Ubuntu 26.04 or Fedora 45](LINUX.md) · [Changelog](../CHANGELOG.md) · [Mac download, still alpha.22](https://github.com/caiolombello/falatrace/releases/tag/v0.2.0-alpha.22)

## What changed since alpha.23

- **Deleting a recording removes everything derived from it.** Notes, choices, revisions, reviewed summaries, managed exports, speakers, subtitles, frames, action states, client choice, calendar link, live transcript, share log, conversations about it and caches are deleted for good. The media and the published results go to the Trash. Before, notes, action states, client choices, revisions and exports stayed behind.
- **Deletion in the Studio and the CLI.** **Delete recording…** in the meeting's menu, and `falatrace library delete <job-id> --yes`. Until now only the terminal interface could delete. The confirmation says what is erased and what stays elsewhere, and holds only for the file that was shown.
- **Deletion is refused** while the recording is being captured, processed or backed up. If something cannot be deleted, the recording stays listed so you can try again.
- **Gemini Transcribe 1.** `gemini-transcribe-1` is the default model of the Gemini provider. It takes recordings up to 2h30. Transcripts have speakers only up to 14 min 50 s; longer ones have word times without speakers. `gemini-3.5-transcribe` can still be set in `transcription.geminiModel`.
- **Updated dependencies.** `ws` 8.23.4 replaces a version with a published advisory. The OBS client and the OpenAI SDK are current, and `crypto-js` is gone.
- **Stable releases.** The Linux build and signing workflow accept versions without a suffix and publish them as the latest release.

## What 1.0 promises

Within 1.x, documented settings, commands and `--json` fields keep working. Breaking one needs 2.0. Settings, recordings and data folders from 0.2 alphas are used as they are, without a migration step. Names that still say `recording-cli` stay.

Visual review of frames, frame access for agents and known voices are still experimental and can change within 1.x. None runs by itself: each visual review needs your consent, an agent needs access you grant, and known voices are off by default.

## Verification

Local checks on Fedora 45, with synthetic data and no real recording, account or network service:

- Offline suite: 2,761 tests passed and 7 were skipped because they need macOS. One test needs `strace` and ran in a Fedora container.
- Studio: all 18 offscreen journeys passed, including deletion, against synthetic bridges.
- Packages: in clean Ubuntu 26.04 and Fedora 45 containers, both were installed, upgraded from the published alpha.23, started the Studio, went back to alpha.23 and were removed. The configuration file was still there after the removal and after going back.

## Limits

- No real call, hardware headset, graphical package installer or physical desktop was tested for this release. Automatic recording was last exercised in [alpha.23](ALPHA23.md), with a simulated call and virtual audio.
- Providers, agents, sharing destinations and OBS were tested against fake servers and programs. Transcription, summary, speaker and voice quality were not measured.
- Screen readers were not tested.
- macOS keeps the alpha.22 DMG: Apple Silicon, not notarized. Deletion and the other changes above reach the Mac only from source until a new DMG is built.
- Deleting a recording is local. Remote, archive and backup copies, files exported to your own folders and anything already sent stay ([details](PRIVACY.md#deleting-a-recording)).

## Upgrade and rollback

Finish recordings and processing first. Open the new package in the system installer, or use the [APT or DNF channel](LINUX.md#atualizações-opcionais--optional-updates). To go back, install the [alpha.23](https://github.com/caiolombello/falatrace/releases/tag/v0.2.0-alpha.23) package with `sudo apt install --allow-downgrades ./<package>.deb` or `sudo dnf downgrade ./<package>.rpm`. Your data stays, except recordings you deleted.
