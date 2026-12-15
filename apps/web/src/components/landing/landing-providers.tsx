import { useQuery } from "@tanstack/react-query";
import { Button } from "@unisson/ui/components/button";
import { Card, CardHeader } from "@unisson/ui/components/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemTitle,
} from "@unisson/ui/components/item";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { cn } from "@unisson/ui/lib/utils";
import { RotateCwIcon } from "lucide-react";
import { useCallback } from "react";
import type { ProviderId } from "@/components/app-shell/provider-logo";
import { ProviderLogo } from "@/components/app-shell/provider-logo";
import { INLINE_ERROR } from "@/components/jams/request";
import { orpc } from "@/utils/orpc";

import { LandingSection } from "./landing-section";

type ProviderKey = "spotify" | "apple" | "youtube";

interface ProviderEntry {
  readonly description: string;
  readonly key: ProviderKey;
  readonly logo: ProviderId;
  readonly name: string;
}

const PROVIDERS: readonly ProviderEntry[] = [
  {
    key: "spotify",
    logo: "spotify",
    name: "Spotify",
    description:
      "Spotify Premium requis. Unisson pilote l'app Spotify ouverte sur l'un de tes appareils.",
  },
  {
    key: "apple",
    logo: "apple_music",
    name: "Apple Music",
    description:
      "Abonnement Apple Music requis. La lecture se fait dans ton navigateur.",
  },
  {
    key: "youtube",
    logo: "youtube_music",
    name: "YouTube Music",
    description:
      "YouTube Music Premium requis. La lecture passe par l'app YTMDesktop et l'agent Unisson pour Windows.",
  },
];

const SKELETON_ROWS = ["first", "second", "third"] as const;

const GRID_COLUMNS: Record<number, string> = {
  1: "",
  2: "@2xl:grid-cols-2",
  3: "@4xl:grid-cols-3",
};

const GRID_CLASS = "bg-border border-border grid grid-cols-1 gap-px border-t";
const CELL_CLASS = "bg-card min-w-0 p-3";

const ProvidersLoading = () => (
  <ul aria-busy="true" className={cn(GRID_CLASS, GRID_COLUMNS[3])}>
    <li className="sr-only">Chargement des services</li>
    {SKELETON_ROWS.map((row) => (
      <li aria-hidden="true" className={CELL_CLASS} key={row}>
        <Item className="border-0">
          <Skeleton className="size-10 shrink-0 self-start" />
          <ItemContent className="gap-2">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </ItemContent>
        </Item>
      </li>
    ))}
  </ul>
);

interface ProvidersMessageProps {
  readonly description: string;
  readonly onRetry: () => void;
  readonly retryLabel: string;
  readonly title: string;
}

const ProvidersMessage = ({
  description,
  onRetry,
  retryLabel,
  title,
}: ProvidersMessageProps) => (
  <div className="border-border border-t" role="status">
    <Empty>
      <EmptyHeader>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button onClick={onRetry} type="button" variant="outline">
          <RotateCwIcon aria-hidden="true" data-icon="inline-start" />
          {retryLabel}
        </Button>
      </EmptyContent>
    </Empty>
  </div>
);

interface ProvidersListProps {
  readonly providers: readonly ProviderEntry[];
}

const ProvidersList = ({ providers }: ProvidersListProps) => (
  <ul
    className={cn(
      GRID_CLASS,
      GRID_COLUMNS[providers.length] ?? GRID_COLUMNS[3]
    )}
  >
    {providers.map((provider) => (
      <li className={CELL_CLASS} key={provider.key}>
        <Item className="border-0">
          {/* Spotify only allows its icon on a black or white field, so every
              mark sits on the same white tile in both themes. */}
          <span className="ring-foreground/10 flex size-10 shrink-0 items-center justify-center self-start bg-white ring-1">
            <ProviderLogo provider={provider.logo} size={24} />
          </span>
          <ItemContent className="gap-px">
            <ItemTitle className="line-clamp-none text-sm leading-5">
              {provider.name}
            </ItemTitle>
            <ItemDescription className="line-clamp-none text-sm leading-5 text-pretty">
              {provider.description}
            </ItemDescription>
          </ItemContent>
        </Item>
      </li>
    ))}
  </ul>
);

export const LandingProviders = () => {
  const { data, isError, refetch } = useQuery(
    orpc.config.get.queryOptions({ meta: INLINE_ERROR })
  );
  const handleRetry = useCallback(async () => {
    await refetch();
  }, [refetch]);

  const renderBody = () => {
    if (isError) {
      return (
        <ProvidersMessage
          description="La liste des services n'a pas pu être chargée."
          onRetry={handleRetry}
          retryLabel="Réessayer"
          title="Services indisponibles"
        />
      );
    }
    if (!data) {
      return <ProvidersLoading />;
    }
    const enabled = PROVIDERS.filter(
      (provider) => data.providers[provider.key]
    );
    if (enabled.length === 0) {
      return (
        <ProvidersMessage
          description="Cette instance d'Unisson n'a activé aucun service de musique pour le moment."
          onRetry={handleRetry}
          retryLabel="Actualiser"
          title="Aucun service activé"
        />
      );
    }
    return <ProvidersList providers={enabled} />;
  };

  return (
    <LandingSection id="services" labelledBy="providers-title">
      <Card className="[--card-spacing:--spacing(6)] gap-0 pb-0">
        <CardHeader className="gap-2 pb-(--card-spacing)">
          <h2
            className="text-2xl font-semibold tracking-tight sm:text-3xl"
            id="providers-title"
          >
            Services pris en charge
          </h2>
          <p className="text-muted-foreground max-w-[40rem] text-base">
            Chaque participant choisit le sien, avec son propre abonnement.
          </p>
        </CardHeader>
        {renderBody()}
      </Card>
    </LandingSection>
  );
};
