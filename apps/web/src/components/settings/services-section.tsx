import { useQuery } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Spinner } from "@unisson/ui/components/spinner";
import { Music2Icon, RotateCwIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { ListEmpty } from "@/components/jams/list-empty";
import { LoadFailure } from "@/components/jams/load-failure";
import { INLINE_ERROR } from "@/components/jams/request";
import type { Service } from "@/components/providers/services";
import { SERVICES } from "@/components/providers/services";
import { Frame, FrameFooter, FramePanel } from "@/components/reui/frame";
import { orpc } from "@/utils/orpc";

import type { Links } from "./service-links";
import { AppleCard, SpotifyCard, YoutubeCard } from "./service-links";
import { SettingsSection } from "./settings-section";

/** As many columns as the section has room for, beside the rail or under it. */
const GRID = "grid grid-cols-1 gap-5 @xl:grid-cols-2 @3xl:grid-cols-3";

const ServicesSkeleton = () => (
  <div aria-busy="true" className={GRID}>
    <p className="sr-only" role="status">
      Chargement de tes services…
    </p>
    {SERVICES.map((service) => (
      <Frame key={service.id} spacing="default">
        <FramePanel className="flex flex-col gap-4">
          <div className="flex items-start justify-between gap-4">
            <Skeleton className="size-10" />
            <Skeleton className="h-5 w-14" />
          </div>
          <div className="flex flex-col gap-2">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-40 max-w-full" />
          </div>
        </FramePanel>
        <FrameFooter>
          <Skeleton className="h-7 w-28" />
        </FrameFooter>
      </Frame>
    ))}
  </div>
);

interface ServiceEntryProps {
  readonly links: Links;
  readonly service: Service;
  readonly statusFetching: boolean;
}

const ServiceEntry = ({
  links,
  service,
  statusFetching,
}: ServiceEntryProps) => {
  switch (service.id) {
    case "spotify":
      return (
        <SpotifyCard
          link={links.spotify}
          service={service}
          statusFetching={statusFetching}
        />
      );
    case "apple":
      return <AppleCard link={links.apple} service={service} />;
    case "youtube":
      return <YoutubeCard link={links.youtube} service={service} />;
    default:
      return service satisfies never;
  }
};

export const ServicesSection = () => {
  const status = useQuery(
    orpc.providers.status.queryOptions({ meta: INLINE_ERROR })
  );
  const { refetch } = status;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);

  let body: ReactNode;
  if (status.isError) {
    body = (
      <Frame spacing="default">
        <FramePanel>
          <LoadFailure onRetry={handleRetry} retrying={status.isFetching}>
            Tes services n'ont pas pu être chargés.
          </LoadFailure>
        </FramePanel>
      </Frame>
    );
  } else if (status.isSuccess) {
    const enabled = SERVICES.filter(
      (service) => status.data[service.id].enabled
    );
    body =
      enabled.length > 0 ? (
        <div className={GRID}>
          {enabled.map((service) => (
            <ServiceEntry
              key={service.id}
              links={status.data}
              service={service}
              statusFetching={status.isFetching}
            />
          ))}
        </div>
      ) : (
        <Frame spacing="default">
          <FramePanel>
            <ListEmpty
              action={
                <Button
                  className="max-w-full"
                  disabled={status.isFetching}
                  onClick={handleRetry}
                  type="button"
                  variant="outline"
                >
                  {status.isFetching ? (
                    <Spinner aria-hidden="true" data-icon="inline-start" />
                  ) : (
                    <RotateCwIcon aria-hidden="true" data-icon="inline-start" />
                  )}
                  <span className="truncate">Actualiser</span>
                </Button>
              }
              icon={Music2Icon}
              title="Aucun service activé"
            >
              Cette instance d'Unisson n'a activé aucun service de musique pour
              le moment.
            </ListEmpty>
          </FramePanel>
        </Frame>
      );
  } else {
    body = <ServicesSkeleton />;
  }

  return (
    <SettingsSection
      description="Le service sur lequel Unisson lance ta lecture."
      title="Services"
    >
      <div className="@container">{body}</div>
    </SettingsSection>
  );
};
