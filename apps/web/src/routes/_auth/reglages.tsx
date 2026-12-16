import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { spotifyReturnSearch } from "@/components/providers/use-spotify-link";
import { SECTIONS } from "@/components/settings/sections";
import { SettingsPage } from "@/components/settings/settings-page";

export const Route = createFileRoute("/_auth/reglages")({
  component: SettingsPage,
  // An unknown value is dropped instead of failing the route: these arrive
  // from an OAuth redirect and from links to a section.
  validateSearch: z.object({
    ...spotifyReturnSearch,
    section: z
      .enum(SECTIONS.map((section) => section.id))
      .optional()
      .catch(undefined),
  }),
});
