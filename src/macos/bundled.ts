/**
 * What a FalaTrace.app meant for other people carries besides FalaTrace: these exact versions, from
 * their official builds. packaging/macos/licenses holds their licence texts and must be made again
 * (scripts/macos-licenses.ts) when one of them changes.
 */
export const BUNDLED_QT = "6.12.1";
export const BUNDLED_BUN = "1.4.5";

/** Qt modules whose libraries or plug-ins are in the app, by source archive. */
export const QT_SOURCE_MODULES = ["qtbase", "qtdeclarative", "qtsvg", "qtmultimedia"] as const;

/** Qt's official builds and Bun's need this release; FalaTrace itself needs 14.2. */
export const MAC_RELEASE_MINIMUM_SYSTEM = "14.4";

/** Official source archives of the Qt modules in the app, with the checksums Qt publishes beside them. */
export const QT_SOURCE_SHA256: Record<(typeof QT_SOURCE_MODULES)[number], string> = {
  qtbase: "cd837bb9fd631e20439a04eaa0c2f252f19ad92fdf5adf10229d0fbc2fab2d53",
  qtdeclarative: "91853e52d7ba958bfd85ea46b5efcf4a3b28b02e7bcd0e7c97a7b797ed6d1ecc",
  qtsvg: "6a7157a9a0556a129ae6582c7fbe57a0d6c0b83083cfcbd38d5d4a93b30c46e1",
  qtmultimedia: "5a125bc2bede8c6512296e0f3204a9922741fd144fcae7d4a66b3c007bb125e3"
};

/**
 * The Qt frameworks reviewed for redistribution under LGPL-3.0. A Qt module under GPL only (Quick 3D,
 * Quick Timeline, Virtual Keyboard, Charts…) must never enter the app, so anything not listed fails
 * the verification instead of slipping in.
 */
export const REVIEWED_FRAMEWORKS = /^Qt(Concurrent|Core|DBus|Gui|LabsFolderListModel|Multimedia|MultimediaQuick|Network|OpenGL|Qml|QmlDesignSupport|QmlMeta|QmlModels|QmlWorkerScript|QmlXmlListModel|Quick|QuickControls2\w*|QuickDialogs2\w*|QuickEffects|QuickLayouts|QuickNativeStyle|QuickParticles|QuickShapes|QuickShapesDesignHelpers|QuickTemplates2|QuickVectorImage\w*|Svg|Widgets)$/;

export const LICENCE_FILES = ["README.txt", "FalaTrace.txt", "npm-packages.md", "Qt.txt", "Bun.txt"] as const;

/** What a person who receives the app needs to know, and to exercise, about its licences. */
export const licencesReadme = (version: string): string => `FalaTrace ${version} for macOS — licences

FalaTrace itself is MIT (FalaTrace.txt). Its complete source, including the scripts that build this app,
is at https://github.com/caiolombello/falatrace (tag v${version}). This app also carries:

  Qt ${BUNDLED_QT}         LGPL-3.0     Contents/Frameworks, Contents/PlugIns, Contents/Resources/qml    Qt.txt
  Bun ${BUNDLED_BUN}         MIT, with JavaScriptCore/WebKit (LGPL-2.0, LGPL-2.1) and TinyCC (LGPL-2.1)
                                        inside Contents/Helpers/falatrace                            Bun.txt
  npm packages     MIT, Apache-2.0, ISC and similar, inside Contents/Helpers/falatrace     npm-packages.md

FFmpeg, Whisper.cpp and the models are not in the app: they are installed separately, under their own
licences. You may modify the LGPL libraries for your own use and reverse engineer for debugging such
modifications.

CORRESPONDING SOURCE

Qt, unmodified, from https://download.qt.io/official_releases/qt/${BUNDLED_QT.replace(/\.\d+$/, "")}/${BUNDLED_QT}/submodules/ (SHA-256):

${QT_SOURCE_MODULES.map((module) => `  ${QT_SOURCE_SHA256[module]}  ${module}-everywhere-src-${BUNDLED_QT}.tar.xz`).join("\n")}

Bun, unmodified, at https://github.com/oven-sh/bun/tree/bun-v${BUNDLED_BUN}. The WebKit and TinyCC it links are at
https://github.com/oven-sh/WebKit and https://github.com/oven-sh/tinycc, at the commits written in
scripts/build/deps/webkit.ts and scripts/build/deps/tinycc.ts of that tag.

If one of these addresses stops working, open an issue at https://github.com/caiolombello/falatrace/issues
and the source will be provided.

USING YOUR OWN QT

The Qt libraries are separate files. Replace the frameworks and plug-ins in the app with your build of the
same Qt ${BUNDLED_QT.replace(/\.\d+$/, "")} series, then sign the app again, which macOS requires:

  codesign --force --deep --sign - /Applications/FalaTrace.app

macOS may ask for the permissions again afterwards.

USING YOUR OWN JAVASCRIPTCORE, WEBKIT OR TINYCC

Build Bun with your changes (LICENSE.md in Bun's source explains how; it is reproduced in Bun.txt), then
compile FalaTrace's command line with that Bun, in FalaTrace's source at tag v${version}:

  <your bun> install --frozen-lockfile --ignore-scripts
  <your bun> build --compile src/cli/index.ts --outfile falatrace

and put the result in Contents/Helpers/falatrace, then sign the app again as above.
`;
