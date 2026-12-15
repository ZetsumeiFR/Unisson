import { ORPCError } from "@orpc/client";

import { UNREACHABLE } from "@/components/auth/auth-failure";

/** A region that shows its own error and retry opts out of the global toast. */
export const INLINE_ERROR = { inlineError: true } as const;

/** Whether the server answered with one of these oRPC codes. */
export const hasCode = (error: unknown, ...codes: readonly string[]): boolean =>
  error instanceof ORPCError && codes.includes(error.code);

const MAX_RETRIES = 3;

/** A refusal is an answer: only a request that got none is worth sending again. */
export const retryUnlessRefused = (
  failureCount: number,
  error: unknown
): boolean =>
  failureCount < MAX_RETRIES &&
  !hasCode(error, "BAD_REQUEST", "FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED");

/** Why a write did not go through: the server said no, or it never answered. */
export const failureCause = (error: unknown, refused: string): string =>
  error instanceof ORPCError ? refused : UNREACHABLE;
