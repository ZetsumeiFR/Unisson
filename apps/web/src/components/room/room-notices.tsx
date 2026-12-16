import { Button } from "@unisson/ui/components/button";
import { AppWindowIcon, RotateCwIcon, WifiOffIcon } from "lucide-react";

import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
} from "@/components/reui/alert";
import { entryArtist, entryTitle } from "@/components/room/queue/queue-data";
import { REVEAL } from "@/lib/reveal";
import type { RoomView } from "@/sync/room-view";

export interface StreamLostProps {
  /** Asks for the stream again now, instead of at the next automatic try. */
  readonly onRetry: () => void;
  /** Whether the room still shows what the stream said before it was lost. */
  readonly stale: boolean;
}

/**
 * The jam's stream is lost and is being asked for again. The queue, playback
 * and members all come from it: this one notice stands for the three, which
 * keep what they last showed and stop answering until the server is heard.
 */
export const StreamLost = ({ onRetry, stale }: StreamLostProps) => (
  <Alert className={REVEAL} role="status" variant="warning">
    <WifiOffIcon aria-hidden="true" />
    <AlertTitle className="line-clamp-none">
      {stale ? "Connexion au jam perdue" : "Connexion au jam impossible"}
    </AlertTitle>
    <AlertDescription className="text-foreground">
      <p className="text-pretty">
        {stale
          ? "Reconnexion en cours. Ce que tu vois a pu changer entre-temps."
          : "Nouvelle tentative en cours."}
      </p>
    </AlertDescription>
    <AlertAction className="min-w-0">
      <Button
        className="max-w-full"
        onClick={onRetry}
        size="xs"
        type="button"
        variant="outline"
      >
        <RotateCwIcon aria-hidden="true" data-icon="inline-start" />
        <span className="truncate">Réessayer</span>
      </Button>
    </AlertAction>
  </Alert>
);

export interface LeaseLostProps {
  /** Asks for a new stream, which takes the member's player back. */
  readonly onTakeOver: () => void;
}

/**
 * A later tab or device of the same member now holds their player. This one
 * keeps following the jam; the server refuses its transport commands until
 * it asks for the player back.
 */
export const LeaseLost = ({ onTakeOver }: LeaseLostProps) => (
  <Alert className={REVEAL} role="status" variant="info">
    <AppWindowIcon aria-hidden="true" />
    <AlertTitle className="line-clamp-none">
      Lecture pilotée ailleurs
    </AlertTitle>
    <AlertDescription className="text-foreground">
      <p className="text-pretty">
        Un autre onglet ou appareil pilote ton lecteur. Celui-ci suit le jam
        sans le contrôler.
      </p>
    </AlertDescription>
    <AlertAction className="min-w-0">
      <Button
        className="max-w-full"
        onClick={onTakeOver}
        size="xs"
        type="button"
      >
        <span className="truncate">Reprendre ici</span>
      </Button>
    </AlertAction>
  </Alert>
);

const announcement = (
  view: RoomView | undefined,
  listening: boolean
): string => {
  const current =
    view && view.playback.status !== "idle" ? view.queue.current : null;
  if (!current) {
    return "";
  }
  const track = `${entryTitle(current)}, ${entryArtist(current)}`;

  return current.match.unavailable && listening
    ? `En cours : ${track}. Indisponible sur ton provider.`
    : `En cours : ${track}.`;
};

export interface TrackAnnouncerProps {
  /** Whether the member listens through a service. */
  readonly listening: boolean;
  readonly view: RoomView | undefined;
}

/**
 * Says the track the jam moves to, for someone who does not see it change.
 * It names the track only: a pause or a seek leaves it silent.
 */
export const TrackAnnouncer = ({ listening, view }: TrackAnnouncerProps) => (
  <p aria-atomic="true" aria-live="polite" className="sr-only">
    {announcement(view, listening)}
  </p>
);
