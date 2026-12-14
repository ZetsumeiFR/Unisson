import { getServices } from "../context";
import { publicProcedure } from "../index";

export const configRouter = {
  get: publicProcedure.handler(({ context }) => {
    const { env } = getServices(context);
    return {
      providers: {
        spotify: env.spotifyEnabled,
        apple: env.appleEnabled,
        youtube: env.youtubeEnabled,
      },
    };
  }),
};
