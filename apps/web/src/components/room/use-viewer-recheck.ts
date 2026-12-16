import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { orpc } from "@/utils/orpc";

/**
 * An answer read for another catalogue than the one on screen means the room's
 * idea of who is looking is out of date, as when the member changes service on
 * another device. The room then asks again who is looking. Its caller shows
 * nothing of that answer meanwhile.
 */
export const useViewerRecheck = (jamId: string, foreign: boolean) => {
  const queryClient = useQueryClient();

  useEffect(() => {
    if (foreign) {
      queryClient.invalidateQueries({
        queryKey: orpc.jam.get.queryKey({ input: { jamId } }),
      });
      queryClient.invalidateQueries({ queryKey: orpc.providers.status.key() });
    }
  }, [foreign, jamId, queryClient]);
};
