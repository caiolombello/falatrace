import {
  CALL_APPLICATIONS,
  CALL_APPLICATION_IDENTITIES,
  matchCallApplication,
  matchMacCallApplication
} from "./apps";
import type {
  CallApplication,
  DetectionObservation,
  PipeWireNodeRecord
} from "./types";

/** The property a macOS audio process node carries: the bundle id of the app responsible for it. */
export const MAC_APP_BUNDLE = "macos.app-bundle";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const optionalString = (value: unknown): string =>
  typeof value === "string" && value.length <= 500 ? value : "";

export const parsePipeWireNode = (value: unknown): PipeWireNodeRecord | null => {
  if (!isObject(value) || value.type !== "PipeWire:Interface:Node") return null;
  if (!Number.isSafeInteger(value.id) || Number(value.id) < 0) return null;
  if (!isObject(value.info)) return null;
  const props = isObject(value.info.props) ? value.info.props : {};
  return {
    id: Number(value.id),
    type: "PipeWire:Interface:Node",
    info: {
      // Monitor deltas may omit state. Explicit unknown values must still
      // clear a prior running state instead of inheriting it during merge.
      state: Object.prototype.hasOwnProperty.call(value.info, "state")
        ? optionalString(value.info.state) || "unknown"
        : undefined,
      props
    }
  };
};

export const mergePipeWireNode = (
  previous: PipeWireNodeRecord | undefined,
  current: PipeWireNodeRecord
): PipeWireNodeRecord => ({
  ...previous,
  ...current,
  info: {
    ...previous?.info,
    ...current.info,
    state: current.info.state ?? previous?.info.state,
    props: {
      ...previous?.info.props,
      ...current.info.props
    }
  }
});

const identifyApplication = (
  props: Record<string, unknown>,
  enabledApps: Partial<Record<CallApplication, boolean>>
): CallApplication | null =>
  // Nodes from the macOS monitor carry the responsible app's bundle id instead of PipeWire metadata.
  typeof props[MAC_APP_BUNDLE] === "string"
    ? matchMacCallApplication(optionalString(props[MAC_APP_BUNDLE]), enabledApps)
    : matchCallApplication(
      {
        binary: optionalString(props["application.process.binary"]),
        name: optionalString(props["application.name"]),
        id: optionalString(props["application.id"])
      },
      enabledApps
    );

type ApplicationSignals = {
  inputAudio: number[];
  inputVideo: number[];
  outputAudio: number[];
  communicationRole: boolean;
};

const emptySignals = (): ApplicationSignals => ({
  inputAudio: [],
  inputVideo: [],
  outputAudio: [],
  communicationRole: false
});

export const classifyCall = (
  nodes: Iterable<PipeWireNodeRecord>,
  enabledApps: Partial<Record<CallApplication, boolean>>
): DetectionObservation => {
  const byApp = Object.fromEntries(
    CALL_APPLICATIONS.map((app) => [app, emptySignals()])
  ) as Record<CallApplication, ApplicationSignals>;

  for (const node of nodes) {
    const props = node.info.props;
    const app = identifyApplication(props, enabledApps);
    if (!app || node.info.state !== "running" || props["stream.is-live"] === false) continue;
    const mediaClass = optionalString(props["media.class"]);
    if (mediaClass === "Stream/Input/Audio") byApp[app].inputAudio.push(node.id);
    if (mediaClass === "Stream/Input/Video") byApp[app].inputVideo.push(node.id);
    if (mediaClass === "Stream/Output/Audio") byApp[app].outputAudio.push(node.id);
    if (optionalString(props["media.role"]).toLowerCase() === "communication") {
      byApp[app].communicationRole = true;
    }
  }

  const candidates = CALL_APPLICATIONS.flatMap((app) => {
    const signals = byApp[app];
    if (signals.inputAudio.length === 0 && signals.inputVideo.length === 0) return [];
    const reasons: string[] = [];
    if (signals.inputAudio.length > 0) reasons.push("capture-audio-running");
    if (signals.inputVideo.length > 0) reasons.push("capture-video-running");
    if (signals.outputAudio.length > 0) reasons.push("playback-audio-running");
    if (signals.communicationRole) reasons.push("media-role-communication");
    const isBrowser = CALL_APPLICATION_IDENTITIES[app].kind === "browser";
    let confidence = signals.inputAudio.length > 0
      ? isBrowser ? 0.9 : 0.72
      : isBrowser ? 0.78 : 0.7;
    if (signals.outputAudio.length > 0) confidence += 0.03;
    if (signals.communicationRole) confidence += 0.04;
    if (signals.inputAudio.length > 0 && signals.inputVideo.length > 0) confidence += 0.01;
    return [{
      active: true as const,
      app,
      confidence: Math.min(confidence, 0.98),
      reasons,
      nodeIds: [...signals.inputAudio, ...signals.inputVideo, ...signals.outputAudio]
    }];
  });

  return candidates.sort((a, b) => b.confidence - a.confidence)[0] || {
    active: false,
    confidence: 0,
    reasons: [],
    nodeIds: []
  };
};

export const sanitizePipeWireNodes = (
  nodes: Iterable<PipeWireNodeRecord>,
  enabledApps: Partial<Record<CallApplication, boolean>>
): Array<Record<string, unknown>> => {
  const sanitized: Array<Record<string, unknown>> = [];
  for (const node of nodes) {
    const props = node.info.props;
    const app = identifyApplication(props, enabledApps);
    const mediaClass = optionalString(props["media.class"]);
    if (!app || !mediaClass.startsWith("Stream/")) continue;
    sanitized.push({
      id: node.id,
      app,
      state: node.info.state || "unknown",
      mediaClass,
      mediaRole: optionalString(props["media.role"]) || undefined,
      live: props["stream.is-live"] === true
    });
  }
  return sanitized.sort((a, b) => Number(a.id) - Number(b.id));
};
