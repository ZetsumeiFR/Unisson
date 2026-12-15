import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@unisson/api/routers/index";

import type { ProviderId } from "@/components/app-shell/provider-logo";
import { INLINE_ERROR, retryUnlessRefused } from "@/components/jams/request";
import { orpc } from "@/utils/orpc";

export type Queue = InferRouterOutputs<AppRouter>["queue"]["list"];
export type QueueEntry = Queue["upcoming"][number];

/** What the room knows about the person looking at it. */
export interface Viewer {
  readonly isHost: boolean;
  /** The service the member listens through; `null` for a spectator. */
  readonly provider: ProviderId | null;
}

export const queueKey = (jamId: string) =>
  orpc.queue.list.queryKey({ input: { jamId } });

export const queueOptions = (jamId: string) =>
  orpc.queue.list.queryOptions({
    input: { jamId },
    meta: INLINE_ERROR,
    retry: retryUnlessRefused,
  });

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
