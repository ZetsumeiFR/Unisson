import type { RouterClient } from "@orpc/server";

import { protectedProcedure, publicProcedure } from "../index";
import { configRouter } from "./config";
import { jamRouter } from "./jam";
import { providersRouter } from "./providers";

export const appRouter = {
  config: configRouter,
  jam: jamRouter,
  providers: providersRouter,
  healthCheck: publicProcedure.handler(() => "OK"),
  privateData: protectedProcedure.handler(({ context }) => ({
    message: "This is private",
    user: context.session?.user,
  })),
};
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;
