interface PlaybackAnchor {
  readonly anchorPositionMs: number;
  readonly anchorServerTimeMs: number;
  readonly canonicalDurationMs: number;
  readonly currentItemId: string;
  readonly rate: number;
}

export type PlaybackState = {
  readonly playbackRev: number;
  readonly queueVersion: number;
} & (
  | { readonly status: "idle"; readonly currentItemId: null }
  | (PlaybackAnchor & { readonly status: "playing" })
  | (PlaybackAnchor & { readonly status: "paused" })
);

export const positionAt = (
  state: PlaybackState,
  serverNowMs: number
): number => {
  if (state.status === "idle") {
    return 0;
  }

  const durationMs = state.canonicalDurationMs;
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return 0;
  }

  const anchorMs = Number.isFinite(state.anchorPositionMs)
    ? state.anchorPositionMs
    : 0;
  let positionMs = anchorMs;
  if (
    state.status === "playing" &&
    Number.isFinite(state.rate) &&
    Number.isFinite(serverNowMs) &&
    Number.isFinite(state.anchorServerTimeMs)
  ) {
    const projectedMs =
      anchorMs + (serverNowMs - state.anchorServerTimeMs) * state.rate;
    // Finite inputs can still overflow. In that case, keep the anchor.
    if (Number.isFinite(projectedMs)) {
      positionMs = projectedMs;
    }
  }

  return Math.min(durationMs, Math.max(0, positionMs));
};

const requireFiniteServerTime = (serverNowMs: number): void => {
  if (!Number.isFinite(serverNowMs)) {
    throw new RangeError("Server time must be finite");
  }
};

const assertValidState = (state: PlaybackState): void => {
  const { playbackRev, queueVersion } = state;
  if (
    !Number.isInteger(playbackRev) ||
    playbackRev < 0 ||
    !Number.isInteger(queueVersion) ||
    queueVersion < 0
  ) {
    throw new RangeError(
      "Playback revision and queue version must be non-negative integers"
    );
  }

  if (state.status === "idle") {
    return;
  }

  const { anchorPositionMs, anchorServerTimeMs, canonicalDurationMs, rate } =
    state;
  if (
    !Number.isFinite(canonicalDurationMs) ||
    canonicalDurationMs <= 0 ||
    !Number.isFinite(anchorPositionMs) ||
    anchorPositionMs < 0 ||
    anchorPositionMs > canonicalDurationMs ||
    !Number.isFinite(anchorServerTimeMs) ||
    !Number.isFinite(rate) ||
    rate <= 0
  ) {
    throw new RangeError("Playback anchor must have valid numeric fields");
  }
};

export const pauseAt = (
  state: PlaybackState,
  serverNowMs: number
): PlaybackState => {
  requireFiniteServerTime(serverNowMs);
  assertValidState(state);

  if (state.status !== "playing") {
    return state;
  }

  return {
    ...state,
    status: "paused",
    anchorPositionMs: positionAt(state, serverNowMs),
    anchorServerTimeMs: serverNowMs,
  };
};

export const resumeAt = (
  state: PlaybackState,
  serverNowMs: number
): PlaybackState => {
  requireFiniteServerTime(serverNowMs);
  assertValidState(state);

  if (state.status !== "paused") {
    return state;
  }

  return { ...state, status: "playing", anchorServerTimeMs: serverNowMs };
};

export const seekTo = (
  state: PlaybackState,
  positionMs: number,
  serverNowMs: number
): PlaybackState => {
  requireFiniteServerTime(serverNowMs);
  assertValidState(state);

  if (
    !Number.isFinite(positionMs) ||
    positionMs < 0 ||
    state.status === "idle" ||
    positionMs >= state.canonicalDurationMs
  ) {
    throw new RangeError("Seek position must be within the current item");
  }

  return {
    ...state,
    anchorPositionMs: positionMs,
    anchorServerTimeMs: serverNowMs,
  };
};
