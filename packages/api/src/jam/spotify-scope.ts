import type { Database } from "@unisson/db";
import type {
  Observation,
  ProviderAdapter,
  ProviderCommand,
} from "@unisson/sync/adapter";
import { createPollScope, RateLimited } from "@unisson/sync/adapter";
import type { RoomMember, RoomState } from "@unisson/sync/authority";
import type { FollowerMemory } from "@unisson/sync/follower";
import { decide } from "@unisson/sync/follower";
import { positionAt } from "@unisson/sync/playback";
import type { Binding, Member } from "@unisson/sync/protocol";
import type { Renewal } from "../providers/spotify-account";
import {
  createSpotifyPlayer,
  discoverDevice,
  NeedsDevice,
} from "../providers/spotify-player";
import type { SpotifyAccess } from "../providers/spotify-request";
import { SpotifyBlocked, spotifyRequest } from "../providers/spotify-request";
import { view } from "./room-streams";
import type { SpotifyReport } from "./spotify-follower";

export interface ScopeOptions<Handle> {
  access: SpotifyAccess;
  db: Database;
  now: () => number;
  publish: (report: SpotifyReport, current: () => boolean) => Promise<void>;
  release: () => void;
  scheduler: {
    setTimeout: (run: () => void, delay: number) => Handle;
    clearTimeout: (handle: Handle) => void;
  };
  track: (job: Promise<void>) => void;
}

const NEVER = Number.POSITIVE_INFINITY;
const DEVICE_TIMEOUT = 600_000;
const clock = { status: "ready", offsetMs: 0, uncertaintyMs: 0 } as const;
type Target = RoomState["playback"];
type Decision = ReturnType<typeof decide>;
type Input =
  | {
      type: "join";
      key: symbol;
      jamId: string;
      member: RoomMember;
      target: Target;
    }
  | { type: "leave"; key: symbol }
  | { type: "target"; key: symbol; target: Target; resolved: boolean }
  | { type: "connection"; linked: boolean };
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
interface Reading {
  device?: Outcome<string>;
  sample: Observation | null;
}
type Event =
  | Input
  | { type: "renewal"; outcome: Renewal }
  | { type: "timer"; sequence: number }
  | { type: "binding"; key: symbol; result: Outcome<Binding | null> }
  | {
      type: "reading";
      result: Outcome<Reading>;
      recipients: Set<symbol>;
    }
  | { type: "dispatch"; key: symbol; device: string; at: number }
  | { type: "ack"; key: symbol; result: Outcome<void> };
interface Stamp {
  commandId: number;
  generation: number;
  revision: number;
}
interface Listener {
  binding?: Binding | null;
  command?: {
    id: number;
    decision: Decision;
    sent?: number;
    revision: number;
    atDispatch: (at: number) => Decision;
  };
  controller: AbortController;
  jamId: string;
  key: symbol;
  memberId: string;
  memory?: FollowerMemory;
  missingSince?: number;
  player: ProviderAdapter;
  published: Member["sync"];
  regular: number;
  retry: number;
  revision: number;
  stopped: boolean;
  target: Target;
  verification?: { id: number; due: number };
  wake: number;
}
const cadence = (m: Listener) =>
  m.target.status === "paused" ? 30_000 : 10_000;
const enabled = (m: Listener) => !m.stopped && m.binding !== undefined;
const nextRead = (m: Listener) =>
  Math.min(m.regular, m.verification?.due ?? NEVER);
const execute = (player: ProviderAdapter, action: ProviderCommand) => {
  switch (action.type) {
    case "play":
      return player.play(action.ref, action.positionMs);
    case "pause":
      return player.pause();
    case "seek":
      return player.seek(action.positionMs);
    default:
      return action satisfies never;
  }
};

class Deferred extends Error {
  readonly until: number;
  constructor(until: number) {
    super("Spotify command interval");
    this.until = until;
  }
}

// Synchronous mailbox: only reduce mutates the account. Network effects never
// hold the queue; their completions re-enter with the original operation stamp.
export const createSpotifyScope = <Handle>(
  userId: string,
  options: ScopeOptions<Handle>
) => {
  const { db, now, scheduler, track } = options;
  const access: SpotifyAccess = {
    ...options.access,
    renewal: () => {
      const ticket = stamp();
      return (outcome) => send({ type: "renewal", outcome }, ticket);
    },
  };
  const listeners = new Map<symbol, Listener>();
  const devices = new Map<string, number>();
  const queue: { event: Event; stamp: Stamp }[] = [];
  let running = false;
  let retired = false;
  let generation = 0;
  let revision = 0;
  let commandId = 0;
  let sequence = 0;
  let backoff = 0;
  let renewalDeadline = 0;
  let lastRead = -NEVER;
  let reading: Stamp | undefined;
  let cancel: (() => void) | undefined;
  let controller = new AbortController();
  const observer = () =>
    createSpotifyPlayer(
      spotifyRequest(db, userId, access, now, controller.signal)
    );
  let reader = observer();
  let poll = createPollScope(now);

  const stamp = (m?: Listener): Stamp => ({
    generation,
    revision: m?.revision ?? revision,
    commandId: m?.command?.id ?? commandId,
  });
  const send = (event: Event, ticket = stamp()) => {
    queue.push({ event, stamp: ticket });
    if (running) {
      return;
    }
    running = true;
    try {
      while (queue.length) {
        const entry = queue.shift();
        if (entry && entry.stamp.generation === generation) {
          reduce(entry.event, entry.stamp);
        }
      }
    } finally {
      running = false;
      schedule();
    }
  };
  const effect = <T>(
    ticket: Stamp,
    job: Promise<T>,
    done: (result: Outcome<T>) => Event
  ) => {
    const finish = async () => {
      let result: Outcome<T>;
      try {
        result = { ok: true, value: await job };
      } catch (error) {
        result = { ok: false, error };
      }
      send(done(result), ticket);
    };
    track(finish());
  };

  const publish = (
    m: Listener,
    sync: Member["sync"],
    sample?: Observation | null,
    reason?: Member["syncReason"]
  ) => {
    if (!sample && sync === m.published && !reason) {
      return;
    }
    m.published = sync;
    const ticket = stamp(m);
    const driftMs =
      sample?.track &&
      sample.track.providerTrackId === m.binding?.providerTrackId
        ? sample.positionMs - positionAt(m.target, sample.measuredAtMs)
        : undefined;
    track(
      options.publish(
        {
          jamId: m.jamId,
          memberId: m.memberId,
          measured: sample?.measuredAtMs,
          driftMs,
          sync,
          reason,
        },
        () => ticket.generation === generation && listeners.get(m.key) === m
      )
    );
  };

  const dispatch = (
    m: Listener,
    event: Extract<Event, { type: "dispatch" }>,
    ticket: Stamp
  ) => {
    if (!m.command || m.command.id !== ticket.commandId) {
      throw new Error("Superseded Spotify command");
    }
    const available = Math.max(devices.get(event.device) ?? 0, backoff);
    if (event.at < available) {
      throw new Deferred(available);
    }
    // Discovery and token acquisition are not part of the player effect.
    // Re-evaluate the same immutable proposal at the physical send time.
    const issued = m.command.atDispatch(event.at);
    if (issued.actions[0]?.type !== m.command.decision.actions[0]?.type) {
      throw new Deferred(event.at + 1);
    }
    m.command.decision = issued;
    m.wake = issued.wakeAtMs ?? NEVER;
    devices.set(
      event.device,
      event.at + m.player.capabilities.minCommandIntervalMs
    );
    m.command.sent = event.at;
  };
  const playerFor = (key: symbol, signal: AbortSignal) =>
    createSpotifyPlayer(
      spotifyRequest(db, userId, access, now, signal, (device, at) => {
        const m = listeners.get(key);
        signal.throwIfAborted();
        send({ type: "dispatch", key, device, at }, stamp(m));
        return m?.command?.decision.actions[0];
      })
    );
  const resolve = (m: Listener) => {
    if (m.target.status === "idle") {
      m.binding = null;
      m.regular = NEVER;
      m.wake = now();
      return;
    }
    m.binding = undefined;
    const item = m.target.currentItemId;
    const lookup = async () => {
      const result = await view(db, m.jamId, userId);
      return result.queue.current?.id === item &&
        result.binding?.provider === "spotify"
        ? result.binding
        : null;
    };
    effect(stamp(m), lookup(), (result) => ({
      type: "binding",
      key: m.key,
      result,
    }));
  };

  const fail = (m: Listener, error: unknown) => {
    if (error instanceof SpotifyBlocked) {
      m.stopped = true;
      publish(m, "blocked", undefined, error.reason);
      return;
    }
    if (error instanceof RateLimited) {
      backoff = Math.max(backoff, now() + Math.max(250, error.retryAfterMs));
      m.retry = backoff;
    } else if (error instanceof Deferred) {
      m.retry = error.until;
    } else {
      m.retry = now() + cadence(m);
    }
    m.wake = m.retry;
    if (error instanceof NeedsDevice) {
      m.player = playerFor(m.key, m.controller.signal);
      m.missingSince ??= now();
      publish(m, "needsDevice");
    }
  };

  const record = (
    m: Listener,
    decision: Decision,
    sample?: Observation | null
  ) => {
    // The sample is irrevocable. Only the proposed command depends on its ACK.
    m.memory = decision.beforeCommand ?? decision.memory;
    m.wake = decision.wakeAtMs ?? NEVER;
    if (sample) {
      if (sample.track) {
        m.missingSince = undefined;
      }
      publish(
        m,
        m.missingSince === undefined ? decision.sync : "needsDevice",
        sample
      );
      if (m.verification && !m.memory.pending && !m.memory.missingReport) {
        m.verification = undefined;
      }
    }
    if (
      sample !== undefined &&
      m.verification &&
      m.verification.due <= (sample?.measuredAtMs ?? now())
    ) {
      m.verification.due = now() + 10_000;
    }
  };
  const evaluate = (m: Listener, sample?: Observation | null) => {
    if (m.stopped || m.command || (m.binding === undefined && !sample)) {
      return;
    }
    const target = {
      playback: m.target,
      binding: m.binding ?? null,
      clock,
      awaitingObservation:
        !!reading ||
        m.binding === undefined ||
        now() < Math.max(m.retry, backoff),
    };
    const { memory, player } = m;
    const atDispatch = (at: number) =>
      decide(
        target,
        sample === undefined ? [] : [sample],
        player.capabilities,
        memory,
        at
      );
    const decision = atDispatch(now());
    record(m, decision, sample);
    const [action] = decision.actions;
    if (action) {
      commandId += 1;
      m.command = { id: commandId, decision, revision: m.revision, atDispatch };
      effect(stamp(m), execute(m.player, action), (result) => ({
        type: "ack",
        key: m.key,
        result,
      }));
      return;
    }
    if (
      !m.binding &&
      (decision.memory.pending ||
        decision.memory.missingReport ||
        decision.memory.side.strike !== null)
    ) {
      m.verification ??= { id: commandId, due: m.wake };
    }
    m.stopped = decision.sync === "diverged";
    if (!(sample || reading) && m.missingSince === undefined) {
      publish(m, decision.sync);
    }
  };

  const acknowledge = (m: Listener, ticket: Stamp, result: Outcome<void>) => {
    const cmd = m.command;
    if (
      !cmd ||
      cmd.id !== ticket.commandId ||
      cmd.revision !== ticket.revision
    ) {
      return;
    }
    m.command = undefined;
    if (!result.ok) {
      fail(m, result.error);
      return;
    }
    m.retry = 0;
    m.missingSince = undefined;
    m.memory = cmd.decision.memory;
    const caps = m.player.capabilities;
    m.verification = {
      id: cmd.id,
      due:
        (cmd.sent ?? now()) +
        (caps.maxEffectMs ?? 2000) +
        caps.observationStalenessMs,
    };
    // A physical launch survives an edit. Never publish the old target's
    // status; apply the latest revision to the accepted launch instead.
    if (m.revision === ticket.revision) {
      publish(m, cmd.decision.sync);
    } else {
      evaluate(m);
    }
  };

  const failedRead = (m: Listener, error: unknown) => {
    fail(m, error);
    if (renewalDeadline > now() && m.binding) {
      m.regular = renewalDeadline;
    }
    if (m.verification) {
      m.verification.due = m.retry;
    }
  };
  const observe = async (): Promise<Reading> => {
    const sample = await poll(reader);
    if (sample?.phase !== "paused" || sample.track) {
      return { sample };
    }
    // A 204 describes an empty player, not whether a device is available.
    // Probe once for all listeners; a failed probe must not erase the GET.
    try {
      const value = await discoverDevice(
        spotifyRequest(db, userId, access, now, controller.signal)
      );
      return { sample, device: { ok: true, value } as const };
    } catch (error) {
      return { sample, device: { ok: false, error } as const };
    }
  };
  const acceptReading = (m: Listener, { sample, device }: Reading) => {
    if (device?.ok) {
      m.missingSince = undefined;
      m.retry = 0;
    } else if (device) {
      failedRead(m, device.error);
    }
    evaluate(m, sample);
  };
  const finishRead = (
    event: Extract<Event, { type: "reading" }>,
    ticket: Stamp
  ) => {
    if (ticket !== reading) {
      return;
    }
    reading = undefined;
    for (const key of event.recipients) {
      const m = listeners.get(key);
      if (!m || m.stopped) {
        continue;
      }
      m.regular = m.binding ? now() + cadence(m) : NEVER;
      if (event.result.ok) {
        acceptReading(m, event.result.value);
      } else {
        failedRead(m, event.result.error);
      }
    }
  };

  const timer = () => {
    if (!listeners.size) {
      retired = true;
      controller.abort();
      options.release();
      return;
    }
    const at = now();
    const active = Array.from(listeners.values()).filter(enabled);
    for (const m of active) {
      if (
        m.missingSince !== undefined &&
        at >= m.missingSince + DEVICE_TIMEOUT
      ) {
        m.stopped = true;
      }
    }
    const due = active.filter((m) => !m.stopped && at >= m.retry && !m.command);
    if (
      due.some(
        (m) =>
          nextRead(m) <= at &&
          lastRead + m.player.capabilities.minCommandIntervalMs <= at
      ) &&
      !active.some((m) => m.command)
    ) {
      reading = stamp();
      lastRead = at;
      const recipients = new Set(
        active.filter((m) => m.binding || m.verification).map((m) => m.key)
      );
      effect(reading, observe(), (result) => ({
        type: "reading",
        recipients,
        result,
      }));
      return;
    }
    for (const m of due) {
      if (m.wake <= at) {
        evaluate(m);
      }
    }
  };

  const schedule = () => {
    cancel?.();
    sequence += 1;
    const current = sequence;
    if (reading || retired) {
      return;
    }
    let deadline = NEVER;
    if (!listeners.size) {
      // Rejoin can replace the last admission before its last PUT cools down.
      deadline = Math.max(now(), backoff, ...devices.values());
    }
    const busy = Array.from(listeners.values()).some((m) => m.command);
    for (const m of listeners.values()) {
      if (!enabled(m) || m.command) {
        continue;
      }
      const readAt = busy
        ? NEVER
        : Math.max(
            nextRead(m),
            lastRead + m.player.capabilities.minCommandIntervalMs
          );
      deadline = Math.min(
        deadline,
        Math.max(m.retry, Math.min(m.wake, readAt))
      );
    }
    if (deadline !== NEVER) {
      const ticket = stamp();
      if (!busy && listeners.size && Math.max(backoff, deadline) <= now()) {
        send({ type: "timer", sequence: current }, ticket);
        return;
      }
      const handle = scheduler.setTimeout(
        () => send({ type: "timer", sequence: current }, ticket),
        Math.max(0, Math.max(backoff, deadline) - now())
      );
      cancel = () => scheduler.clearTimeout(handle);
    }
  };

  const join = (event: Extract<Input, { type: "join" }>) => {
    const { key, jamId, member, target } = event;
    const lifetime = new AbortController();
    revision += 1;
    const m: Listener = {
      key,
      jamId,
      memberId: member.id,
      target,
      revision,
      published: member.sync,
      controller: lifetime,
      player: playerFor(key, lifetime.signal),
      stopped: false,
      retry: 0,
      regular: NEVER,
      wake: NEVER,
    };
    listeners.set(key, m);
    resolve(m);
  };
  const reconnect = (linked: boolean) => {
    generation += 1;
    controller.abort();
    controller = new AbortController();
    reader = observer();
    poll = createPollScope(now);
    reading = undefined;
    for (const m of listeners.values()) {
      m.controller.abort();
      m.controller = new AbortController();
      m.player = playerFor(m.key, m.controller.signal);
      m.memory = undefined;
      m.command = undefined;
      m.verification = undefined;
      m.retry = 0;
      m.missingSince = undefined;
      m.stopped = !linked;
      if (linked) {
        resolve(m);
      } else {
        publish(m, "blocked", undefined, "SPOTIFY_TOKEN_INVALID");
      }
    }
  };
  const revise = (m: Listener, event: Extract<Input, { type: "target" }>) => {
    if (event.target.playbackRev < m.target.playbackRev) {
      return;
    }
    const reload =
      event.resolved ||
      m.binding === undefined ||
      event.target.currentItemId !== m.target.currentItemId;
    m.target = event.target;
    if (
      m.missingSince !== undefined &&
      m.target.status === "playing" &&
      !m.stopped
    ) {
      m.retry = 0;
      m.regular = Math.min(m.regular, now() + cadence(m));
    }
    revision += 1;
    m.revision = revision;
    m.wake = now();
    if (reload) {
      resolve(m);
    } else if (reading) {
      evaluate(m);
    }
  };
  const renew = (outcome: Renewal) => {
    if (outcome.type === "backoff") {
      backoff = Math.max(backoff, now() + outcome.retryAfterMs);
      renewalDeadline = backoff;
    } else if (outcome.type === "renewed") {
      renewalDeadline = 0;
    }
  };
  const reduce = (event: Event, ticket: Stamp) => {
    switch (event.type) {
      case "renewal":
        return renew(event.outcome);
      case "join":
        return join(event);
      case "connection":
        return reconnect(event.linked);
      case "reading":
        return finishRead(event, ticket);
      case "timer":
        if (event.sequence === sequence) {
          timer();
        }
        return;
      default:
        break;
    }
    const m = listeners.get(event.key);
    if (!m) {
      return;
    }
    switch (event.type) {
      case "leave":
        m.controller.abort();
        listeners.delete(m.key);
        return;
      case "target":
        return revise(m, event);
      case "dispatch":
        return dispatch(m, event, ticket);
      case "ack":
        return acknowledge(m, ticket, event.result);
      case "binding":
        if (ticket.revision !== m.revision) {
          return;
        }
        if (event.result.ok) {
          m.binding = event.result.value;
          m.regular = m.binding ? now() + cadence(m) : NEVER;
          evaluate(m);
        } else {
          fail(m, event.result.error);
        }
        return;
      default:
        return event satisfies never;
    }
  };
  return { send: (event: Input) => send(event), renewal: access.renewal };
};
