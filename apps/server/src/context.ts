import type { Context as ApiContext } from "@unisson/api/context";
import type { Context as HonoContext } from "hono";
import { auth, db, runtime, services } from "./services";

export interface CreateContextOptions {
  context: HonoContext;
}

export async function createContext({
  context,
}: CreateContextOptions): Promise<ApiContext> {
  const session = await auth.api.getSession({
    headers: context.req.raw.headers,
  });
  return {
    bearerSession:
      session !== null &&
      context.req.header("authorization") === `Bearer ${session.session.token}`,
    db,
    runtime,
    services,
    session,
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
