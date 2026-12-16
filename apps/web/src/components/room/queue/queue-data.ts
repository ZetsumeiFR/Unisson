import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@unisson/api/routers/index";

import { INLINE_ERROR, retryUnlessRefused } from "@/components/jams/request";
import type { Catalogue } from "@/components/room/viewer";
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

export const queueOptions = (jamId: string, scope: string) =>
  orpc.queue.list.queryOptions({
    input: { jamId },
    meta: INLINE_ERROR,
    queryKey: scopedQueueKey(jamId, scope),
    retry: retryUnlessRefused,
  });

/**
 * Whether a copy of the queue was read for another catalogue than the
 * viewer's: one of its tracks is matched on a service the viewer is not on.
 */
export const isForeign = (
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
 * A track with no match on the member's service comes with its canonical
 * title only: no other service's metadata reaches this member.
 */
export const entryTitle = (entry: QueueEntry): string =>
  entry.unavailable ? entry.canonicalTitle : (entry.title ?? "Titre inconnu");

export const entryArtist = (entry: QueueEntry): string =>
  entry.unavailable
    ? entry.canonicalArtist
    : (entry.artist ?? "Artiste inconnu");
