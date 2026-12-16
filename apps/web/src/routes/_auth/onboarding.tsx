import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { redirectTarget } from "@/components/auth/redirect-target";
import { ProviderOnboarding } from "@/components/providers/provider-onboarding";
import { SERVICES } from "@/components/providers/services";
import { spotifyReturnSearch } from "@/components/providers/use-spotify-link";

export const Route = createFileRoute("/_auth/onboarding")({
  component: ProviderOnboarding,
  // An unknown value is dropped instead of failing the route: these arrive
  // from an OAuth redirect and from shared links.
  validateSearch: z.object({
    ...spotifyReturnSearch,
    redirect: redirectTarget,
    service: z
      .enum(SERVICES.map((service) => service.id))
      .optional()
      .catch(undefined),
  }),
});
