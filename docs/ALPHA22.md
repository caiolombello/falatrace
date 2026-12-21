# FalaTrace 0.2.0-alpha.22

Experimental release that brings FalaTrace to macOS. It records audio and the screen, detects calls, runs its background work, shows notifications and reminders, reads the macOS Calendar and opens the Studio as a Mac app. Linux behaviour is unchanged. Installation, permissions and limits on macOS are in [MACOS.md](MACOS.md) (in Portuguese).

## Changes

**Recording on macOS.** A native Swift helper (`FalaTrace Helper.app`) captures the microphone and the system audio through Core Audio process taps, on macOS 14.2 or newer.

**Screen recording on macOS.** Off by default. *Tela e áudio* (`--backend screen`) records the whole display where the window in use is when the recording starts, in H.264 up to 2560×1440, next to the same audio tracks. A recording started by hand is refused when the screen cannot be recorded; an automatic one goes on with a black picture and says so.

**Call detection.** The helper watches for calls in Chrome, Brave, Edge, Orion, Safari, Zoom, Teams and Slack. As on Linux, automatic recording is opt-in and the signal does not identify the calling service.

**Background work through launchd.** Capture, processing, speakers, subtitles, the live transcript, model downloads, media retention, the archive and Proton backup timers, the call monitor and the reminders run as launchd jobs instead of systemd units.

**Notifications and reminders.** Notices come from the helper, with buttons: "Notas prontas" opens the recording in the Studio, and a reminder before a meeting offers to record or skip it.

**macOS Calendar.** `calendar.macos` (off by default) reads the accounts added to the Mac's Calendar through EventKit, to name recordings and feed the reminders.

**Voice recognition on Apple Silicon.** The sherpa-onnx runtime for `darwin-arm64` is pinned next to the Linux one. On both systems the pinned ERes2Net model now follows the file its publisher replaced on 2026-11-19: **voices learned with the earlier file have to be learned again.**

**The Studio as a Mac app.** `make install-studio` installs `~/Applications/FalaTrace.app`, API keys are kept in the Keychain, and `falatrace studio autostart on` opens it at login.

**Raycast extension.** `integrations/raycast` searches meetings and action items and controls recording from Raycast. It is installed from source, not from the Raycast Store.

**A DMG to download.** `FalaTrace-0.2.0-alpha.22.dmg` is a self-contained app for Apple Silicon and macOS 14.4 or newer, built by `make release-dmg` from the official Qt 6.12.1 and Bun 1.4.5. It carries their licence texts, where their source is and how to replace the LGPL parts (`Contents/Resources/Licenses`). It is not notarized: macOS blocks it the first time, and [MACOS.md](MACOS.md#gatekeeper) shows how to open it.

**Build your own package.** `make dmg` builds a self-contained app for the Mac it runs on, and `packaging/homebrew/falatrace.rb` builds `main` from a local tap. `make signing-identity` creates an optional self-signed identity, so macOS keeps the permissions across rebuilds.

## Verification

On a Mac (macOS 27, Apple Silicon) the offline suite ran 2,730 passing, 7 skipped and no failing tests across 258 files. The type checks, Biome (0 errors) and the CLI build pass, and the heavy regression subset gave 96 passing, 1 skipped and none failing. Public CI runs the install, type checks, lint, offline suite, build and the 18 Studio journeys on Linux, on the pull request.

On the same Mac, with real audio and real system services: a real call was detected, recorded (microphone and system audio) and processed; notification buttons and clicks reached FalaTrace; calendar events were read; a live transcript followed Portuguese speech; a reminder for a made-up event started a recording from its button; model downloads finished and were cancelled; the screen was recorded with microphone and system audio through the installed helper, with the picture 57 to 117 ms behind the sound in twelve flashes with a beep (part of it is the test's own delay), and a start without the permission was refused with the reason; the background agents installed, ran and uninstalled; and the app in a locally built DMG opened, connected to its bundled CLI and played a video.

## Limits

- Screen recording on macOS takes a whole display: no window or region, and it does not follow you to another display.
- The DMG is for Apple Silicon only.
- The app is not notarized. Gatekeeper blocks the DMG the first time it opens.
- FFmpeg and whisper.cpp are installed separately (`brew install ffmpeg whisper-cpp`).
- Not verified: Intel Macs, macOS versions before 27, several displays, a real `brew install`, the Gatekeeper prompt on a downloaded DMG, capture with the helper bundled in the DMG, signing with the local identity, reminders for a real calendar event, and real archive or Proton uploads from macOS.
- With ad hoc signing (the default), macOS asks for the permissions again after the helper is rebuilt.
- Everything listed in [ALPHA15.md](ALPHA15.md#limits) still applies.

## Installation and rollback

On Linux, same as alpha.21: update only when no capture or processing is active, and reconnect existing MCP sessions to use the new executable. Configurations, data and services are unchanged; only learned voices have to be learned again. On macOS, follow [MACOS.md](MACOS.md). Alpha.21 remains available for rollback on Linux; it does not support macOS. This document describes the release, not an installed-state receipt.
