import type { Database } from "@unisson/db";
import type { Observation } from "@unisson/sync/adapter";
import { createPollScope } from "@unisson/sync/adapter";
import { createSpotifyPlayer } from "../providers/spotify-player";
import type { SpotifyAccess } from "../providers/spotify-request";
import { spotifyRequest } from "../providers/spotify-request";

export type Reading = Promise<Observation | null>;
type Receive = (reading: Reading) => void;

const accountScope = (
  db: Database,
  access: SpotifyAccess,
  now: () => number,
  userId: string
) => {
  const controller = new AbortController();
  const player = createSpotifyPlayer(
    spotifyRequest(db, userId, access, now, controller.signal)
  );
  const poll = createPollScope(now);
  const subscribers = new Set<Receive>();
  const commands = new Map<string, number>();
  let last = Number.NEGATIVE_INFINITY;
  let pending: Reading | undefined;

  const read = (sender: Receive, interval: number) => {
    if (pending) {
      return pending;
    }
    const at = now();
    const due = last + interval;
    if (at < due) {
      return due;
    }
    last = at;
    pending = poll(player).finally(() => {
      pending = undefined;
    });
    for (const receive of subscribers) {
      if (receive !== sender) {
        receive(pending);
      }
    }
    return pending;
  };
  return { commands, subscribers, read, controller };
};

/** One measurement sequence and one in-flight request, regardless of jam count. */
export const spotifyScopes = (
  db: Database,
  access: SpotifyAccess,
  now: () => number
) => {
  const accounts = new Map<string, ReturnType<typeof accountScope>>();
  return (userId: string, receive: Receive) => {
    const scope = accounts.get(userId) ?? accountScope(db, access, now, userId);
    accounts.set(userId, scope);
    scope.subscribers.add(receive);
    return {
      commands: scope.commands,
      read: (interval: number) => scope.read(receive, interval),
      close: () => {
        if (scope.subscribers.delete(receive) && !scope.subscribers.size) {
          accounts.delete(userId);
          scope.controller.abort();
        }
      },
    };
  };
};
