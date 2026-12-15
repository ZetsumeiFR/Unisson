import { createFileRoute } from "@tanstack/react-router";

import { InvitePage } from "@/components/jams/invite-page";

const InviteRoute = () => {
  const { code } = Route.useParams();

  // Invitation codes are Crockford base32: their letters carry no case.
  return <InvitePage code={code.toUpperCase()} />;
};

export const Route = createFileRoute("/j/$code")({
  component: InviteRoute,
  head: () => ({ meta: [{ title: "Invitation - Unisson" }] }),
});
