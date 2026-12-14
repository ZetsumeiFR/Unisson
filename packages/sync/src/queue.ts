export interface Item {
  readonly addedByMemberId: string;
  readonly canonicalDurationMs: number;
  readonly id: string;
  readonly trackId: string;
}

export interface QueueState {
  readonly current: Item | null;
  readonly upcoming: readonly Item[];
  readonly version: number;
}

interface QueueFailure {
  readonly code: "CONFLICT" | "INVALID_STATE";
  readonly ok: false;
}

interface QueueSuccess {
  readonly ok: true;
  readonly state: QueueState;
}

type QueueResult = QueueSuccess | QueueFailure;
type AdvanceResult =
  | (QueueSuccess & { readonly played: Item | null })
  | QueueFailure;

const invalidState = { ok: false, code: "INVALID_STATE" } as const;

const hasValidVersion = (version: number): boolean =>
  Number.isSafeInteger(version) && version >= 0;

const validateQueue = (
  state: QueueState,
  expectedVersion: number
): QueueFailure | undefined => {
  if (!(hasValidVersion(state.version) && hasValidVersion(expectedVersion))) {
    return invalidState;
  }
  if (state.version !== expectedVersion) {
    return { ok: false, code: "CONFLICT" };
  }
  if (state.version === Number.MAX_SAFE_INTEGER) {
    return invalidState;
  }

  const ids = new Set<string>();
  if (state.current !== null) {
    ids.add(state.current.id);
  }
  for (const { id } of state.upcoming) {
    if (ids.has(id)) {
      return invalidState;
    }
    ids.add(id);
  }
};

const commitQueue = (
  state: QueueState,
  changes: Pick<QueueState, "current" | "upcoming">
): QueueSuccess => ({
  ok: true,
  state: { ...changes, version: state.version + 1 },
});

export const add = (
  state: QueueState,
  expectedVersion: number,
  item: Item
): QueueResult => {
  const failure = validateQueue(state, expectedVersion);
  if (failure) {
    return failure;
  }
  if (
    !Number.isFinite(item.canonicalDurationMs) ||
    item.canonicalDurationMs <= 0 ||
    state.current?.id === item.id ||
    state.upcoming.some(({ id }) => id === item.id)
  ) {
    return invalidState;
  }
  return commitQueue(state, {
    current: state.current,
    upcoming: [...state.upcoming, item],
  });
};

export const remove = (
  state: QueueState,
  expectedVersion: number,
  itemId: Item["id"]
): QueueResult => {
  const failure = validateQueue(state, expectedVersion);
  if (failure) {
    return failure;
  }
  const upcoming = state.upcoming.filter(({ id }) => id !== itemId);
  if (upcoming.length === state.upcoming.length) {
    return invalidState;
  }
  return commitQueue(state, { current: state.current, upcoming });
};

export const move = (
  state: QueueState,
  expectedVersion: number,
  itemId: Item["id"],
  beforeId: Item["id"] | null
): QueueResult => {
  const failure = validateQueue(state, expectedVersion);
  if (failure) {
    return failure;
  }
  const item = state.upcoming.find(({ id }) => id === itemId);
  if (!item) {
    return invalidState;
  }
  if (itemId === beforeId) {
    return commitQueue(state, state);
  }
  const upcoming = state.upcoming.filter(({ id }) => id !== itemId);
  const destination =
    beforeId === null
      ? upcoming.length
      : upcoming.findIndex(({ id }) => id === beforeId);
  if (destination === -1) {
    return invalidState;
  }
  upcoming.splice(destination, 0, item);
  return commitQueue(state, { current: state.current, upcoming });
};

export const advance = (
  state: QueueState,
  expectedVersion: number
): AdvanceResult => {
  const failure = validateQueue(state, expectedVersion);
  if (failure) {
    return failure;
  }
  const [next, ...upcoming] = state.upcoming;
  return {
    ...commitQueue(state, { current: next ?? null, upcoming }),
    played: state.current,
  };
};
