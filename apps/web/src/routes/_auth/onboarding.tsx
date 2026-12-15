import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { redirectTarget } from "@/components/auth/redirect-target";
import { ProviderOnboarding } from "@/components/providers/provider-onboarding";
import { SERVICES } from "@/components/providers/services";

/** Better Auth comes back from Spotify with one of these, plus `error` on a failure. */
const spotifyOutcome = z.literal("spotify").optional().catch(undefined);

export const Route = createFileRoute("/_auth/onboarding")({
  component: ProviderOnboarding,
  // An unknown value is dropped instead of failing the route: these arrive
  // from an OAuth redirect and from shared links.
  validateSearch: z.object({
    error: z.string().optional().catch(undefined),
    linked: spotifyOutcome,
    linkError: spotifyOutcome,
    redirect: redirectTarget,
    service: z
      .enum(SERVICES.map((service) => service.id))
      .optional()
      .catch(undefined),
  }),
});
