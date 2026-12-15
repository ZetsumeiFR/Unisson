import { createFileRoute } from "@tanstack/react-router";

import { JamsDashboard } from "@/components/jams/jams-dashboard";

export const Route = createFileRoute("/_auth/dashboard")({
  component: JamsDashboard,
  head: () => ({ meta: [{ title: "Mes jams - Unisson" }] }),
});
