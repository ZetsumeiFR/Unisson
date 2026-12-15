import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { Card } from "@unisson/ui/components/card";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { orpc } from "@/utils/orpc";

import { OnboardingProgress } from "./onboarding-progress";
import {
  LoadFailure,
  NoServiceStep,
  ProviderAlert,
  StepSkeleton,
} from "./onboarding-states";
import { ChooseStep, ConnectStep, ReadyStep } from "./onboarding-steps";
import type { ServiceId } from "./services";
import { SERVICES } from "./services";
import { useSpotifyLink } from "./use-spotify-link";

const route = getRouteApi("/_auth/onboarding");

/** Both reads show their own error with a retry, so they skip the global toast. */
const INLINE_ERROR = { inlineError: true } as const;

const WizardCard = ({ children }: { readonly children: ReactNode }) => (
  <Card className="mx-auto w-full max-w-lg wrap-anywhere">{children}</Card>
);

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
  const spotify = useSpotifyLink({
    callbackError: search.error,
    linked: status.data?.spotify.linked,
    linkRefused: search.linkError === "spotify",
    redirect: search.redirect,
    returned: search.linked === "spotify",
    statusFetching: status.isFetching,
  });

  const { redirect } = search;
  const leave = useCallback(() => {
    if (redirect) {
      navigate({ href: redirect });
      return;
    }
    navigate({ to: "/dashboard" });
  }, [navigate, redirect]);
  const choose = useCallback(
    (service: ServiceId) => {
      navigate({ search: { redirect, service } });
    },
    [navigate, redirect]
  );
  const goBack = useCallback(() => {
    navigate({ search: { redirect } });
  }, [navigate, redirect]);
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
  // Until both reads have answered, nothing is known: not the services, not
  // whether one is already linked.
  if (!(config.isSuccess && status.isSuccess)) {
    return (
      <WizardCard>
        <StepSkeleton />
      </WizardCard>
    );
  }

  const linked = SERVICES.find((service) => status.data[service.id].linked);
  if (linked) {
    return (
      <WizardCard>
        <OnboardingProgress step={3} />
        <ReadyStep
          accountName={status.data[linked.id].displayName}
          continueLabel={redirect ? "Continuer" : "Ouvrir le tableau de bord"}
          onContinue={leave}
          service={linked}
        />
      </WizardCard>
    );
  }

  const enabled = SERVICES.filter(
    (service) => config.data.providers[service.id]
  );
  const requested = search.service ?? search.linked ?? search.linkError;
  const current = enabled.find((service) => service.id === requested);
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
          onConnect={current.id === "spotify" ? spotify.connect : undefined}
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
