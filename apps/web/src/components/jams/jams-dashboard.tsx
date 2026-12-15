import { Button } from "@unisson/ui/components/button";
import { useCallback, useRef, useState } from "react";

import { Frame, FramePanel } from "@/components/reui/frame";
import type { PlusOutlineIconHandle } from "@/reui/icons/animated/outline/plus-outline";
import { PlusOutlineIcon } from "@/reui/icons/animated/outline/plus-outline";

import { CreateJamDialog } from "./create-jam-dialog";
import { JamList } from "./jam-list";

/** The dashboard: the user's jams, and the way to start one. */
export const JamsDashboard = () => {
  const [isCreating, setIsCreating] = useState(false);
  const openCreate = useCallback(() => setIsCreating(true), []);
  const createRef = useRef<HTMLButtonElement>(null);
  // The page's single Motion Icon sits on its primary action.
  const iconRef = useRef<PlusOutlineIconHandle | null>(null);
  const startIcon = useCallback(() => {
    iconRef.current?.startAnimation();
  }, []);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 wrap-anywhere">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 className="text-xl leading-7 font-semibold tracking-tight">
            Mes jams
          </h2>
          <p className="text-muted-foreground text-sm text-pretty">
            Ceux que tu animes et ceux que tu as rejoints.
          </p>
        </div>
        <Button
          className="max-w-full"
          onClick={openCreate}
          onFocus={startIcon}
          onMouseEnter={startIcon}
          ref={createRef}
          size="sm"
          type="button"
        >
          <PlusOutlineIcon
            aria-hidden="true"
            data-icon="inline-start"
            ref={iconRef}
          />
          <span className="truncate">Créer un jam</span>
        </Button>
      </header>
      <Frame spacing="default">
        <FramePanel>
          <JamList onCreate={openCreate} />
        </FramePanel>
      </Frame>
      <CreateJamDialog
        onOpenChange={setIsCreating}
        open={isCreating}
        returnFocusRef={createRef}
      />
    </div>
  );
};
