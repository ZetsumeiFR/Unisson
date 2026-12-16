import type { Member } from "@unisson/sync/protocol";
import {
  Avatar,
  AvatarBadge,
  AvatarFallback,
} from "@unisson/ui/components/avatar";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { CrownIcon } from "lucide-react";
import type { ReactNode } from "react";

import {
  ATTRIBUTION_SIZE,
  ProviderLogo,
} from "@/components/app-shell/provider-logo";
import { Badge } from "@/components/reui/badge";
import {
  Frame,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@/components/reui/frame";
import type { RoomView } from "@/sync/room-view";

import { OwnSync } from "./own-sync";
import { SYNC_STATES } from "./sync-status";

const SKELETON_ROWS = ["first", "second"] as const;
const ROWS = "flex flex-col gap-0.5";
const WORDS = /\s+/u;
const LEADING_MARKS = /^[^\p{L}\p{N}]+/u;

/**
 * The first letters of a member's first two names. The punctuation a word
 * opens with is no initial; a name made of nothing else keeps its first mark.
 */
const initialsOf = (name: string): string => {
  const letters = name
    .trim()
    .split(WORDS)
    .flatMap((word) => Array.from(word.replace(LEADING_MARKS, "")).slice(0, 1))
    .slice(0, 2);
  const initials =
    letters.length > 0 ? letters : Array.from(name.trim()).slice(0, 1);

  return initials.join("").toLocaleUpperCase("fr");
};

const ParticipantsSkeleton = () => (
  <div aria-busy="true" className={ROWS}>
    <p className="sr-only" role="status">
      Chargement des participants…
    </p>
    {SKELETON_ROWS.map((row) => (
      <FramePanel className="p-0!" key={row}>
        <div className="flex items-center gap-3 px-3 py-2.5">
          <Skeleton className="size-8 shrink-0 rounded-full" />
          <div className="flex flex-1 flex-col gap-1">
            <Skeleton className="h-5 w-28 max-w-full" />
            <Skeleton className="h-5 w-36 max-w-full" />
          </div>
          <Skeleton className="size-5 shrink-0" />
        </div>
      </FramePanel>
    ))}
  </div>
);

interface ParticipantProps {
  /** The member's own reason and actions, on their own row. */
  readonly children?: ReactNode;
  readonly isHost: boolean;
  readonly isSelf: boolean;
  readonly member: Member;
}

/**
 * One member: who they are, how well they keep in step, whether they have
 * the room open, and the service they listen through. A member with no
 * service follows the jam without hearing it, and has no sync to show.
 *
 * The member's own mark and the crown wrap as one word, so the crown is
 * never left alone on a line.
 */
const Participant = ({
  children,
  isHost,
  isSelf,
  member,
}: ParticipantProps) => {
  const sync = SYNC_STATES[member.sync];

  return (
    <li>
      <FramePanel className="p-0!">
        <div className="flex items-center gap-3 px-3 py-2.5">
          <Avatar>
            <AvatarFallback>{initialsOf(member.displayName)}</AvatarFallback>
            {member.online ? <AvatarBadge className="bg-success" /> : null}
          </Avatar>
          <div className="flex min-w-0 flex-1 flex-col gap-1 wrap-anywhere">
            <p className="text-sm font-medium">
              <span>{member.displayName}</span>{" "}
              {isSelf || isHost ? (
                <span className="inline-flex items-center gap-1.5 align-bottom whitespace-nowrap">
                  {isSelf ? (
                    <span className="text-muted-foreground font-normal">
                      (toi)
                    </span>
                  ) : null}
                  {isHost ? (
                    <>
                      <CrownIcon
                        aria-hidden="true"
                        className="size-3.5 shrink-0"
                      />
                      <span className="sr-only">Hôte</span>
                    </>
                  ) : null}
                </span>
              ) : null}
            </p>
            <p className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              {member.provider ? (
                <Badge variant={sync.variant}>{sync.label}</Badge>
              ) : (
                <Badge variant="outline">Spectateur</Badge>
              )}
              <span>{member.online ? "En ligne" : "Hors ligne"}</span>
            </p>
          </div>
          {member.provider ? (
            <ProviderLogo provider={member.provider} size={ATTRIBUTION_SIZE} />
          ) : null}
        </div>
        {children}
      </FramePanel>
    </li>
  );
};

export interface ParticipantsProps {
  readonly jamId: string;
  /** The member who is looking; unknown until the jam is read. */
  readonly selfId: string | undefined;
  /** What the jam's stream last said; unknown until its first snapshot. */
  readonly view: RoomView | undefined;
}

/**
 * Everyone in the jam, in joining order: the order the host role is handed
 * down in. Each member reads why their own sync is held up, and what to do
 * about it, on their own row.
 */
export const Participants = ({ jamId, selfId, view }: ParticipantsProps) => (
  <Frame className="min-w-0" spacing="sm">
    <FrameHeader>
      <FrameTitle>
        <h3>Participants</h3>
      </FrameTitle>
    </FrameHeader>
    {view ? (
      <ul className={ROWS}>
        {view.members.map((member) => (
          <Participant
            isHost={member.id === view.hostMemberId}
            isSelf={member.id === selfId}
            key={member.id}
            member={member}
          >
            {member.id === selfId ? (
              <OwnSync jamId={jamId} member={member} />
            ) : null}
          </Participant>
        ))}
      </ul>
    ) : (
      <ParticipantsSkeleton />
    )}
  </Frame>
);
