import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { QueryCache, QueryClient } from "@tanstack/react-query";
import type { AppRouterClient } from "@unisson/api/routers/index";
import { toast } from "sonner";

import { ENV } from "../env";
import { getServerUrl } from "../lib/server-url";

export function createQueryClient() {
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (_error, query) => {
        // A region that shows its own error and retry opts out.
        if (query.meta?.inlineError) {
          return;
        }
        toast.error("Le chargement a échoué.", {
          action: {
            label: "Réessayer",
            onClick: () => {
              query.invalidate();
            },
          },
        });
      },
    }),
  });
}

export const queryClient = createQueryClient();

export const link = new RPCLink({
  url: `${getServerUrl(ENV.VITE_SERVER_URL)}/rpc`,
  fetch: (url, options) =>
    fetch(url, {
      ...options,
      credentials: "include",
    }),
});

export const client: AppRouterClient = createORPCClient(link);

export const orpc = createTanstackQueryUtils(client);
