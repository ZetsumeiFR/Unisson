import { jamMember } from "@unisson/db/schema/unisson";
import type { RoomMember, RoomState } from "@unisson/sync/authority";
import type { Member } from "@unisson/sync/protocol";
import { eq } from "drizzle-orm";
import type { ScopeOptions } from "./spotify-scope";
import { createSpotifyScope } from "./spotify-scope";

export interface SpotifyReport {
  driftMs?: number;
  jamId: string;
  measured?: number;
  memberId: string;
  reason?: Member["syncReason"];
  sync: Member["sync"];
}

// Keep DB lookup and provider I/O outside the room executor. Only the account
// queue handles playback; a room slot identifies one specific admission.
export const createSpotifyFollower = <Handle>(
  options: Omit<ScopeOptions<Handle>, "track" | "release">
) => {
  type Account = ReturnType<typeof createSpotifyScope<Handle>>;
  const accounts = new Map<string, Account>();
  const jobs = new Set<Promise<void>>();
  const track = (job: Promise<void>) => {
    const task = job
      .catch(() => {
        console.error("Spotify follower effect failed");
      })
      .finally(() => jobs.delete(task));
    jobs.add(task);
  };
  const accountFor = (id: string) => {
    const existing = accounts.get(id);
    if (existing) {
      return existing;
    }
    const scope = createSpotifyScope(id, {
      ...options,
      track,
      release: () => accounts.delete(id),
    });
    accounts.set(id, scope);
    return scope;
  };

  const slot = (jamId: string, member: RoomMember) => {
    const key = Symbol(member.id);
    let target: RoomState["playback"] | undefined;
    let account: Account | undefined;
    let closed = false;
    let cancel: (() => void) | undefined;
    const attach = async () => {
      const [row] = await options.db
        .select({ id: jamMember.userId })
        .from(jamMember)
        .where(eq(jamMember.id, member.id));
      if (!row || closed || !target) {
        return;
      }
      account = accountFor(row.id);
      account.send({ type: "join", key, jamId, member, target });
    };
    return {
      ordinal: member.joinOrdinal,
      update: (next: RoomState["playback"], resolved: boolean) => {
        if (target?.playbackRev === next.playbackRev && !resolved) {
          return;
        }
        target = next;
        if (account) {
          account.send({ type: "target", key, target: next, resolved });
        } else if (!cancel && next.status !== "idle") {
          const delay = ((member.joinOrdinal - 1) % 20) * 25;
          const timer = options.scheduler.setTimeout(
            () => track(attach()),
            delay
          );
          cancel = () => options.scheduler.clearTimeout(timer);
        }
      },
      stop: () => {
        closed = true;
        cancel?.();
        account?.send({ type: "leave", key });
      },
    };
  };

  type Slots = Map<string, ReturnType<typeof slot>>;
  const rooms = new Map<string, Slots>();
  const end = (id: string) => {
    for (const loop of rooms.get(id)?.values() ?? []) {
      loop.stop();
    }
    rooms.delete(id);
  };
  const update = (state: RoomState, resolved = false, restart?: string) => {
    const { jamId, members, playback } = state;
    const loops: Slots = rooms.get(jamId) ?? new Map();
    rooms.set(jamId, loops);
    const eligible = members.filter(
      (m) => m.provider === "spotify" && m.follow === "on"
    );
    for (const [id, loop] of loops) {
      if (
        id === restart ||
        !eligible.some((m) => m.id === id && m.joinOrdinal === loop.ordinal)
      ) {
        loop.stop();
        loops.delete(id);
      }
    }
    for (const member of eligible) {
      const loop = loops.get(member.id) ?? slot(jamId, member);
      loops.set(member.id, loop);
      loop.update(playback, resolved);
    }
  };
  const drain = async (): Promise<void> => {
    if (jobs.size) {
      await Promise.all(jobs);
      return drain();
    }
  };
  const connection = (id: string, linked: boolean) =>
    accounts.get(id)?.send({ type: "connection", linked });
  const renewal = (id: string) => accounts.get(id)?.renewal?.();
  return { update, end, drain, connection, renewal };
};
