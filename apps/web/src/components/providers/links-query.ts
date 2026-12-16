import { INLINE_ERROR, retryUnlessRefused } from "@/components/jams/request";
import { orpc } from "@/utils/orpc";

/**
 * The member's links to the music services. Every place that depends on them
 * reads this one copy: links found changed in one place are changed for all.
 */
export const LINKS_QUERY = orpc.providers.status.queryOptions({
  meta: INLINE_ERROR,
  retry: retryUnlessRefused,
});
