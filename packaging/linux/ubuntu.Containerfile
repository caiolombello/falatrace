FROM docker.io/library/ubuntu:26.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    g++ qt6-base-dev qt6-base-dev-tools qt6-declarative-dev libmpvqt-dev libmpv-dev \
    dpkg-dev apt-utils desktop-file-utils ca-certificates gpg
