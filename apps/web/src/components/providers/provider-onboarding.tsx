import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { Card } from "@unisson/ui/components/card";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { targetPathname } from "@/components/auth/redirect-target";
import { orpc } from "@/utils/orpc";

import { OnboardingProgress } from "./onboarding-progress";
import {
  LoadFailure,
  NoServiceStep,
  ProviderAlert,
  StepSkeleton,
} from "./onboarding-states";
import type { ConnectStepProps } from "./onboarding-steps";
import { ChooseStep, ConnectStep, ReadyStep } from "./onboarding-steps";
import type { Service, ServiceId } from "./services";
import { SERVICES } from "./services";
import { useAppleLink } from "./use-apple-link";
import { useSpotifyLink } from "./use-spotify-link";

const route = getRouteApi("/_auth/onboarding");

/** Both reads show their own error with a retry, so they skip the global toast. */
const INLINE_ERROR = { inlineError: true } as const;

const WizardCard = ({ children }: { readonly children: ReactNode }) => (
  <Card className="mx-auto w-full max-w-lg wrap-anywhere">{children}</Card>
);

/**
 * Where « Appairer l'agent » leads. An agent waiting to be paired may have
 * sent the visitor here through the sign-up: its code is in the page to return
 * to, so pairing goes back there instead of opening an empty pairing page.
 */
const pairingAction = (
  redirect: string | undefined,
  leave: () => void
): ConnectStepProps["onConnect"] =>
  redirect !== undefined && targetPathname(redirect) === "/appairage"
    ? leave
    : "/appairage";

const AppleStep = ({
  continueLabel,
  linked,
  onLeave,
  service,
}: {
  readonly continueLabel: string;
  readonly linked: boolean;
  readonly onLeave: () => void;
  readonly service: Service;
}) => {
  const apple = useAppleLink();
  const notice = apple.message ? (
    <ProviderAlert
      failure={{ message: apple.message, retry: false }}
      onRetry={apple.connect}
      title={
        linked ? "Déconnexion impossible" : "Liaison Apple Music impossible"
      }
    />
  ) : null;
  if (linked) {
    return (
      <ReadyStep
        accountName={null}
        busy={apple.busy}
        continueLabel={continueLabel}
        notice={notice}
        onContinue={onLeave}
        onDisconnect={apple.disconnect}
        service={service}
      />
    );
  }
  return (
    <ConnectStep
      busy={apple.busy}
      notice={notice}
      onConnect={apple.connect}
      onSkip={onLeave}
      retry={apple.retry}
      service={service}
      verifying={false}
    />
  );
};

/**
 * The three-step provider wizard. The step is not stored: the URL says which
 * service is being linked, and `providers.status` says whether one is.
 */
export const ProviderOnboarding = () => {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const config = useQuery(orpc.config.get.queryOptions({ meta: INLINE_ERROR }));
  const status = useQuery(
    orpc.providers.status.queryOptions({ meta: INLINE_ERROR })
  );
  const requested = search.service ?? search.linked ?? search.linkError;
  const spotify = useSpotifyLink({
    active: requested === "spotify",
    callbackError: search.error,
    linked: status.data?.spotify.linked,
    linkRefused: search.linkError === "spotify",
    page: "/onboarding",
    redirect: search.redirect,
    returned: search.linked === "spotify",
    statusFetching: status.isFetching,
  });

  const { redirect } = search;
  const { reset: resetSpotify } = spotify;
  const leave = useCallback(() => {
    if (redirect) {
      navigate({ href: redirect });
      return;
    }
    navigate({ to: "/dashboard" });
  }, [navigate, redirect]);
  const choose = useCallback(
    (service: ServiceId) => {
      resetSpotify();
      navigate({ search: { redirect, service } });
    },
    [navigate, redirect, resetSpotify]
  );
  const goBack = useCallback(() => {
    resetSpotify();
    navigate({ search: { redirect } });
  }, [navigate, redirect, resetSpotify]);
  const { refetch: refetchConfig } = config;
  const { refetch: refetchStatus } = status;
  const reload = useCallback(() => {
    refetchConfig();
    refetchStatus();
  }, [refetchConfig, refetchStatus]);

  if (config.isError || status.isError) {
    return (
      <WizardCard>
        <LoadFailure
          onRetry={reload}
          retrying={config.isFetching || status.isFetching}
        />
      </WizardCard>
    );
  }
  if (!(config.isSuccess && status.isSuccess)) {
    return (
      <WizardCard>
        <StepSkeleton />
      </WizardCard>
    );
  }

  const enabled = SERVICES.filter(
    (service) => config.data.providers[service.id]
  );
  const linked = enabled.find((service) => status.data[service.id].linked);
  const current = enabled.find((service) => service.id === requested);
  const selected = linked ?? current;
  const continueLabel = redirect ? "Continuer" : "Ouvrir le tableau de bord";
  if (selected?.id === "apple") {
    return (
      <WizardCard>
        <OnboardingProgress
          onBack={linked ? undefined : goBack}
          step={linked ? 3 : 2}
        />
        <AppleStep
          continueLabel={continueLabel}
          linked={Boolean(linked)}
          onLeave={leave}
          service={selected}
        />
      </WizardCard>
    );
  }
  if (linked) {
    return (
      <WizardCard>
        <OnboardingProgress step={3} />
        <ReadyStep
          accountName={status.data[linked.id].displayName}
          continueLabel={continueLabel}
          onContinue={leave}
          service={linked}
        />
      </WizardCard>
    );
  }

  const notice = spotify.failure ? (
    <ProviderAlert
      failure={spotify.failure}
      onRetry={spotify.retryVerification}
    />
  ) : null;

  if (current) {
    return (
      <WizardCard>
        <OnboardingProgress onBack={goBack} step={2} />
        <ConnectStep
          busy={spotify.busy}
          notice={notice}
          onConnect={
            current.id === "youtube"
              ? pairingAction(redirect, leave)
              : spotify.connect
          }
          onSkip={leave}
          service={current}
          verifying={spotify.verifying}
        />
      </WizardCard>
    );
  }

  return (
    <WizardCard>
      <OnboardingProgress step={1} />
      {enabled.length > 0 ? (
        <ChooseStep
          notice={notice}
          onChoose={choose}
          onSkip={leave}
          services={enabled}
        />
      ) : (
        <NoServiceStep notice={notice} onSkip={leave} />
      )}
    </WizardCard>
  );
};
