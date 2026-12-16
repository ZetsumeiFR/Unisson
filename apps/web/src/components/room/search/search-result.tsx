import type { InferRouterOutputs } from "@orpc/server";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AppRouter } from "@unisson/api/routers/index";
import { CommandItem } from "@unisson/ui/components/command";
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleAlertIcon } from "lucide-react";
import { useCallback } from "react";

import { failureCause, hasCode } from "@/components/jams/request";
import { rereadQueue } from "@/components/room/queue/queue-data";
import { TrackArtwork } from "@/components/room/queue/track-artwork";
import { useViewerChecks, ViewerMoved } from "@/components/room/viewer-checks";
import { orpc } from "@/utils/orpc";

export type FoundTrack =
  InferRouterOutputs<AppRouter>["catalog"]["search"][number];

const addFailure = (error: unknown): string => {
  if (hasCode(error, "FORBIDDEN")) {
    return "Tu ne peux plus ajouter de morceau à ce jam.";
  }
  if (hasCode(error, "NOT_FOUND")) {
    return "Ce morceau n'est plus disponible.";
  }
  return failureCause(error, "L'ajout a échoué. Réessaie.");
};

export interface SearchResultProps {
  readonly jamId: string;
  /** Says what just happened to this track to someone who cannot see its row. */
  readonly onNotice: (message: string) => void;
  readonly track: FoundTrack;
}

/**
 * Each result owns its request, so several can be added in a row and each
 * shows its own outcome. The same track may be added more than once.
 *
 * On the highlighted row, muted and red text both fall under 4.5:1: the
 * second line takes the foreground colour there, as the kit's own shortcut
 * does, and a refusal keeps its red in the icon.
 */
export const SearchResult = ({ jamId, onNotice, track }: SearchResultProps) => {
  const queryClient = useQueryClient();
  const checks = useViewerChecks();
  const { error, isError, isPending, isSuccess, mutate } = useMutation(
    orpc.queue.add.mutationOptions({
      // A track is added only from the catalogue the member is still on.
      mutationFn: async (input) => {
        await checks.confirm();
        return checks.guard(orpc.queue.add.call(input));
      },
      onError: (failure) => {
        // The search starts over for a viewer who moved: nothing to report.
        if (failure instanceof ViewerMoved) {
          return;
        }
        onNotice(`« ${track.title} » : ${addFailure(failure)}`);
      },
      onSuccess: () => {
        onNotice(`« ${track.title} » ajouté à la file.`);
        rereadQueue(queryClient, jamId);
      },
    })
  );
  const isRefused = isError && !(error instanceof ViewerMoved);
  const handleSelect = useCallback(() => {
    if (isPending) {
      return;
    }
    mutate({ jamId, source: { id: track.id, provider: track.provider } });
  }, [isPending, jamId, mutate, track.id, track.provider]);

  return (
    <CommandItem
      data-checked={isSuccess}
      onSelect={handleSelect}
      value={track.id}
    >
      <TrackArtwork src={track.artworkUrl} />
      <div className="min-w-0 flex-1 wrap-anywhere">
        <p className="text-sm font-medium">{track.title}</p>
        {isRefused ? (
          <p className="text-destructive group-data-selected/command-item:text-foreground flex items-start gap-1 text-xs">
            <CircleAlertIcon
              aria-hidden="true"
              className="text-destructive mt-0.5 size-3 shrink-0"
            />
            <span className="min-w-0">{addFailure(error)}</span>
          </p>
        ) : (
          <p className="text-muted-foreground group-data-selected/command-item:text-foreground flex flex-wrap items-center gap-x-1.5 text-xs">
            <span className="min-w-0">{track.artist}</span>
            {track.album ? (
              <>
                <span
                  aria-hidden="true"
                  className="bg-muted-foreground/40 size-1 shrink-0 rounded-full"
                />
                <span className="min-w-0">{track.album}</span>
              </>
            ) : null}
          </p>
        )}
      </div>
      {isPending ? (
        <Spinner aria-hidden="true" className="absolute end-2" />
      ) : null}
    </CommandItem>
  );
};
