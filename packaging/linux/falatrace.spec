Name: falatrace
Version: %{native_version}
Release: %{revision}%{?dist}
Summary: Meeting recorder with audio-linked notes (experimental)
URL: https://falatrace.com
License: MIT AND Apache-2.0 AND ISC AND LGPL-2.0-or-later AND LGPL-2.1-or-later AND Unlicense
ExclusiveArch: x86_64
Requires: %{deps}
# Preserve the Bun executable's appended bundle. No post-build ELF rewriting.
%global debug_package %{nil}
%global __os_install_post %{nil}
%global _build_id_links none

%description
FalaTrace Studio and CLI. Local AI engines and models are optional downloads.

%install
mkdir -p %{buildroot}
cp -a %{stage}/usr %{buildroot}/

%files
/usr/bin/falatrace
/usr/bin/recording-studio
/usr/bin/falatrace-studio
/usr/lib/falatrace
/usr/share/falatrace
%license /usr/share/licenses/falatrace
/usr/share/applications/recording-studio.desktop
/usr/share/icons/hicolor/scalable/apps/falatrace-studio.svg
