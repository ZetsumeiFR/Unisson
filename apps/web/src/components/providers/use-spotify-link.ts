import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

import { authClient } from "@/lib/auth-client";
import { client, orpc } from "@/utils/orpc";

import type { ProviderFailure } from "./provider-failure";
import { linkFailure, START_FAILURE, verifyFailure } from "./provider-failure";

const VERIFY_KEY = ["providers", "verifySpotify"] as const;
const VERIFY_DEADLINE_MS = 15_000;

const callbackUrl = (
  outcome: "linked" | "linkError",
  redirect: string | undefined
): string => {
  const params = new URLSearchParams({ [outcome]: "spotify" });
  if (redirect) {
    params.set("redirect", redirect);
  }
  return `/onboarding?${params}`;
};

export interface SpotifyLinkOptions {
  /** `?error=` of a refused link. */
  readonly callbackError: string | undefined;
  /** What `providers.status` reports; `undefined` until it has answered. */
  readonly linked: boolean | undefined;
  /** The browser came back from Spotify with `?linkError=spotify`. */
  readonly linkRefused: boolean;
  readonly redirect: string | undefined;
  /** The browser came back from Spotify with `?linked=spotify`. */
  readonly returned: boolean;
  readonly statusFetching: boolean;
}

/**
 * Links Spotify: starts the OAuth round trip, verifies the account once the
 * browser is back, and reports why either step failed.
 */
export const useSpotifyLink = ({
  callbackError,
  linkRefused,
  linked,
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
  const { mutate } = verification;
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
        callbackURL: callbackUrl("linked", redirect),
        errorCallbackURL: callbackUrl("linkError", redirect),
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
  }, [redirect]);

  const verifying =
    shouldVerify &&
    (verification.isIdle ||
      verification.isPending ||
      (verification.isSuccess && statusFetching));

  let failure: ProviderFailure | null = null;
  if (!(starting || verifying)) {
    if (startFailed) {
      failure = { message: START_FAILURE, retry: false };
    } else if (verification.isError) {
      failure = verifyFailure(verification.error);
    } else if (linkRefused) {
      failure = { message: linkFailure(callbackError), retry: false };
    }
  }

  return {
    busy: starting || verifying,
    connect,
    failure,
    retryVerification: verify,
    verifying,
  };
};
