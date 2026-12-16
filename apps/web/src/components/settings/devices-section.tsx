import type { InferRouterOutputs } from "@orpc/server";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { AppRouter } from "@unisson/api/routers/index";
import { Button } from "@unisson/ui/components/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@unisson/ui/components/item";
import { Separator } from "@unisson/ui/components/separator";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { LaptopIcon, Link2Icon } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

import { ListEmpty } from "@/components/jams/list-empty";
import { LoadFailure } from "@/components/jams/load-failure";
import { failureCause, hasCode, INLINE_ERROR } from "@/components/jams/request";
import { Frame, FramePanel } from "@/components/reui/frame";
import { IconTile } from "@/components/reui/icon-tile";
import type { RingsLinkedIconHandle } from "@/reui/icons/animated/outline/rings-linked";
import { RingsLinkedIcon } from "@/reui/icons/animated/outline/rings-linked";
import { orpc } from "@/utils/orpc";

import { ConfirmDialog } from "./confirm-dialog";
import { SettingsSection } from "./settings-section";

type Device = InferRouterOutputs<AppRouter>["devices"]["list"][number];

const LAST_ACTIVE = new Intl.DateTimeFormat("fr-FR", {
  dateStyle: "medium",
  timeStyle: "short",
});

const SKELETON_ROWS = ["first", "second"] as const;

const DevicesSkeleton = () => (
  <div aria-busy="true" className="flex flex-col">
    <p className="sr-only" role="status">
      Chargement de tes appareils…
    </p>
    {SKELETON_ROWS.map((row) => (
      <div className="flex items-center gap-2.5 py-2.5" key={row}>
        <Skeleton className="size-8 shrink-0" />
        <div className="flex flex-1 flex-col gap-2">
          <Skeleton className="h-4 w-32 max-w-full" />
          <Skeleton className="h-3 w-48 max-w-full" />
        </div>
        <Skeleton className="h-7 w-20" />
      </div>
    ))}
  </div>
);

interface DeviceListProps {
  readonly devices: readonly Device[];
  readonly onRevoke: (device: Device, opener: HTMLElement) => void;
}

const DeviceList = ({ devices, onRevoke }: DeviceListProps) => (
  <ul className="flex flex-col">
    {devices.map((device, index) => {
      const handleClick = (event: MouseEvent<HTMLButtonElement>) =>
        onRevoke(device, event.currentTarget);

      return (
        <li key={device.sessionId}>
          {index > 0 ? <Separator /> : null}
          <Item className="px-0" size="sm">
            <ItemMedia variant="icon">
              <IconTile aria-hidden="true" size="sm" variant="elevated">
                <LaptopIcon />
              </IconTile>
            </ItemMedia>
            <ItemContent className="min-w-0">
              <ItemTitle className="line-clamp-none max-w-full">
                {device.name}
              </ItemTitle>
              <ItemDescription>
                Dernière activité :{" "}
                <time dateTime={device.lastActiveAt.toISOString()}>
                  {LAST_ACTIVE.format(device.lastActiveAt)}
                </time>
              </ItemDescription>
            </ItemContent>
            <ItemActions className="self-center">
              <Button
                aria-label={`Révoquer « ${device.name} »`}
                onClick={handleClick}
                size="sm"
                type="button"
                variant="outline"
              >
                Révoquer
              </Button>
            </ItemActions>
          </Item>
        </li>
      );
    })}
  </ul>
);

export const DevicesSection = () => {
  const queryClient = useQueryClient();
  const devices = useQuery(
    orpc.devices.list.queryOptions({ meta: INLINE_ERROR })
  );
  const { refetch } = devices;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);

  const titleRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const iconRef = useRef<RingsLinkedIconHandle | null>(null);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);
  // The device the confirmation is about stays known while it closes.
  const [target, setTarget] = useState<Device | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isRevoked, setIsRevoked] = useState(false);

  const revoke = useMutation({
    mutationFn: async (sessionId: string) => {
      try {
        await orpc.devices.revoke.call({ sessionId });
      } catch (error) {
        // Revoked from elsewhere meanwhile: the list was out of date, and the
        // device is gone as asked.
        if (!hasCode(error, "NOT_FOUND")) {
          throw error;
        }
      }
    },
    onSuccess: async () => {
      // Revoking the last agent also unlinks YouTube Music, and the services
      // are not on screen to refetch on their own.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.devices.list.key() }),
        queryClient.invalidateQueries({
          queryKey: orpc.providers.status.key(),
          refetchType: "all",
        }),
      ]);
      setIsRevoked(true);
      setIsConfirming(false);
      toast.success("Appareil révoqué");
    },
  });
  const { mutate, reset } = revoke;
  const handleAsk = useCallback(
    (device: Device, opener: HTMLElement) => {
      openerRef.current = opener;
      reset();
      setIsRevoked(false);
      setTarget(device);
      setIsConfirming(true);
    },
    [reset]
  );
  const handleDismiss = useCallback(() => setIsConfirming(false), []);
  const handleConfirm = useCallback(() => {
    if (target) {
      mutate(target.sessionId);
    }
  }, [mutate, target]);

  let body: ReactNode;
  if (devices.isError) {
    body = (
      <LoadFailure onRetry={handleRetry} retrying={devices.isFetching}>
        Tes appareils n'ont pas pu être chargés.
      </LoadFailure>
    );
  } else if (!devices.isSuccess) {
    body = <DevicesSkeleton />;
  } else if (devices.data.length === 0) {
    body = (
      <ListEmpty
        action={
          <Button
            className="max-w-full"
            nativeButton={false}
            render={<Link to="/appairage" />}
          >
            <Link2Icon aria-hidden="true" data-icon="inline-start" />
            <span className="truncate">Appairer un appareil</span>
          </Button>
        }
        icon={LaptopIcon}
        title="Aucun appareil appairé"
      >
        Appaire l'agent Unisson Bridge de ton PC pour écouter avec YouTube
        Music.
      </ListEmpty>
    );
  } else {
    body = <DeviceList devices={devices.data} onRevoke={handleAsk} />;
  }

  return (
    <SettingsSection
      action={
        <Button
          className="max-w-full"
          nativeButton={false}
          onFocus={startIcon}
          onMouseEnter={startIcon}
          render={<Link to="/appairage" />}
          size="sm"
        >
          <RingsLinkedIcon
            aria-hidden="true"
            data-icon="inline-start"
            ref={iconRef}
          />
          <span className="truncate">Appairer un appareil</span>
        </Button>
      }
      description="Les PC où l'agent Unisson Bridge pilote YouTube Music."
      title="Appareils"
      titleRef={titleRef}
    >
      <Frame spacing="default">
        <FramePanel>{body}</FramePanel>
      </Frame>
      <ConfirmDialog
        confirmLabel="Révoquer"
        failure={
          revoke.isError
            ? failureCause(
                revoke.error,
                "L'appareil n'a pas pu être révoqué. Réessaie."
              )
            : null
        }
        finalFocus={isRevoked ? titleRef : openerRef}
        onConfirm={handleConfirm}
        onDismiss={handleDismiss}
        open={isConfirming}
        pending={revoke.isPending}
        title="Révoquer cet appareil ?"
      >
        « {target?.name} » sera déconnecté de ton compte et sa lecture
        s'arrêtera. Tu pourras l'appairer à nouveau.
      </ConfirmDialog>
    </SettingsSection>
  );
};
