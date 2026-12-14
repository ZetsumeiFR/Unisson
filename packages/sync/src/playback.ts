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

  const elapsedMs =
    state.status === "playing" ? serverNowMs - state.anchorServerTimeMs : 0;
  const positionMs = state.anchorPositionMs + elapsedMs * state.rate;
  return Math.min(state.canonicalDurationMs, Math.max(0, positionMs));
};

export const pauseAt = (
  state: PlaybackState,
  serverNowMs: number
): PlaybackState => {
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
  if (
    state.status === "idle" ||
    !Number.isFinite(positionMs) ||
    positionMs < 0 ||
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
