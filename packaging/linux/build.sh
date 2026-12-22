#!/usr/bin/env bash
# Run in the matching builder with a clean source tree, locked node_modules and /out.
set -euo pipefail
export LC_ALL=C.UTF-8
test "$(uname -m)" = x86_64
echo "f05d28a3862f4b84395c7fa32480b835dd47482e80b7e7a49a115227f0c06083  $(command -v bun)" | sha256sum -c -
version=$(bun -p 'require("./package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-alpha\.[0-9]+$ ]]
native=${version/-/\~}
rev=${REVISION:-1}
[[ $rev =~ ^[0-9]+$ ]]
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
p=packaging/linux
usr=$root/usr
bun run build:standalone
bun run desktop:build
install -Dm755 dist/falatrace "$usr/bin/falatrace"
install -Dm755 dist/desktop/recording-studio "$usr/lib/falatrace/recording-studio"
install -m755 "$p/recording-studio" "$usr/bin/"
ln -s recording-studio "$usr/bin/falatrace-studio"
install -Dm644 -t "$usr/share/falatrace/qml" src/desktop/*.{qml,js}
install -Dm644 docs/assets/falatrace-avatar.svg "$usr/share/icons/hicolor/scalable/apps/falatrace-studio.svg"
mkdir -p "$usr/share/applications"
entry=$usr/share/applications/recording-studio.desktop
bun -e 'import {desktopEntry,installPaths} from "./src/desktop/install.ts";process.stdout.write(desktopEntry(installPaths({INSTALL_PREFIX:"/usr"})).replace(/^X-FalaTrace-Installed=.*\n/m,""))' > "$entry"
desktop-file-validate "$entry"
licenses=$usr/share/doc/falatrace
install -Dm644 -t "$licenses" LICENSE THIRD-PARTY-NOTICES.md "$p/"*.txt
{ echo "Bun 1.4.5 in /usr/bin/falatrace. See runtime.txt for relinking."; tail -n +9 packaging/macos/licenses/Bun.txt; } > "$licenses/Bun.txt"
test "$("$usr/bin/falatrace" --version)" = "FalaTrace $version"
if command -v dpkg-deb >/dev/null; then
  # Minimal Ubuntu images exclude /usr/share/doc except the standard copyright file.
  cat "$licenses"/{LICENSE,runtime.txt,THIRD-PARTY-NOTICES.md,standardwebhooks.txt,Bun.txt} > "$licenses/copyright"
  mkdir "$root/DEBIAN"
  cat > "$root/DEBIAN/control" <<END
Package: falatrace
Version: $native-$rev
Architecture: amd64
Section: sound
Priority: optional
Maintainer: FalaTrace <caiolombello@users.noreply.github.com>
Homepage: https://falatrace.com/
Installed-Size: $(du -sk "$usr" | cut -f1)
Depends: $(cat "$p/deb-depends")
Description: Meeting recorder with audio-linked notes (experimental)
 FalaTrace Studio and CLI. Local AI engines and models are optional downloads.
END
  chmod 755 "$root"
  dpkg-deb --build --root-owner-group "$root" "/out/falatrace-$version-ubuntu26.04-amd64.deb"
else
  mkdir -p "$usr/share/licenses"
  mv "$licenses" "$usr/share/licenses/falatrace"
  rpmbuild -bb --define "_binary_payload w9.zstdio" --define "stage $root" --define "native_version $native" --define "revision $rev" \
    --define "deps $(cat "$p/rpm-requires")" "$p/falatrace.spec"
  cp "$(rpm --eval '%{_rpmdir}')"/x86_64/falatrace-"$native"-"$rev".fc45.x86_64.rpm "/out/falatrace-$version-fc45.x86_64.rpm"
fi
