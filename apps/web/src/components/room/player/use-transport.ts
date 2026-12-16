import { useMutation } from "@tanstack/react-query";
import type { PlaybackState } from "@unisson/sync/playback";
import type { TransportCommand } from "@unisson/sync/protocol";
import { useCallback } from "react";
import { toast } from "sonner";

import { failureCause, hasCode } from "@/components/jams/request";
import type { Asking } from "@/sync/jam-session";
import { orpc } from "@/utils/orpc";

/** The playback a command was decided on: the server refuses it for any other. */
export type Expect = TransportCommand["expect"];

export const expectOf = ({
  currentItemId,
  playbackRev,
}: PlaybackState): Expect => ({ currentItemId, playbackRev });

const commandFailure = (error: unknown): string => {
  // The host role went to another member, or the member's player to another
  // of their tabs or devices: the room says which as the stream tells it.
  if (hasCode(error, "FORBIDDEN")) {
    return "Tu ne contrôles plus la lecture d'ici.";
  }
  if (hasCode(error, "CONFLICT")) {
    return "La lecture a changé entre-temps. Réessaie.";
  }
  if (hasCode(error, "EMPTY")) {
    return "La file est vide : ajoute un morceau.";
  }
  if (hasCode(error, "INVALID_STATE")) {
    return "Rien n'est en cours de lecture.";
  }
  return failureCause(error, "La commande n'a pas abouti. Réessaie.");
};

/**
 * For a command refused to a room that is no longer shown: the jam's stream
 * has spoken since the command left, and says who controls playback now.
 */
const OUTDATED = "Le jam a changé avant que ta commande n'arrive.";

export interface TransportParams {
  /**
   * Notes what the room shows as a command leaves. What it returns is for the
   * server refusing that command to this member, and says whether the room
   * still showed the same. It must not ask for another stream.
   */
  readonly asking: Asking;
  readonly jamId: string;
  /** Names the stream the command is sent beside. */
  readonly leaseId: string | undefined;
  readonly playback: PlaybackState;
}

/**
 * The host's commands on the jam's playback. Each quotes the playback it was
 * decided on, and carries its own id so that sending it twice plays it once.
 * What it changed comes back through the jam's stream, like everyone's.
 */
export const useTransport = ({
  asking,
  jamId,
  leaseId,
  playback,
}: TransportParams) => {
  const { isPending, mutate } = useMutation(
    orpc.jam.command.mutationOptions({
      onError: (error, _command, sent) => {
        const isOutdated =
          hasCode(error, "FORBIDDEN") && sent?.refused() === false;
        toast.error("Lecture inchangée", {
          description: isOutdated ? OUTDATED : commandFailure(error),
        });
      },
      onMutate: () => ({ refused: asking() }),
    })
  );

  const act = useCallback(
    (op: "play" | "pause" | "next") => {
      // A command already on its way answers first: no second one beside it.
      if (isPending) {
        return;
      }
      mutate({
        commandId: crypto.randomUUID(),
        expect: expectOf(playback),
        jamId,
        leaseId,
        op,
      });
    },
    [isPending, jamId, leaseId, mutate, playback]
  );
  const seek = useCallback(
    (positionMs: number, expect: Expect, onFailure: () => void) => {
      mutate(
        {
          commandId: crypto.randomUUID(),
          expect,
          jamId,
          leaseId,
          op: "seek",
          positionMs,
        },
        { onError: onFailure }
      );
    },
    [jamId, leaseId, mutate]
  );

  return { act, seek };
};
