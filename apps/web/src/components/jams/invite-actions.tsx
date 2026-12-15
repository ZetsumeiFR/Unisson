import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import { CardContent, CardFooter } from "@unisson/ui/components/card";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleAlertIcon } from "lucide-react";
import { useCallback, useState } from "react";

import type { Service, ServiceId } from "@/components/providers/services";
import { SERVICES } from "@/components/providers/services";
import { Alert, AlertDescription, AlertTitle } from "@/components/reui/alert";
import { authClient } from "@/lib/auth-client";
import { invitePath } from "@/lib/invite-link";
import { REVEAL } from "@/lib/reveal";
import { orpc } from "@/utils/orpc";

import type { LinkedService } from "./invite-service-choice";
import { ServiceChoice } from "./invite-service-choice";
import { LoadFailure } from "./load-failure";
import {
  failureCause,
  hasCode,
  INLINE_ERROR,
  retryUnlessRefused,
} from "./request";

const SERVICE_NAMES = new Intl.ListFormat("fr", {
  style: "long",
  type: "disjunction",
});

/** The actions' place while the session or the linked services are unknown. */
const ActionsSkeleton = () => (
  <CardFooter aria-busy="true" className="flex-col gap-2">
    <p className="sr-only" role="status">
      Chargement de ton compte…
    </p>
    <Skeleton className="h-8 w-full" />
    <Skeleton className="h-8 w-full" />
  </CardFooter>
);

interface SignedOutActionsProps {
  readonly code: string;
}

/** Both ways in come back to this invitation once signed in. */
const SignedOutActions = ({ code }: SignedOutActionsProps) => (
  <CardFooter className="flex-col gap-2">
    <Button
      className="w-full"
      nativeButton={false}
      render={<Link search={{ redirect: invitePath(code) }} to="/login" />}
    >
      <span className="truncate">Se connecter</span>
    </Button>
    <Button
      className="w-full"
      nativeButton={false}
      render={
        <Link
          search={{ redirect: invitePath(code), view: "signup" }}
          to="/login"
        />
      }
      variant="outline"
    >
      <span className="truncate">Créer un compte</span>
    </Button>
  </CardFooter>
);

const joinFailure = (error: unknown): string => {
  if (hasCode(error, "NOT_FOUND")) {
    return "Ce lien d'invitation n'est plus valide.";
  }
  if (hasCode(error, "BAD_REQUEST")) {
    return "Ce service n'est plus lié à ton compte.";
  }
  return failureCause(error, "Le jam n'a pas pu être rejoint. Réessaie.");
};

interface MemberActionsProps {
  readonly code: string;
  /** The services this instance lets a member link. */
  readonly linkable: readonly Service[];
  /** The member's linked services: none means joining as a spectator. */
  readonly linked: readonly LinkedService[];
  readonly onSessionExpired: () => void;
}

const MemberActions = ({
  code,
  linkable,
  linked,
  onSessionExpired,
}: MemberActionsProps) => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<ServiceId>();
  const selected =
    linked.find((entry) => entry.service.id === choice) ?? linked[0];
  const join = useMutation(
    orpc.jam.join.mutationOptions({
      // A refusal names a fact that changed since it was read: read it again.
      onError: (error) => {
        if (hasCode(error, "NOT_FOUND")) {
          queryClient.invalidateQueries({
            queryKey: orpc.jam.previewInvite.queryKey({ input: { code } }),
          });
        }
        if (hasCode(error, "BAD_REQUEST")) {
          queryClient.invalidateQueries({
            queryKey: orpc.providers.status.queryKey(),
          });
        }
        if (hasCode(error, "UNAUTHORIZED")) {
          onSessionExpired();
        }
      },
      onSuccess: (member) => {
        queryClient.invalidateQueries({
          queryKey: orpc.jam.listMine.queryKey(),
        });
        navigate({ params: { jamId: member.jamId }, to: "/jams/$jamId" });
      },
    })
  );
  const { mutate } = join;
  // `logo` is the service's name in the database, which the jam stores.
  const provider = selected?.service.logo;
  const handleJoin = useCallback(() => {
    mutate({ code, provider });
  }, [code, mutate, provider]);

  // In flight, or done and waiting for the jam's page to open.
  const isJoining = join.isPending || join.isSuccess;
  const failure = join.isError ? (
    <Alert className={REVEAL} variant="destructive">
      <CircleAlertIcon aria-hidden="true" />
      <AlertTitle className="line-clamp-none">
        Impossible de rejoindre
      </AlertTitle>
      {/* Muted text on the red tint falls just under 4.5:1 in the light theme. */}
      <AlertDescription className="text-foreground">
        <p className="text-pretty">{joinFailure(join.error)}</p>
      </AlertDescription>
    </Alert>
  ) : null;
  const spinner = isJoining ? (
    <Spinner aria-hidden="true" data-icon="inline-start" />
  ) : null;

  if (selected) {
    return (
      <>
        <CardContent className="flex flex-col gap-4">
          <ServiceChoice
            disabled={isJoining}
            entries={linked}
            onChange={setChoice}
            selected={selected}
          />
          {failure}
        </CardContent>
        <CardFooter>
          <Button
            className="w-full"
            disabled={isJoining}
            onClick={handleJoin}
            type="button"
          >
            {spinner}
            <span className="truncate">Rejoindre le jam</span>
          </Button>
        </CardFooter>
      </>
    );
  }

  const canLink = linkable.length > 0;

  return (
    <>
      <CardContent className="flex flex-col gap-4">
        <p className="text-muted-foreground text-sm text-pretty">
          {canLink
            ? `Lie ${SERVICE_NAMES.format(linkable.map((service) => service.name))} pour écouter, ou rejoins en spectateur : tu suis le jam sans l'entendre.`
            : "Aucun service musical n'est activé sur cette instance : tu peux rejoindre en spectateur, sans entendre le jam."}
        </p>
        {failure}
      </CardContent>
      <CardFooter className="flex-col gap-2">
        {canLink ? (
          <Button
            className="w-full"
            nativeButton={false}
            render={
              <Link search={{ redirect: invitePath(code) }} to="/onboarding" />
            }
          >
            <span className="truncate">Lier un service</span>
          </Button>
        ) : (
          <Button className="w-full" disabled type="button" variant="outline">
            <span className="truncate">Lier un service</span>
          </Button>
        )}
        <Button
          className="w-full"
          disabled={isJoining}
          onClick={handleJoin}
          type="button"
          variant={canLink ? "outline" : "default"}
        >
          {spinner}
          <span className="truncate">Rejoindre en spectateur</span>
        </Button>
      </CardFooter>
    </>
  );
};

export interface JoinActionsProps {
  readonly code: string;
}

/**
 * What the visitor can do with a valid invitation. It depends on two reads,
 * the session and the linked services, and nothing is offered until both have
 * answered.
 */
export const JoinActions = ({ code }: JoinActionsProps) => {
  const session = authClient.useSession();
  const isSignedIn = Boolean(session.data);
  const status = useQuery(
    orpc.providers.status.queryOptions({
      enabled: isSignedIn,
      meta: INLINE_ERROR,
      retry: retryUnlessRefused,
    })
  );
  const { refetch: refetchSession } = session;
  const { refetch: refetchStatus } = status;
  const retrySession = useCallback(() => {
    refetchSession();
  }, [refetchSession]);
  const retryStatus = useCallback(() => {
    refetchStatus();
  }, [refetchStatus]);

  if (session.isPending) {
    return <ActionsSkeleton />;
  }
  if (!session.data) {
    // A session that could not be read is not a visitor who is signed out.
    return session.error ? (
      <CardContent>
        <LoadFailure onRetry={retrySession} retrying={session.isRefetching}>
          Ta session n'a pas pu être vérifiée.
        </LoadFailure>
      </CardContent>
    ) : (
      <SignedOutActions code={code} />
    );
  }
  if (status.isError) {
    return (
      <CardContent>
        <LoadFailure onRetry={retryStatus} retrying={status.isFetching}>
          Tes services n'ont pas pu être chargés.
        </LoadFailure>
      </CardContent>
    );
  }
  if (!status.isSuccess) {
    return <ActionsSkeleton />;
  }

  const linkable = SERVICES.filter(
    (service) => status.data[service.id].enabled
  );
  const linked = linkable
    .filter((service) => status.data[service.id].linked)
    .map((service) => ({
      account: status.data[service.id].displayName,
      service,
    }));

  return (
    <MemberActions
      code={code}
      linkable={linkable}
      linked={linked}
      onSessionExpired={retrySession}
    />
  );
};
