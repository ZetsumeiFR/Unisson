import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@unisson/ui/components/accordion";
import { Button } from "@unisson/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@unisson/ui/components/card";
import { Field, FieldLabel } from "@unisson/ui/components/field";
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSeparator,
  InputOTPSlot,
} from "@unisson/ui/components/input-otp";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { DownloadIcon, LinkIcon, MusicIcon } from "lucide-react";
import { useState } from "react";
import { z } from "zod";

import { authClient } from "@/lib/auth-client";
import { RingsLinkedIcon } from "@/reui/icons/animated/outline/rings-linked";

const steps = [
  {
    title: "Installer l’agent Windows",
    icon: DownloadIcon,
    detail:
      "Le programme d’installation et son guide seront bientôt disponibles. Si Unisson Bridge est déjà installé sur ton PC, ouvre-le depuis la zone de notification de Windows.",
  },
  {
    title: "Associer ton compte",
    icon: LinkIcon,
    detail:
      "Lance l’appairage dans l’agent. Vérifie le code sur cette page, puis autorise ton appareil dans les 10 minutes.",
  },
  {
    title: "Connecter YouTube Music",
    icon: MusicIcon,
    detail:
      "Active le serveur Companion dans les réglages de YouTube Music Desktop. Confirme ensuite la demande de l’agent dans l’application.",
  },
];

const SetupSteps = () => (
  <section className="flex flex-col gap-2">
    <h2 className="text-sm font-medium tracking-tight">
      Première installation
    </h2>
    <Accordion multiple={false}>
      {steps.map(({ title, icon: Icon, detail }) => (
        <AccordionItem key={title} value={title}>
          <AccordionTrigger>
            <span className="flex items-center gap-2">
              <Icon aria-hidden="true" className="size-4" />
              {title}
            </span>
          </AccordionTrigger>
          <AccordionContent className="text-muted-foreground leading-relaxed">
            {detail}
          </AccordionContent>
        </AccordionItem>
      ))}
    </Accordion>
  </section>
);

const normalize = (code: string) => code.replace(/[\s-]/gu, "").toUpperCase();
const codeParam = z
  .string()
  .transform(normalize)
  .pipe(z.string().regex(/^[A-Z0-9]{8}$/u))
  .optional()
  .catch(undefined);

const problem = (error: { status: number; error?: string }) => {
  if (error.status === 429) {
    return "Trop de tentatives. Réessaie dans 10 minutes.";
  }
  if (error.error === "expired_token") {
    return "Code expiré. Demande un nouveau code dans l’agent.";
  }
  if (error.error === "invalid_request" || error.error === "access_denied") {
    return "Code invalide ou déjà utilisé. Demande un nouveau code dans l’agent.";
  }
  return "Impossible de vérifier la demande. Réessaie.";
};

const verify = async (code: string) => {
  const { data, error } = await authClient.device({
    query: { user_code: code },
  });
  if (error) {
    throw new Error(problem(error));
  }
  if (data.status !== "pending" || data.client_id !== "unisson-bridge") {
    throw new Error("Code déjà utilisé. Demande un nouveau code dans l’agent.");
  }
  return data;
};

const PairingCard = ({ initialCode }: { initialCode: string }) => {
  const [code, setCode] = useState(initialCode);
  const request = useQuery({
    queryKey: ["device", code],
    queryFn: () => verify(code),
    enabled: code.length === 8,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    meta: { inlineError: true },
  });
  const decision = useMutation({
    mutationFn: async (action: "approve" | "deny") => {
      const { error } = await authClient.device[action]({ userCode: code });
      if (error) {
        throw new Error(problem(error));
      }
      return action;
    },
  });
  if (decision.isSuccess) {
    const approved = decision.data === "approve";
    return (
      <Card aria-live="polite">
        <CardHeader>
          <CardTitle>
            <h1>{approved ? "Appareil autorisé" : "Appairage refusé"}</h1>
          </CardTitle>
          <CardDescription>
            {approved
              ? "Retourne dans Unisson Bridge pour terminer la configuration."
              : "Cet appareil n’a pas accès à ton compte."}
          </CardDescription>
        </CardHeader>
        <CardFooter>
          <Button
            className="w-full"
            nativeButton={false}
            render={<Link to="/dashboard" />}
          >
            Retour au tableau de bord
          </Button>
        </CardFooter>
      </Card>
    );
  }
  const disabled = !request.isSuccess || request.isFetching || !decision.isIdle;
  const error = decision.error ?? request.error;
  const changeCode = (value: string) => {
    decision.reset();
    setCode(normalize(value));
  };
  const retry = () => {
    decision.reset();
    return request.refetch();
  };
  const approve = () => decision.mutate("approve");
  const deny = () => decision.mutate("deny");
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          <h1 className="tracking-tight">Associer Unisson Bridge</h1>
        </CardTitle>
        <CardDescription>
          Vérifie que ce code s’affiche sur ton propre PC. N’autorise jamais une
          demande inattendue ou un code reçu par message.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Field>
          <FieldLabel htmlFor="pairing-code">Code de l’agent</FieldLabel>
          <InputOTP
            disabled={decision.isPending}
            id="pairing-code"
            inputMode="text"
            maxLength={8}
            onChange={changeCode}
            pasteTransformer={normalize}
            pattern="^[a-zA-Z0-9]*$"
            value={code}
          >
            <InputOTPGroup>
              {[0, 1, 2, 3].map((index) => (
                <InputOTPSlot index={index} key={index} />
              ))}
            </InputOTPGroup>
            <InputOTPSeparator />
            <InputOTPGroup>
              {[4, 5, 6, 7].map((index) => (
                <InputOTPSlot index={index} key={index} />
              ))}
            </InputOTPGroup>
          </InputOTP>
        </Field>
        <div
          aria-live="polite"
          className="text-muted-foreground flex flex-col gap-2"
        >
          {request.isFetching ? (
            <Skeleton className="h-5 w-full">
              <span className="sr-only">Vérification en cours</span>
            </Skeleton>
          ) : null}
          {request.data && !disabled ? (
            <p className="wrap-anywhere">
              Unisson Bridge pourra accéder à ton compte Unisson.
              {request.data.scope
                ? ` Autorisations demandées : ${request.data.scope}`
                : null}
            </p>
          ) : null}
          {error ? <p>{error.message}</p> : null}
          {error ? (
            <Button onClick={retry} type="button" variant="outline">
              Réessayer
            </Button>
          ) : null}
          {decision.isPending ? <p>Enregistrement en cours…</p> : null}
        </div>
      </CardContent>
      <CardFooter className="flex-col gap-2">
        <Button
          className="w-full"
          disabled={disabled}
          onClick={approve}
          type="button"
        >
          <RingsLinkedIcon aria-hidden="true" className="size-4" />
          Autoriser cet appareil
        </Button>
        <Button
          className="w-full"
          disabled={disabled}
          onClick={deny}
          type="button"
          variant="outline"
        >
          Refuser
        </Button>
      </CardFooter>
    </Card>
  );
};

const PairingPage = () => {
  const search = Route.useSearch();
  const code = search.code ?? search.user_code ?? "";
  return (
    <div className="mx-auto my-auto flex w-full max-w-sm flex-col gap-6">
      <PairingCard initialCode={code} key={code} />
      <SetupSteps />
    </div>
  );
};

export const Route = createFileRoute("/_auth/appairage")({
  component: PairingPage,
  validateSearch: z.object({ code: codeParam, user_code: codeParam }),
});
