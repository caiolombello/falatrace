#!/usr/bin/env bash
# A build is never a release without the maintainer's offline signature.
set -euo pipefail
version=$(node -p 'require("./package.json").version')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?$ ]]
tag=v$version
test "$GITHUB_REF_NAME" = "$tag"
test "$(gh release view "$tag" --json isDraft --jq .isDraft)" = true
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export GNUPGHOME=$tmp/keys
mkdir -m700 "$GNUPGHOME"
gpg --import docs/linux/falatrace.asc
gh release download "$tag" -D "$tmp/assets"
cd "$tmp/assets"
sums=falatrace-$version.sha256
gpg --verify "$sums.asc" "$sums"
sha256sum --strict -c "$sums"
test "$(cat commit.txt)" = "$GITHUB_SHA"
for asset in commit.txt "falatrace-$version-ubuntu26.04-amd64.deb" "falatrace-$version-fc45.x86_64.rpm" "falatrace-$version-source.tar.gz"; do
  grep -Fx "$(sha256sum "$asset")" "$sums"
done
for asset in *; do
  [[ $asset == "$sums" || $asset == "$sums.asc" ]] || grep -Fx "$(sha256sum "$asset")" "$sums"
done
# A version without a suffix is stable: it becomes the release GitHub calls "latest".
channel=(--prerelease=false --latest)
[[ $version != *-* ]] || channel=(--prerelease)
gh release edit "$tag" --repo "$GITHUB_REPOSITORY" "${channel[@]}" --draft=false
