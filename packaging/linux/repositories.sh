#!/usr/bin/env bash
# From the checkout root, after signing the RPM. Private key stays on the maintainer's host.
set -euo pipefail
out=$(realpath "${1:?directory with signed RPM and DEB}")
key=$(gpg --show-keys --with-colons docs/linux/falatrace.asc | awk -F: '$1=="fpr"{print $10;exit}')
version=$(node -p 'require("./package.json").version')
base=https://github.com/caiolombello/falatrace/releases/download/v$version
apt=$out/apt
dnf=docs/linux/fedora/45/x86_64
mkdir -p "$apt" "$out/dnf" "$dnf"
cp "$out/falatrace-$version-ubuntu26.04-amd64.deb" "$apt/"
cp "$out/falatrace-$version-fc45.x86_64.rpm" "$out/dnf/"
podman run --rm --network none -v "$apt:/repo:Z" -w /repo localhost/falatrace-ubuntu bash -ec '
  dpkg-scanpackages . /dev/null > Packages
  gzip -n -9c Packages > Packages.gz
  apt-ftparchive -o APT::FTPArchive::Release::Origin=FalaTrace -o APT::FTPArchive::Release::Label=FalaTrace release . >/tmp/Release
  cp /tmp/Release .
'
gpg --local-user "$key" --clearsign -o "$apt/InRelease" "$apt/Release"
podman run --rm --network none -v "$out/dnf:/repo:Z" localhost/falatrace-fedora \
  createrepo_c --baseurl "$base/" /repo
gpg --local-user "$key" --armor --detach-sign "$out/dnf/repodata/repomd.xml"
cp -r "$out/dnf/repodata" "$dnf/"
