# FalaTrace 0.2.0-alpha.23

Native Linux installers for **Ubuntu 26.04 amd64** and **Fedora 45 x86-64**, including Studio, the desktop entry and the standalone CLI. The system package manager resolves the runtime dependencies. Git, a compiler and a separate Bun installation are no longer required. For local AI, install whisper.cpp and Ollama separately and choose models in the wizard.

[Installation, signatures, updates and rollback](https://github.com/caiolombello/falatrace/blob/v0.2.0-alpha.23/docs/LINUX.md) · [Mac DMG remains at alpha.22](https://github.com/caiolombello/falatrace/releases/tag/v0.2.0-alpha.22)

Linux signing key fingerprint — `AB7D A480 9F66 C52D 7B36 6844 E7AA 0F1C A1E8 1A98`. Detached OpenPGP signatures accompany downloads. The RPM also has an embedded signature. APT and DNF channels are optional.

## Verification and limits

- Both distributions in isolated containers. Installation, upgrade from a synthetic revision 0 to revision 1 of the same alpha, CLI version, Qt Studio startup under Xvfb with its packaged backend, then removal with a preserved user fixture.
- Fedora 45 with systemd, PipeWire and WirePlumber in an isolated session. A simulated Firefox audio stream triggered automatic start and stop. The final recording contained mixed, microphone and desktop FLAC tracks over 34 seconds. With a virtual output switch, microphone tone stayed at 330 Hz while desktop audio changed from 660 to 990 Hz.
- No hardware headset, graphical package installer, real call or model quality test. Desktop notifications failed in the headless session. Other distributions, architectures and capture backends remain unverified.
- The landing pages now use falatrace.com and provide separate English and Portuguese links and social previews.

Finish recordings and jobs before upgrading. The packages leave personal data and user services alone. Disable enabled services in Settings before removal. For rollback, uninstall the native package and return to the [alpha.22 source release](https://github.com/caiolombello/falatrace/releases/tag/v0.2.0-alpha.22).
