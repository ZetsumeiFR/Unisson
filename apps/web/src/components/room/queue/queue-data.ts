import type { InferRouterOutputs } from "@orpc/server";
import type { QueryClient } from "@tanstack/react-query";
import type { AppRouter } from "@unisson/api/routers/index";

import { INLINE_ERROR } from "@/components/jams/request";
import type { Catalogue } from "@/components/room/viewer";
import { scopeOf } from "@/components/room/viewer";
import type { ViewerChecks } from "@/components/room/viewer-checks";
import {
  retryUnlessMoved,
  unlessTurnedAway,
} from "@/components/room/viewer-checks";
import { orpc } from "@/utils/orpc";

export type Queue = InferRouterOutputs<AppRouter>["queue"]["list"];
export type QueueEntry = Queue["upcoming"][number];

/**
 * Every copy of a jam's queue, whichever catalogue it was read for: what a
 * change to the queue makes stale.
 */
export const queueKey = (jamId: string) =>
  orpc.queue.list.queryKey({ input: { jamId } });

/** The copy read for one catalogue, which `scope` names. */
export const scopedQueueKey = (jamId: string, scope: string) =>
  orpc.queue.list.queryKey({
    input: { jamId },
    queryKey: [...queueKey(jamId), scope],
  });

/**
 * Whether a copy of the queue was read for another catalogue than the
 * viewer's: one of its tracks is matched on a service the viewer is not on.
 */
const isForeign = (
  { current, upcoming }: Queue,
  catalogue: Catalogue | null
): boolean =>
  [current, ...upcoming].some(
    (entry) =>
      entry !== null &&
      !entry.unavailable &&
      entry.provider !== catalogue?.provider
  );

/**
 * The copy of the queue read for the viewer's catalogue. An answer does not
 * say which catalogue it was read for, so it is kept only once the server has
 * confirmed, after it, that the viewer is still the one it was asked for.
 */
export const queueOptions = (
  jamId: string,
  catalogue: Catalogue | null,
  checks: ViewerChecks
) =>
  orpc.queue.list.queryOptions({
    input: { jamId },
    meta: INLINE_ERROR,
    queryFn: async ({ signal }) => {
      const queue = await checks.guard(
        orpc.queue.list.call({ jamId }, { signal })
      );
      await checks.confirm(signal);
      if (isForeign(queue, catalogue)) {
        throw checks.moved();
      }
      return queue;
    },
    queryKey: scopedQueueKey(jamId, scopeOf(catalogue)),
    refetchOnMount: unlessTurnedAway,
    retry: retryUnlessMoved,
    retryOnMount: unlessTurnedAway,
  });

/**
 * After a change to the queue, every copy is read again. A read sent before
 * the change is dropped first: it answers with the queue as it was, and a
 * first read still under way would not be replaced by a later one.
 */
export const rereadQueue = async (queryClient: QueryClient, jamId: string) => {
  const queryKey = queueKey(jamId);
  await queryClient.cancelQueries({ queryKey });
  await queryClient.invalidateQueries({ queryKey });
};

/**
 * A track with no match on the member's service comes with its canonical
 * title only: no other service's metadata reaches this member.
 */
export const entryTitle = (entry: QueueEntry): string =>
  entry.unavailable ? entry.canonicalTitle : (entry.title ?? "Titre inconnu");

export const entryArtist = (entry: QueueEntry): string =>
  entry.unavailable
    ? entry.canonicalArtist
    : (entry.artist ?? "Artiste inconnu");
