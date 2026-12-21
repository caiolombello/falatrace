SHELL := /bin/bash

APP_NAME := falatrace
INSTALL_PREFIX ?= $(HOME)/.local
BIN_DIR := $(INSTALL_PREFIX)/bin
DIST_DIR := dist
ENTRY := $(DIST_DIR)/index.js
STANDALONE_ENTRY := $(DIST_DIR)/$(APP_NAME)

.PHONY: help install-deps install-cli install uninstall build build-standalone install-studio uninstall-studio install-helper dmg verify-dmg release-dmg signing-identity

help:
	@echo "Targets:"
	@echo "  install-deps  Install system dependencies (Ubuntu)"
	@echo "  build         Build CLI into dist/"
	@echo "  build-standalone Build a standalone executable"
	@echo "  install-cli   Install CLI executable into $(BIN_DIR)"
	@echo "  install       install-cli (system dependencies are an explicit separate step)"
	@echo "  uninstall     Remove CLI executable"
	@echo "  install-studio  Build the Studio with local Qt and add launcher, menu entry and icon"
	@echo "                  (needs install-cli; REPLACE=1 replaces a launcher another installer wrote)"
	@echo "  uninstall-studio Remove only what install-studio created"
	@echo "  install-helper  macOS only: build the audio helper app and install it for this user"
	@echo "  dmg             macOS only: dist/FalaTrace-<version>.dmg with a self-contained FalaTrace.app"
	@echo "  release-dmg     macOS only: the same DMG for other people, from official Qt and Bun (docs/MACOS.md)"
	@echo "  verify-dmg      macOS only: mount that DMG read-only and check signature, links and the CLI"
	@echo "  signing-identity macOS only: create the local code-signing certificate (keeps permissions across rebuilds)"

install-deps:
	sudo apt-get update
	sudo apt-get install -y ffmpeg wf-recorder libglib2.0-bin gstreamer1.0-pipewire gstreamer1.0-plugins-base gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav python3-gi gir1.2-ayatanaappindicator3-0.1 gnome-shell-ubuntu-extensions

build:
	bun build src/cli/index.ts --target=bun --outdir $(DIST_DIR)

build-standalone:
	bun build --compile src/cli/index.ts --outfile $(STANDALONE_ENTRY)

install-cli: build-standalone
	mkdir -p "$(BIN_DIR)"
	install -m 755 "$(STANDALONE_ENTRY)" "$(BIN_DIR)/$(APP_NAME)"
	@echo "Installed $(APP_NAME) to $(BIN_DIR)/$(APP_NAME)"

install: install-cli

uninstall:
	rm -f "$(BIN_DIR)/$(APP_NAME)"

# Qt headers: system packages (qt6-base-dev, qt6-base-dev-tools, qt6-declarative-dev,
# libmpvqt-dev) or the SDK from `bun run desktop:setup`. No sudo, no downloads.
install-studio: install-cli
	INSTALL_PREFIX="$(INSTALL_PREFIX)" bun run src/desktop/install.ts $(if $(filter 1,$(REPLACE)),--replace,)

uninstall-studio:
	INSTALL_PREFIX="$(INSTALL_PREFIX)" bun run src/desktop/install.ts --uninstall

# macOS: the app that records the microphone and the system audio (needs the Xcode Command Line Tools).
install-helper:
	bun run src/macos/build.ts --install

# macOS: FalaTrace.app with the CLI, the helper and Qt inside, in a DMG (docs/MACOS.md).
dmg: build-standalone
	bun run src/macos/dmg.ts

# For other people: FALATRACE_QT_DIR is an official Qt and FALATRACE_BUN an official Bun, at the versions
# in src/macos/bundled.ts, whose licences go inside the app. Signed ad hoc, never with a local identity.
release-dmg: export FALATRACE_CODESIGN_IDENTITY = -
release-dmg:
	@test -n "$$FALATRACE_QT_DIR" && test -x "$$FALATRACE_BUN" || { echo "Set FALATRACE_QT_DIR and FALATRACE_BUN (docs/MACOS.md)." >&2; exit 1; }
	"$$FALATRACE_BUN" build --compile src/cli/index.ts --outfile $(STANDALONE_ENTRY)
	"$$FALATRACE_BUN" run src/macos/dmg.ts
	"$$FALATRACE_BUN" run src/macos/dmg.ts --verify "$(DIST_DIR)/FalaTrace-$$(bun -p 'require("./package.json").version').dmg" --release

verify-dmg:
	bun run src/macos/dmg.ts --verify "$(DIST_DIR)/FalaTrace-$$(bun -p 'require("./package.json").version').dmg"

# macOS: a self-signed code-signing certificate in the login keychain, used by the builds above.
signing-identity:
	bash scripts/macos-signing-identity.sh
