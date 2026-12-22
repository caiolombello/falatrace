#!/usr/bin/env bash
# Run ONLY inside a disposable, clean runtime container. /packages/{0,1} carry both revisions.
set -euo pipefail
test -e /.dockerenv || test -e /run/.containerenv
test ! -x /usr/bin/falatrace
version=$1
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends xvfb libgl1-mesa-dri fonts-dejavu-core /packages/0/*.deb
  apt-get install -y --no-install-recommends /packages/1/*.deb
  dpkg-query -W falatrace | grep -F "${version/-/\~}-1"
else
  dnf install -y xorg-x11-server-Xvfb mesa-dri-drivers dejavu-sans-fonts /packages/0/*.rpm
  dnf install -y /packages/1/*.rpm
  rpm -q falatrace | grep -F "${version/-/\~}-1"
fi
runuser -u nobody -- bash /packages/smoke.sh "$version"
mkdir -p /home/test/.config/recording-cli
echo preserved > /home/test/.config/recording-cli/config.json
if command -v apt-get >/dev/null; then
  apt-get purge -y falatrace
else
  dnf remove --no-autoremove -y falatrace
fi
test ! -e /usr/bin/falatrace
test ! -e /usr/share/applications/recording-studio.desktop
grep -Fx preserved /home/test/.config/recording-cli/config.json
