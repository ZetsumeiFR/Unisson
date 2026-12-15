import type { Context as ApiContext } from "@unisson/api/context";
import type { Context as HonoContext } from "hono";
import { auth, db, services } from "./services";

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
    db,
    services,
    session,
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
