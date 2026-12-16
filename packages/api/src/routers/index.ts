import type { RouterClient } from "@orpc/server";

import { protectedProcedure, publicProcedure } from "../index";
import { createMatching } from "../jam/queue-store";
import { createResolver } from "../jam/track-resolver";
import { createCatalogRouter } from "./catalog";
import { configRouter } from "./config";
import { devicesRouter } from "./devices";
import { clockRouter, jamRouter } from "./jam";
import { meRouter } from "./me";
import { createProvidersRouter } from "./providers";
import { createQueueRouter } from "./queue";

export const createAppRouter = (resolver = createResolver()) => {
  const { schedule, drain } = createMatching(resolver);
  const router = {
    catalog: createCatalogRouter(resolver),
    clock: clockRouter,
    config: configRouter,
    devices: devicesRouter,
    me: meRouter,
    jam: {
      ...jamRouter,
      join: jamRouter.join.use(async ({ context, next }) => {
        const result = await next();
        if (result.output.provider) {
          schedule(context.db, result.output.jamId);
        }
        return result;
      }),
      setProvider: jamRouter.setProvider.use(async ({ context, next }) => {
        const result = await next();
        if (result.output.provider) {
          schedule(context.db, result.output.jamId);
        }
        return result;
      }),
    },
    providers: createProvidersRouter(schedule),
    queue: createQueueRouter(resolver, schedule),
    healthCheck: publicProcedure.handler(() => "OK"),
    privateData: protectedProcedure.handler(({ context }) => ({
      message: "This is private",
      user: context.session?.user,
    })),
  };
  return { router, drain, schedule };
};
export const { router: appRouter } = createAppRouter();
export type AppRouter = typeof appRouter;
export type AppRouterClient = RouterClient<typeof appRouter>;
