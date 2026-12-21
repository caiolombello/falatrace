# FalaTrace for macOS, built from source on the user's Mac (docs/MACOS.md › Homebrew).
#
# Built locally, so nothing is quarantined and Gatekeeper never asks. Homebrew only installs formulas
# from a tap: copy this file into a local tap (`brew tap-new`) or into a GitHub tap repository.
#
# HEAD only (it builds `main`, which needs the macOS support merged) until a tagged release includes
# macOS support; then add, for that tag:
#   url "https://github.com/caiolombello/falatrace/archive/refs/tags/vX.Y.Z.tar.gz"
#   sha256 "<shasum -a 256 of that tarball>"
class Falatrace < Formula
  desc "Records, transcribes and summarizes meetings on your own Mac"
  homepage "https://github.com/caiolombello/falatrace"
  license "MIT"
  head "https://github.com/caiolombello/falatrace.git", branch: "main"

  # swiftc for the capture helper comes from the Xcode Command Line Tools, which Homebrew requires.
  depends_on "bun" => :build
  depends_on "ffmpeg"
  # Process taps (system audio) exist from macOS 14.2 on.
  depends_on macos: :sonoma
  depends_on "qtbase"
  depends_on "qtdeclarative"
  depends_on "qtmultimedia"
  depends_on "qtsvg"
  depends_on "whisper.cpp"

  def install
    system "bun", "install", "--frozen-lockfile"
    system "bun", "build", "--compile", "src/cli/index.ts", "--outfile", "dist/falatrace"
    # FalaTrace.app with the CLI and the capture helper inside; Qt stays Homebrew's (--system-qt).
    system "bun", "run", "src/macos/dmg.ts", "--app-only", "--system-qt", "--out", prefix
    bin.install_symlink prefix/"FalaTrace.app/Contents/Helpers/falatrace"
  end

  def caveats
    <<~EOS
      FalaTrace Studio is at:
        #{opt_prefix}/FalaTrace.app
      To find it in Spotlight and Launchpad, link it into ~/Applications:
        ln -sfn #{opt_prefix}/FalaTrace.app ~/Applications/FalaTrace.app

      The CLI and the capture helper are inside the app:
        #{opt_prefix}/FalaTrace.app/Contents/Helpers/
      The first recording asks for the Microphone and System Audio permissions (and the calendar,
      if used). The app is signed ad hoc here, so macOS asks again after each upgrade.

      Detect meetings from login:   falatrace calls install-service
      Open the Studio at login:     falatrace studio autostart on
      After each upgrade, run `falatrace calls install-service` again (it names this version's path).
    EOS
  end

  test do
    assert_match "FalaTrace", shell_output("#{bin}/falatrace --version")
  end
end
