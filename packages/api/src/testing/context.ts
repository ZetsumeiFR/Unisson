import type { Session } from "@unisson/auth";
import type { Database } from "@unisson/db";

import type { Context } from "../context";
import { createJamRuntime } from "../jam/runtime";

const SESSION_TTL_MS = 3_600_000;

export const testSession = (userId: string): Session => {
  const now = new Date();
  return {
    session: {
      id: `session-${userId}`,
      token: `token-${userId}`,
      userId,
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      createdAt: now,
      updatedAt: now,
      ipAddress: null,
      userAgent: null,
    },
    user: {
      id: userId,
      name: `Test ${userId}`,
      email: `${userId}@example.test`,
      emailVerified: true,
      image: null,
      createdAt: now,
      updatedAt: now,
    },
  };
};

/** Builds a procedure context; omit userId for an anonymous caller. */
export const testContext = ({
  db,
  userId,
  runtime = createJamRuntime({
    db,
    clock: Date,
    scheduler: { setTimeout, clearTimeout },
  }),
}: {
  db: Database;
  userId?: string;
  runtime?: Context["runtime"];
}): Context => ({
  db,
  runtime,
  session: userId ? testSession(userId) : null,
});
