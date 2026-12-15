import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import { Card, CardFooter, CardHeader } from "@unisson/ui/components/card";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import { Skeleton } from "@unisson/ui/components/skeleton";

import { LoadFailure } from "@/components/providers/onboarding-states";
import { AppleMusicCard } from "@/components/settings/apple-music-card";
import { orpc } from "@/utils/orpc";

const Services = () => {
  const status = useQuery(
    orpc.providers.status.queryOptions({ meta: { inlineError: true } })
  );
  if (status.isError) {
    const retry = () => status.refetch();
    return (
      <Card>
        <LoadFailure onRetry={retry} retrying={status.isFetching} />
      </Card>
    );
  }
  if (!status.isSuccess) {
    return (
      <Card aria-busy="true">
        <CardHeader>
          <span className="sr-only" role="status">
            Chargement de tes services…
          </span>
          <Skeleton className="h-6 w-36" />
          <Skeleton className="h-5 w-48" />
        </CardHeader>
        <CardFooter className="justify-end">
          <Skeleton className="h-7 w-36" />
        </CardFooter>
      </Card>
    );
  }
  const { apple } = status.data;
  if (!apple.enabled) {
    return (
      <Empty className="border">
        <EmptyHeader>
          <EmptyTitle>Aucun service à gérer ici</EmptyTitle>
          <EmptyDescription>
            Consulte la configuration pour voir les services disponibles.
          </EmptyDescription>
        </EmptyHeader>
        <Button
          nativeButton={false}
          render={<Link to="/onboarding" />}
          size="sm"
          variant="outline"
        >
          Voir la configuration
        </Button>
      </Empty>
    );
  }
  return <AppleMusicCard linked={apple.linked} storefront={apple.storefront} />;
};

const Settings = () => (
  <section
    aria-labelledby="services-title"
    className="flex w-full max-w-xl flex-col gap-4"
  >
    <h2 className="text-lg font-semibold tracking-tight" id="services-title">
      Services
    </h2>
    <Services />
  </section>
);

export const Route = createFileRoute("/_auth/reglages")({
  component: Settings,
});
