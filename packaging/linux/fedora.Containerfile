FROM registry.fedoraproject.org/fedora:45
RUN dnf install -y gcc-c++ qt6-qtbase-devel qt6-qtdeclarative-devel mpvqt-devel mpv-libs-devel \
    rpm-build rpm-sign createrepo_c desktop-file-utils gnupg2
