import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { INLINE_ERROR, retryUnlessRefused } from "@/components/jams/request";
import { orpc } from "@/utils/orpc";

import { queueKey } from "./queue/queue-data";
import { linkFacts, scopeOf, viewerOf } from "./viewer";
import { wasTurnedAway } from "./viewer-checks";

/**
 * Who is looking at a jam's room, as far as the room knows. The jam says which
 * service the member chose and whether they host; their links say whether that
 * service still stands, and on which storefront.
 *
 * Nobody tells the room when either changes on another device. So it trusts
 * its reading only until something casts doubt on it, a refusal, an answer for
 * another member than the one shown, links that changed, and from then on
 * knows no viewer until both are read again.
 */
export const useViewer = (jamId: string) => {
  const queryClient = useQueryClient();
  const jam = useQuery(
    orpc.jam.get.queryOptions({
      input: { jamId },
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const links = useQuery(
    orpc.providers.status.queryOptions({
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const { refetch: readJam } = jam;
  const { refetch: readLinks } = links;
  // How many readings are under way since something cast doubt on the viewer.
  const [rechecks, setRechecks] = useState(0);
  // The links the jam was last read with; none before the first reading.
  const [trustedLinks, setTrustedLinks] = useState<string | null>(null);
  const recheck = useCallback(async () => {
    setRechecks((running) => running + 1);
    try {
      const [, read] = await Promise.all([readJam(), readLinks()]);
      if (read.data) {
        setTrustedLinks(linkFacts(read.data));
      }
    } finally {
      setRechecks((running) => running - 1);
    }
  }, [readJam, readLinks]);

  const currentLinks =
    links.isFetchedAfterMount && links.data ? linkFacts(links.data) : undefined;
  // Links that change under an open room say the member is no longer who the
  // room shows. From the moment they are seen, nobody is known to be looking
  // until the jam is read again with them.
  const linksMoved =
    trustedLinks !== null &&
    currentLinks !== undefined &&
    trustedLinks !== currentLinks;
  useEffect(() => {
    if (currentLinks === undefined) {
      return;
    }
    // The first links of a visit are read along with the jam.
    if (trustedLinks === null) {
      setTrustedLinks(currentLinks);
      return;
    }
    if (linksMoved && rechecks === 0) {
      recheck();
    }
  }, [currentLinks, linksMoved, recheck, rechecks, trustedLinks]);

  // A copy kept from an earlier visit may name a service the member has left
  // since. So the jam and the member's links are read again at every visit.
  const room = jam.isFetchedAfterMount ? jam.data : undefined;
  const viewer =
    room && rechecks === 0 && !linksMoved
      ? viewerOf(room, links.isFetchedAfterMount ? links.data : undefined)
      : undefined;

  const viewerName = viewer
    ? `${viewer.isHost ? "host" : "member"} ${scopeOf(viewer.catalogue)}`
    : undefined;
  // A read of the queue that was refused to another viewer, or made while the
  // viewer was changing, says nothing about the one who is looking now: it
  // starts afresh, instead of standing as this viewer's failure.
  const lastViewer = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (viewerName === undefined) {
      return;
    }
    const previous = lastViewer.current;
    lastViewer.current = viewerName;
    if (previous !== undefined && previous !== viewerName) {
      queryClient.resetQueries({
        predicate: wasTurnedAway,
        queryKey: queueKey(jamId),
      });
    }
  }, [jamId, queryClient, viewerName]);

  return { jam, links, recheck, room, viewer };
};
