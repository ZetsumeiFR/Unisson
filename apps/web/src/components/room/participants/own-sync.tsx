import { useMutation } from "@tanstack/react-query";
import type { Member } from "@unisson/sync/protocol";
import { Button } from "@unisson/ui/components/button";
import { Separator } from "@unisson/ui/components/separator";
import { Spinner } from "@unisson/ui/components/spinner";
import { cn } from "@unisson/ui/lib/utils";
import { RadioIcon, RotateCwIcon } from "lucide-react";
import { useCallback } from "react";

import { failureCause } from "@/components/jams/request";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

import { SYNC_REASONS } from "./sync-status";

/** What the member can do about their own sync, and what it asks of the server. */
const ACTIONS = {
  diverged: { hint: null, icon: RadioIcon, label: "Rejoindre la lecture" },
  needsDevice: {
    hint: "Ouvre Spotify sur un appareil puis réessaie.",
    icon: RotateCwIcon,
    label: "Réessayer",
  },
} as const;

const actionOf = (sync: Member["sync"]) =>
  sync === "diverged" || sync === "needsDevice" ? ACTIONS[sync] : null;

export interface OwnSyncProps {
  readonly jamId: string;
  readonly member: Member;
}

/**
 * Beside the member's own state: why the server cannot keep them in step,
 * when it gave a reason, and the one thing they can do about it. Coming back
 * to the jam's track after leaving it for another, or having the server look
 * again for a device to play on, are the same request.
 */
export const OwnSync = ({ jamId, member }: OwnSyncProps) => {
  const { isError, isPending, error, mutate } = useMutation(
    orpc.jam.rejoin.mutationOptions()
  );
  const handleAct = useCallback(() => {
    mutate({ jamId });
  }, [jamId, mutate]);
  const reason = member.syncReason ? SYNC_REASONS[member.syncReason] : null;
  const action = actionOf(member.sync);

  if (!(reason || action)) {
    return null;
  }
  const Icon = action?.icon;

  return (
    <>
      <Separator />
      <div className="flex flex-col items-start gap-2 px-3 py-2.5 text-xs text-pretty">
        {reason ? <p>{reason}</p> : null}
        {action?.hint ? <p>{action.hint}</p> : null}
        {action && Icon ? (
          <Button
            className="max-w-full"
            disabled={isPending}
            onClick={handleAct}
            size="xs"
            type="button"
            variant="outline"
          >
            {isPending ? (
              <Spinner
                aria-hidden="true"
                className="size-3"
                data-icon="inline-start"
              />
            ) : (
              <Icon aria-hidden="true" data-icon="inline-start" />
            )}
            <span className="truncate">{action.label}</span>
          </Button>
        ) : null}
        {isError ? (
          <p className={cn("text-destructive", REVEAL)} role="alert">
            {failureCause(error, "La demande n'a pas abouti. Réessaie.")}
          </p>
        ) : null}
      </div>
    </>
  );
};
