import type { Context as ApiContext } from "@unisson/api/context";
import type { Context as HonoContext } from "hono";
import { auth, createServices, db } from "./services";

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
    services: createServices(context.req.raw.headers),
    session,
  };
}

export type Context = Awaited<ReturnType<typeof createContext>>;
