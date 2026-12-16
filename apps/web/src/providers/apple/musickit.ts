import { client } from "@/utils/orpc";

import type { ApplePlayer } from "./adapter";

interface MusicKitInstance extends ApplePlayer {
  authorize: () => Promise<string | undefined>;
  readonly isAuthorized: boolean;
  readonly storefrontId: string;
  unauthorize: () => Promise<void>;
}

interface MusicKit {
  configure: (config: {
    app: { name: string; build: string };
    developerToken: string;
  }) => Promise<MusicKitInstance>;
}

declare global {
  interface Window {
    MusicKit?: MusicKit;
  }
}

const deadlineMs = 15_000;
const unavailable = "Apple Music est indisponible. Réessaie.";

const loadScript = (): Promise<MusicKit> => {
  if (window.MusicKit) {
    return Promise.resolve(window.MusicKit);
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const finish = () => {
      window.clearTimeout(timer);
      document.removeEventListener("musickitloaded", finish);
      script.onerror = null;
      if (window.MusicKit) {
        resolve(window.MusicKit);
      } else {
        script.remove();
        reject(new Error(unavailable));
      }
    };
    const timer = window.setTimeout(finish, deadlineMs);
    document.addEventListener("musickitloaded", finish);
    script.onerror = finish;
    script.src = "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
    document.head.append(script);
  });
};

const configure = async () => {
  const developerToken = await client.providers.apple.developerToken(
    undefined,
    { signal: AbortSignal.timeout(deadlineMs) }
  );
  const kit = await loadScript();
  return kit.configure({
    developerToken,
    app: { name: "Unisson", build: "1.0.0" },
  });
};

let pending: Promise<MusicKitInstance> | undefined;

// Prepare on entry to the Apple step so authorize can open its popup on click.
export const prepareMusicKit = () => {
  pending ??= configure().catch((error: unknown) => {
    pending = undefined;
    throw error;
  });
  return pending;
};

export class AppleLinkError extends Error {}

const refused = "Autorisation Apple Music refusée.";

export const authorizeMusicKit = async (music: MusicKitInstance) => {
  // MusicKit owns the Music User Token. Never return it to the app or the API.
  try {
    if (await music.authorize()) {
      return music;
    }
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "SUBSCRIPTION_ERROR"
    ) {
      throw new AppleLinkError(
        "Un abonnement Apple Music est requis pour écouter en entier.",
        { cause: error }
      );
    }
  }
  throw new AppleLinkError(refused);
};
