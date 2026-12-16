import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { z } from "zod";

import { authClient } from "@/lib/auth-client";
import { client, orpc } from "@/utils/orpc";

import type { ProviderFailure } from "./provider-failure";
import { linkFailure, START_FAILURE, verifyFailure } from "./provider-failure";

const VERIFY_KEY = ["providers", "verifySpotify"] as const;
const VERIFY_DEADLINE_MS = 15_000;

const outcome = z.literal("spotify").optional().catch(undefined);

/**
 * What Better Auth adds to the page it returns to after Spotify: one of the
 * two outcomes, plus `error` when the link failed.
 */
export const spotifyReturnSearch = {
  error: z.string().optional().catch(undefined),
  linked: outcome,
  linkError: outcome,
};

const callbackUrl = (
  page: SpotifyLinkOptions["page"],
  result: "linked" | "linkError",
  redirect: string | undefined
): string => {
  const params = new URLSearchParams({ [result]: "spotify" });
  if (redirect) {
    params.set("redirect", redirect);
  }
  return `${page}?${params}`;
};

export interface SpotifyLinkOptions {
  /** Spotify is the service being linked: its failure and pending state show nowhere else. */
  readonly active: boolean;
  readonly callbackError: string | undefined;
  readonly linked: boolean | undefined;
  readonly linkRefused: boolean;
  /** The page that starts the link and takes Spotify's return. */
  readonly page: "/onboarding" | "/reglages";
  readonly redirect: string | undefined;
  readonly returned: boolean;
  readonly statusFetching: boolean;
}

export const useSpotifyLink = ({
  active,
  callbackError,
  linkRefused,
  linked,
  page,
  redirect,
  returned,
  statusFetching,
}: SpotifyLinkOptions) => {
  const queryClient = useQueryClient();
  const [starting, setStarting] = useState(false);
  const [startFailed, setStartFailed] = useState(false);

  const verification = useMutation({
    mutationFn: () =>
      client.providers.verifySpotify(undefined, {
        signal: AbortSignal.timeout(VERIFY_DEADLINE_MS),
      }),
    mutationKey: VERIFY_KEY,
    // Accepted, refused or timed out: read the stored link back before any
    // outcome is shown.
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: orpc.providers.status.key() }),
  });
  const { mutate, reset: resetVerification } = verification;
  const verify = useCallback(() => mutate(), [mutate]);

  const shouldVerify = returned && linked === false;
  useEffect(() => {
    // The pending request is the guard, so a second effect run cannot send
    // a second one.
    if (
      shouldVerify &&
      queryClient.isMutating({ mutationKey: VERIFY_KEY }) === 0
    ) {
      verify();
    }
  }, [shouldVerify, queryClient, verify]);

  useEffect(() => {
    // Coming back with the browser's Back button restores this page with
    // `starting` still set, although the redirect it waited for is over.
    const release = (event: PageTransitionEvent) => {
      if (event.persisted) {
        setStarting(false);
      }
    };
    window.addEventListener("pageshow", release);
    return () => window.removeEventListener("pageshow", release);
  }, []);

  const connect = useCallback(async () => {
    setStarting(true);
    setStartFailed(false);
    let leaving = false;
    try {
      const { error } = await authClient.linkSocial({
        callbackURL: callbackUrl(page, "linked", redirect),
        errorCallbackURL: callbackUrl(page, "linkError", redirect),
        provider: "spotify",
      });
      leaving = !error;
    } catch {
      leaving = false;
    }
    // On success the browser is on its way to Spotify: stay locked.
    if (!leaving) {
      setStartFailed(true);
      setStarting(false);
    }
  }, [page, redirect]);

  const reset = useCallback(() => {
    setStartFailed(false);
    resetVerification();
  }, [resetVerification]);

  const verifying =
    active &&
    shouldVerify &&
    (verification.isIdle ||
      verification.isPending ||
      (verification.isSuccess && statusFetching));

  let failure: ProviderFailure | null = null;
  if (active && !(starting || verifying)) {
    if (startFailed) {
      failure = { message: START_FAILURE, retry: false };
    } else if (verification.isError) {
      failure = verifyFailure(verification.error);
    } else if (linkRefused) {
      failure = { message: linkFailure(callbackError), retry: false };
    }
  }

  return {
    busy: active && (starting || verifying),
    connect,
    failure,
    reset,
    retryVerification: verify,
    verifying,
  };
};
