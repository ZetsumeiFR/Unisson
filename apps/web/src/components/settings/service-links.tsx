import type { InferRouterOutputs } from "@orpc/server";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import type { AppRouter } from "@unisson/api/routers/index";
import { Button } from "@unisson/ui/components/button";
import { Spinner } from "@unisson/ui/components/spinner";
import { Link2Icon, PlugZapIcon } from "lucide-react";
import type { MouseEvent, ReactNode, RefObject } from "react";
import { useCallback, useEffect, useRef } from "react";

import { failureCause } from "@/components/jams/request";
import { ProviderAlert } from "@/components/providers/onboarding-states";
import { linkProblem } from "@/components/providers/provider-failure";
import type { Service } from "@/components/providers/services";
import { useAppleLink } from "@/components/providers/use-apple-link";
import { useSpotifyLink } from "@/components/providers/use-spotify-link";
import { orpc } from "@/utils/orpc";

import { ConfirmDialog, useConfirmation } from "./confirm-dialog";
import type { LinkState } from "./service-card";
import { ServiceCard } from "./service-card";

/** The member's links to the music services, as the server holds them. */
export type Links = InferRouterOutputs<AppRouter>["providers"]["status"];

const route = getRouteApi("/_auth/reglages");

const useUnlink = () => {
  const queryClient = useQueryClient();
  return useMutation(
    orpc.providers.unlink.mutationOptions({
      // The card shows the link the server holds: it is read back before the
      // request counts as done.
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: orpc.providers.status.key(),
        }),
    })
  );
};

interface UnlinkDialogProps {
  readonly confirmation: ReturnType<typeof useConfirmation>;
  readonly failure: string | null;
  /** The card's main action: it takes the focus once the link is gone. */
  readonly mainRef: RefObject<HTMLElement | null>;
  readonly onConfirm: () => void;
  readonly pending: boolean;
  readonly service: Service;
}

const UnlinkDialog = ({
  confirmation,
  failure,
  mainRef,
  onConfirm,
  pending,
  service,
}: UnlinkDialogProps) => (
  <ConfirmDialog
    confirmLabel="Délier"
    failure={failure}
    finalFocus={confirmation.completed ? mainRef : confirmation.openerRef}
    onConfirm={onConfirm}
    onDismiss={confirmation.dismiss}
    open={confirmation.open}
    pending={pending}
    title={`Délier ${service.name} ?`}
  >
    Unisson ne pourra plus lancer ta lecture sur {service.name} tant que tu ne
    l'as pas lié à nouveau.
  </ConfirmDialog>
);

const accountLine = (
  link: Links["spotify"] | Links["youtube"],
  service: Service
): string =>
  link.linked && link.displayName
    ? `Compte : ${link.displayName}`
    : service.requirement;

const spotifyState = ({
  errorCode,
  linked,
  status,
}: Links["spotify"]): LinkState => {
  if (linked) {
    return errorCode ? "blocked" : "linked";
  }
  return status === "error" ? "broken" : "unlinked";
};

export interface SpotifyCardProps {
  readonly link: Links["spotify"];
  readonly service: Service;
  readonly statusFetching: boolean;
}

export const SpotifyCard = ({
  link,
  service,
  statusFetching,
}: SpotifyCardProps) => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const state = spotifyState(link);
  const returned = search.linked === "spotify";
  const spotify = useSpotifyLink({
    active: true,
    callbackError: search.error,
    linked: link.linked,
    linkRefused: search.linkError === "spotify",
    page: "/reglages",
    redirect: undefined,
    returned,
    statusFetching,
  });
  const unlink = useUnlink();
  const confirmation = useConfirmation(state);
  const mainRef = useRef<HTMLButtonElement>(null);

  // Once Spotify's return has been dealt with it leaves the URL: opening the
  // page again must not verify, and so replace, what the server recorded.
  const isDealtWith =
    returned &&
    !spotify.verifying &&
    (link.linked || spotify.failure?.retry === false);
  useEffect(() => {
    if (isDealtWith) {
      navigate({ replace: true, search: { section: "services" } });
    }
  }, [isDealtWith, navigate]);

  const { ask } = confirmation;
  const { mutate, reset } = unlink;
  const handleAsk = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      reset();
      ask(event.currentTarget);
    },
    [ask, reset]
  );
  const handleUnlink = useCallback(
    () => mutate({ provider: "spotify" }),
    [mutate]
  );

  const canUnlink = state === "linked" || state === "blocked";
  const isBusy = spotify.busy || unlink.isPending;

  let notice: ReactNode = null;
  if (spotify.failure) {
    notice = (
      <ProviderAlert
        failure={spotify.failure}
        onRetry={spotify.retryVerification}
      />
    );
  } else if (link.errorCode && !spotify.busy) {
    notice = (
      <ProviderAlert
        failure={{ message: linkProblem(link.errorCode), retry: false }}
        onRetry={spotify.retryVerification}
        title={
          state === "broken"
            ? "Liaison interrompue"
            : "Lecture refusée par Spotify"
        }
      />
    );
  }

  let label = "Délier";
  let icon: ReactNode = null;
  if (!canUnlink) {
    label = `${state === "broken" ? "Relier" : "Lier"} ${service.name}`;
    icon = spotify.busy ? (
      <Spinner aria-hidden="true" data-icon="inline-start" />
    ) : (
      <PlugZapIcon aria-hidden="true" data-icon="inline-start" />
    );
  }

  return (
    <ServiceCard
      description={
        spotify.verifying ? (
          <span role="status">Vérification de ton compte…</span>
        ) : (
          accountLine(link, service)
        )
      }
      notice={notice}
      service={service}
      state={state}
    >
      <Button
        className="max-w-full"
        disabled={isBusy}
        onClick={canUnlink ? handleAsk : spotify.connect}
        ref={mainRef}
        size="sm"
        type="button"
        variant={canUnlink ? "outline" : "default"}
      >
        {icon}
        <span className="truncate">{label}</span>
      </Button>
      {state === "broken" ? (
        <Button
          className="max-w-full"
          disabled={isBusy}
          onClick={handleAsk}
          size="sm"
          type="button"
          variant="outline"
        >
          <span className="truncate">Délier</span>
        </Button>
      ) : null}
      <UnlinkDialog
        confirmation={confirmation}
        failure={
          unlink.isError
            ? failureCause(
                unlink.error,
                "Spotify n'a pas pu être délié. Réessaie."
              )
            : null
        }
        mainRef={mainRef}
        onConfirm={handleUnlink}
        pending={unlink.isPending}
        service={service}
      />
    </ServiceCard>
  );
};

export interface AppleCardProps {
  readonly link: Links["apple"];
  readonly service: Service;
}

export const AppleCard = ({ link, service }: AppleCardProps) => {
  const apple = useAppleLink();
  const state: LinkState = link.linked ? "linked" : "unlinked";
  const confirmation = useConfirmation(state);
  const mainRef = useRef<HTMLButtonElement>(null);
  const { ask } = confirmation;
  const { reset } = apple;
  const handleAsk = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      reset();
      ask(event.currentTarget);
    },
    [ask, reset]
  );
  // Unlinking signs out of MusicKit first, so it needs MusicKit loaded.
  const canUnlink = link.linked && !apple.retry;

  let title = "Liaison Apple Music impossible";
  if (apple.retry) {
    title = "Chargement impossible";
  } else if (link.linked) {
    title = "Déliaison impossible";
  }

  let label = `Lier ${service.name}`;
  if (canUnlink) {
    label = "Délier";
  } else if (apple.retry) {
    label = "Réessayer";
  }

  let icon: ReactNode = null;
  if (apple.busy && !confirmation.open) {
    icon = <Spinner aria-hidden="true" data-icon="inline-start" />;
  } else if (!(canUnlink || apple.retry)) {
    icon = <PlugZapIcon aria-hidden="true" data-icon="inline-start" />;
  }

  return (
    <ServiceCard
      description={
        link.linked && link.storefront
          ? `Catalogue : ${link.storefront.toUpperCase()}`
          : service.requirement
      }
      notice={
        apple.message && !confirmation.open ? (
          <ProviderAlert
            failure={{ message: apple.message, retry: false }}
            onRetry={apple.connect}
            title={title}
          />
        ) : null
      }
      service={service}
      state={state}
    >
      <Button
        className="max-w-full"
        disabled={apple.busy}
        onClick={canUnlink ? handleAsk : apple.connect}
        ref={mainRef}
        size="sm"
        type="button"
        variant={canUnlink ? "outline" : "default"}
      >
        {icon}
        <span className="truncate">{label}</span>
      </Button>
      <UnlinkDialog
        confirmation={confirmation}
        failure={apple.message ?? null}
        mainRef={mainRef}
        onConfirm={apple.disconnect}
        pending={apple.busy}
        service={service}
      />
    </ServiceCard>
  );
};

export interface YoutubeCardProps {
  readonly link: Links["youtube"];
  readonly service: Service;
}

export const YoutubeCard = ({ link, service }: YoutubeCardProps) => {
  const state: LinkState = link.linked ? "linked" : "unlinked";
  const unlink = useUnlink();
  const confirmation = useConfirmation(state);
  // The main action is a button while linked and a link to the pairing page
  // otherwise: one ref follows whichever is drawn.
  const mainRef = useRef<HTMLElement | null>(null);
  const attachMain = useCallback((node: HTMLElement | null) => {
    mainRef.current = node;
  }, []);
  const { ask } = confirmation;
  const { mutate, reset } = unlink;
  const handleAsk = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      reset();
      ask(event.currentTarget);
    },
    [ask, reset]
  );
  const handleUnlink = useCallback(
    () => mutate({ provider: "youtube_music" }),
    [mutate]
  );

  return (
    <ServiceCard
      description={accountLine(link, service)}
      service={service}
      state={state}
    >
      {link.linked ? (
        <Button
          className="max-w-full"
          disabled={unlink.isPending}
          onClick={handleAsk}
          ref={attachMain}
          size="sm"
          type="button"
          variant="outline"
        >
          <span className="truncate">Délier</span>
        </Button>
      ) : (
        <Button
          className="max-w-full"
          nativeButton={false}
          render={<Link ref={attachMain} to="/appairage" />}
          size="sm"
        >
          <Link2Icon aria-hidden="true" data-icon="inline-start" />
          <span className="truncate">{service.connectLabel}</span>
        </Button>
      )}
      <UnlinkDialog
        confirmation={confirmation}
        failure={
          unlink.isError
            ? failureCause(
                unlink.error,
                "YouTube Music n'a pas pu être délié. Réessaie."
              )
            : null
        }
        mainRef={mainRef}
        onConfirm={handleUnlink}
        pending={unlink.isPending}
        service={service}
      />
    </ServiceCard>
  );
};
