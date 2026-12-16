import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useCallback, useEffect } from "react";

import {
  hasCode,
  INLINE_ERROR,
  retryUnlessRefused,
} from "@/components/jams/request";
import { LINKS_QUERY } from "@/components/providers/links-query";
import { localNow, serverOffsetMs, useClockEstimate } from "@/sync/clock";
import { stands } from "@/sync/jam-session";
import { useJamStream } from "@/sync/use-jam-stream";
import { orpc } from "@/utils/orpc";

import type { Links } from "./viewer";
import { linkFacts, viewerOf } from "./viewer";

/**
 * Names the links a view of the jam is asked with. Nothing is asked before
 * the jam is known to be open and the links are read. Links that failed to
 * load do not hold back the room of a spectator, who has none to lose.
 */
const linksScope = (
  open: boolean,
  linked: Links | undefined,
  failed: boolean
): string | undefined => {
  if (!open) {
    return;
  }
  if (linked) {
    return linkFacts(linked);
  }
  return failed ? "without links" : undefined;
};

/**
 * A jam's room as one of its members sees it, live.
 *
 * The jam is read once per visit: it names the room and says which member is
 * looking. From there the stream tells everything that changes, as it changes:
 * the queue in the member's own catalogue, playback, the members, who hosts
 * and which service this member chose. The member's links are the one thing
 * the server reads for them that the stream does not carry: they are read
 * beside it, and a view is shown only for the links it was asked with.
 */
export const useRoom = (jamId: string) => {
  const router = useRouter();
  const jam = useQuery(
    orpc.jam.get.queryOptions({
      input: { jamId },
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const links = useQuery(LINKS_QUERY);
  const { refetch: readJam } = jam;
  const { refetch: readLinks } = links;
  // A copy kept from an earlier visit may name a service the member has left
  // since: the jam and the member's links are read again at every visit.
  const room = jam.isFetchedAfterMount ? jam.data : undefined;
  const linked = links.isFetchedAfterMount ? links.data : undefined;
  const scope = linksScope(room?.status === "active", linked, links.isError);

  // The stream refuses a member who left, a jam that ended and a session that
  // closed. The jam is asked which it was before the room gives up on it.
  const isClosed = useCallback(
    async (error: unknown) => {
      if (!hasCode(error, "FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED")) {
        return false;
      }
      const read = await readJam();
      if (hasCode(read.error, "UNAUTHORIZED")) {
        // The route's guard sends a visitor without a session to sign in.
        await router.invalidate();
      }
      return read.isSuccess
        ? read.data.status !== "active"
        : hasCode(read.error, "FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED");
    },
    [readJam, router]
  );
  const stream = useJamStream({ isClosed, jamId, scope });
  const { asking: note, view } = stream;

  // A refusal means the room showed something the server no longer grants,
  // as the stream stood when the request left. If the stream has not spoken
  // since, nothing is offered again until it does, which it does by itself
  // when a host or a player changes. If it has, the refusal is about a room
  // that is no longer shown, and what is shown now stays. Either way the
  // member's links, which the stream does not carry, are read again, and no
  // other stream is asked for.
  const asking = useCallback(() => {
    const refused = note();

    return () => {
      readLinks();
      return refused();
    };
  }, [note, readLinks]);

  const me = view?.members.find((member) => member.id === room?.member.id);
  const viewer =
    view && me
      ? viewerOf(
          {
            hostMemberId: view.hostMemberId,
            leaseLost: view.leaseLost,
            live: stands(stream),
            member: me,
          },
          linked
        )
      : undefined;

  // A reason on the member's own sync is the server finding their link
  // wanting (expired, not allowlisted, not Premium). Their links are read
  // again, so the room offers what still stands.
  const reason = me?.syncReason ?? null;
  useEffect(() => {
    if (reason) {
      readLinks();
    }
  }, [readLinks, reason]);

  const measured = useClockEstimate(me?.provider === "apple_music");
  const apple =
    viewer?.catalogue?.provider === "apple_music" &&
    me?.follow === "on" &&
    view?.leaseId
      ? {
          clock: measured,
          jamId,
          leaseLost: view.leaseLost,
          memberId: me.id,
          playable:
            stands(stream) &&
            view.playback.status === "playing" &&
            !!view.binding,
          session: stream.session,
        }
      : null;
  // To the millisecond: every event refines the offset by a fraction of one,
  // which is nothing to redraw the room's clocks for.
  const offsetMs = view
    ? Math.round(serverOffsetMs(view.offsetMs, measured))
    : 0;
  const serverNow = useCallback(() => localNow() + offsetMs, [offsetMs]);

  return {
    apple,
    asking,
    isHost: view
      ? view.hostMemberId === room?.member.id
      : room?.member.role === "host",
    jam,
    linked,
    links,
    me,
    room,
    serverNow,
    stream: { ...stream, leaseNotice: view?.leaseLost && !apple },
    viewer,
  };
};
