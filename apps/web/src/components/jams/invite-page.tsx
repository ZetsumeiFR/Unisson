import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
} from "@unisson/ui/components/card";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Link2OffIcon, UsersIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { orpc } from "@/utils/orpc";

import { participants } from "./format";
import { JoinActions } from "./invite-actions";
import { LoadFailure } from "./load-failure";
import { hasCode, INLINE_ERROR, retryUnlessRefused } from "./request";

/** One card, centered under the public header, whatever the invitation's state. */
const InviteCard = ({ children }: { readonly children: ReactNode }) => (
  <main className="flex items-center justify-center p-4 py-10 md:p-6">
    <Card className="w-full max-w-md wrap-anywhere">{children}</Card>
  </main>
);

/** The card while `jam.previewInvite` has not answered, in the card's own layout. */
const InviteSkeleton = () => (
  <>
    <CardHeader aria-busy="true" className="gap-2">
      <p className="sr-only" role="status">
        Chargement de l'invitation…
      </p>
      <Skeleton className="h-7 w-48 max-w-full" />
      <Skeleton className="h-5 w-64 max-w-full" />
      <Skeleton className="h-4 w-28" />
    </CardHeader>
    <CardFooter className="flex-col gap-2">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
    </CardFooter>
  </>
);

/** No retry here: the same code will be refused again. */
const InviteInvalid = () => (
  <CardContent>
    <Empty className="p-2 md:p-6">
      <EmptyHeader>
        <EmptyMedia>
          <Link2OffIcon
            aria-hidden="true"
            className="text-muted-foreground size-6"
          />
        </EmptyMedia>
        <EmptyTitle className="text-xl leading-7 font-semibold">
          <h1>Ce lien d'invitation n'est plus valide</h1>
        </EmptyTitle>
        <EmptyDescription>
          Le jam est terminé, ou son hôte a régénéré le lien. Demande-lui le
          lien à jour.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          className="max-w-full"
          nativeButton={false}
          render={<Link to="/" />}
        >
          <span className="truncate">Retour à l'accueil</span>
        </Button>
      </EmptyContent>
    </Empty>
  </CardContent>
);

interface InviteHeadingProps {
  /** Null once the host has left a jam nobody took over. */
  readonly hostFirstName: string | null;
  readonly memberCount: number;
  readonly name: string;
}

const InviteHeading = ({
  hostFirstName,
  memberCount,
  name,
}: InviteHeadingProps) => (
  <CardHeader className="gap-2">
    <h1 className="text-foreground text-xl leading-7 font-semibold tracking-tight text-balance">
      {name}
    </h1>
    <p className="text-muted-foreground text-sm leading-5 text-pretty">
      {hostFirstName
        ? `${hostFirstName} t'invite à rejoindre ce jam.`
        : "On t'invite à rejoindre ce jam."}
    </p>
    <p className="text-muted-foreground flex items-center gap-2 text-xs tabular-nums">
      <UsersIcon aria-hidden="true" className="size-4" />
      {participants(memberCount)}
    </p>
  </CardHeader>
);

export interface InvitePageProps {
  /** The invitation code from the link, in upper case. */
  readonly code: string;
}

/**
 * Where an invitation link lands: which jam it is and who invites, then the
 * way in for this visitor.
 */
export const InvitePage = ({ code }: InvitePageProps) => {
  const preview = useQuery(
    orpc.jam.previewInvite.queryOptions({
      input: { code },
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const { refetch } = preview;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);

  if (preview.isError) {
    return (
      <InviteCard>
        {/* The server answers the same for an unknown, a malformed, a
            regenerated and an ended invitation. */}
        {hasCode(preview.error, "NOT_FOUND") ? (
          <InviteInvalid />
        ) : (
          <CardContent>
            <LoadFailure onRetry={handleRetry} retrying={preview.isFetching}>
              L'invitation n'a pas pu être chargée.
            </LoadFailure>
          </CardContent>
        )}
      </InviteCard>
    );
  }
  // Until the read has answered, the link is neither valid nor invalid.
  if (!preview.isSuccess) {
    return (
      <InviteCard>
        <InviteSkeleton />
      </InviteCard>
    );
  }

  return (
    <InviteCard>
      <InviteHeading
        hostFirstName={preview.data.hostFirstName}
        memberCount={preview.data.memberCount}
        name={preview.data.name}
      />
      <JoinActions code={code} />
    </InviteCard>
  );
};
