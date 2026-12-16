import type { ClockEstimate } from "@unisson/sync/clock";
import { Button } from "@unisson/ui/components/button";
import { HeadphonesIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Alert, AlertAction, AlertTitle } from "@/components/reui/alert";
import { authorizeMusicKit, prepareMusicKit } from "@/providers/apple/musickit";
import { followApple } from "@/sync/apple-follower";
import { localNow } from "@/sync/clock";
import type { JamSession } from "@/sync/jam-session";
import { client } from "@/utils/orpc";

interface Props {
  clock: ClockEstimate | undefined;
  jamId: string;
  memberId: string;
  playable: boolean;
  session: JamSession;
}

type Music = Awaited<ReturnType<typeof prepareMusicKit>>;

export const AppleListening = ({
  clock,
  jamId,
  memberId,
  playable,
  session,
}: Props) => {
  const [music, setMusic] = useState<Music>();
  const [state, setState] = useState<
    "gesture" | "starting" | "playing" | "failed"
  >("gesture");
  const [loop, setLoop] = useState<ReturnType<typeof followApple>>();

  useEffect(() => {
    const follower = followApple({
      jamId,
      memberId,
      now: localNow,
      onState: setState,
      report: (input) => client.jam.report(input),
      session,
    });
    setLoop(follower);
    return follower.stop;
  }, [jamId, memberId, session]);

  useEffect(() => {
    if (clock) {
      loop?.measure(clock);
    }
  }, [clock, loop]);

  useEffect(() => {
    prepareMusicKit().then(setMusic, () => setState("failed"));
  }, []);

  const start = () => {
    if (!music) {
      setState("gesture");
      prepareMusicKit().then(setMusic, () => setState("failed"));
      return;
    }
    loop?.start(() =>
      music.isAuthorized ? Promise.resolve(music) : authorizeMusicKit(music)
    );
  };

  if (!playable || state === "playing") {
    return null;
  }
  const failed = state === "failed";
  const waiting = state === "starting" || !(music || failed);
  return (
    <Alert role="status" variant={failed ? "warning" : "info"}>
      <HeadphonesIcon aria-hidden="true" />
      <AlertTitle className="line-clamp-none">
        {failed
          ? "Apple Music n’a pas pu démarrer. Réessaie."
          : "Écouter le jam avec Apple Music"}
      </AlertTitle>
      <AlertAction>
        <Button
          disabled={waiting || clock?.status !== "ready"}
          onClick={start}
          size="sm"
          type="button"
        >
          {failed && !music ? "Réessayer" : "Commencer l'écoute"}
        </Button>
      </AlertAction>
    </Alert>
  );
};
