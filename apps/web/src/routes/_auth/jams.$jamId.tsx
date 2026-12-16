import { createFileRoute } from "@tanstack/react-router";

import { JamRoom } from "@/components/jams/jam-room";

const JamRoute = () => {
  const { jamId } = Route.useParams();

  // Keyed by jam: what one jam's stream said is never shown for another.
  return <JamRoom jamId={jamId} key={jamId} />;
};

export const Route = createFileRoute("/_auth/jams/$jamId")({
  component: JamRoute,
  head: () => ({ meta: [{ title: "Jam - Unisson" }] }),
});
