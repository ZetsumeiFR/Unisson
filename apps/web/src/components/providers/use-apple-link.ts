import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

import {
  AppleLinkError,
  authorizeMusicKit,
  prepareMusicKit,
} from "@/providers/apple/musickit";
import { client, orpc } from "@/utils/orpc";

type Music = Awaited<ReturnType<typeof prepareMusicKit>>;

export const useAppleLink = () => {
  const queryClient = useQueryClient();
  const [music, setMusic] = useState<Music>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    prepareMusicKit().then(setMusic, () => setFailed(true));
  }, []);

  const action = useMutation({
    mutationFn: async (unlink: boolean) => {
      if (!music) {
        setMusic(await prepareMusicKit());
        setFailed(false);
        return;
      }
      if (unlink) {
        await music.unauthorize();
        await client.providers.unlink({ provider: "apple_music" });
        return;
      }
      const instance = await authorizeMusicKit(music);
      await client.providers.apple.markLinked({
        storefront: instance.storefrontId.toLowerCase(),
      });
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: orpc.providers.status.key() }),
  });

  let message: string | undefined;
  if (failed || action.isError) {
    message =
      action.error instanceof AppleLinkError
        ? action.error.message
        : "Apple Music est indisponible. Réessaie.";
  }
  return {
    busy: action.isPending || !(music || failed),
    connect: () => action.mutate(false),
    disconnect: () => action.mutate(true),
    message,
    /** Forgets the last request's failure, before the same thing is asked again. */
    reset: action.reset,
    retry: failed,
  };
};
