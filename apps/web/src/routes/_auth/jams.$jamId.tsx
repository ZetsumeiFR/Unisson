import { createFileRoute } from "@tanstack/react-router";

import { JamRoom } from "@/components/jams/jam-room";

const JamRoute = () => {
  const { jamId } = Route.useParams();

  return <JamRoom jamId={jamId} />;
};

export const Route = createFileRoute("/_auth/jams/$jamId")({
  component: JamRoute,
  head: () => ({ meta: [{ title: "Jam - Unisson" }] }),
});
