import { session, user } from "@unisson/db/schema/auth";
import { eq } from "drizzle-orm";

import { releaseHostSeats } from "./jam/jam-store";
import type { JamRuntime } from "./jam/runtime";

// The user row cascades to its sessions, credentials, links, devices, pairing
// codes and memberships. It goes in the transaction that takes the user out of
// its jams: either all of that happens or none of it.
export const deleteAccount = async (runtime: JamRuntime, userId: string) => {
  const sessions = await runtime.leaveAll(userId, async (tx) => {
    await releaseHostSeats(tx, userId);
    const closed = await tx
      .delete(session)
      .where(eq(session.userId, userId))
      .returning({ id: session.id });
    await tx.delete(user).where(eq(user.id, userId));
    return closed;
  });
  runtime.spotifyConnection(userId, false);
  await Promise.all(sessions.map(({ id }) => runtime.revokeSession(id)));
};
