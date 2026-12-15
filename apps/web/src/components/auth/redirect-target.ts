import { z } from "zod";

// Any absolute origin works here: only whether the value stays on it matters.
const BASE = "http://unisson.invalid";

/**
 * Resolved the way a browser resolves it, so `//host`, `/\host` and a tab or
 * line break hidden between two slashes all count as leaving the origin.
 */
const isSameOriginPath = (value: string): boolean =>
  value.startsWith("/") &&
  URL.canParse(value, BASE) &&
  new URL(value, BASE).origin === BASE;

/**
 * Where to return once signed in or linked, e.g. an invitation link. Only a
 * path on this origin is kept; anything else is dropped instead of failing
 * the route.
 */
export const redirectTarget = z
  .string()
  .refine(isSameOriginPath)
  .optional()
  .catch(undefined);
