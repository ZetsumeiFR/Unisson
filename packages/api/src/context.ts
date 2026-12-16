import type { Session } from "@unisson/auth";
import type { Database } from "@unisson/db";

import type { JamRuntime } from "./jam/runtime";
import type { AppleCredentials } from "./providers/apple-token";

export interface Services {
  apple?: AppleCredentials & { origin: string };
  env: {
    spotifyEnabled: boolean;
    appleEnabled: boolean;
    youtubeEnabled: boolean;
    spotifyApiBaseUrl: string;
  };
  getSpotifyAccessToken: (userId: string) => Promise<string | null>;
  spotifyLimit?: (userId: string, response?: Response, retry?: number) => void;
  unlinkSpotify: (userId: string) => Promise<void>;
}

export interface Context {
  bearerSession?: boolean;
  db: Database;
  runtime: JamRuntime;
  services?: Services;
  session: Session | null;
}

export const getServices = ({ services }: Context): Services => {
  if (!services) {
    throw new Error("Provider services not configured");
  }
  return services;
};
