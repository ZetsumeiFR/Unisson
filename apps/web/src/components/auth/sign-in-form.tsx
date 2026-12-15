import { useForm } from "@tanstack/react-form";
import { useNavigate } from "@tanstack/react-router";
import { FieldGroup } from "@unisson/ui/components/field";
import type { FormEvent } from "react";
import { useState } from "react";
import z from "zod";

import { authClient } from "@/lib/auth-client";

import {
  AuthAlert,
  AuthCard,
  SubmitButton,
  selectSubmitState,
} from "./auth-card";
import { authFailure, UNREACHABLE } from "./auth-failure";
import { AuthField } from "./auth-field";

export interface SignInFormProps {
  readonly onSwitchToSignUp: () => void;
  /** Same-origin path to open once signed in, instead of the dashboard. */
  readonly redirect?: string;
}

export const SignInForm = ({ onSwitchToSignUp, redirect }: SignInFormProps) => {
  const navigate = useNavigate();
  const [failure, setFailure] = useState<string | null>(null);

  const form = useForm({
    defaultValues: {
      email: "",
      password: "",
    },
    onSubmit: async ({ value }) => {
      setFailure(null);
      try {
        await authClient.signIn.email(
          {
            email: value.email,
            password: value.password,
          },
          {
            onSuccess: () => {
              if (redirect) {
                navigate({ href: redirect });
                return;
              }
              navigate({ to: "/dashboard" });
            },
            onError: ({ error }) => {
              setFailure(
                authFailure(error, "La connexion a échoué. Réessaie.")
              );
            },
          }
        );
      } catch {
        setFailure(UNREACHABLE);
      }
    },
    validators: {
      onSubmit: z.object({
        email: z.email("Adresse email invalide"),
        password: z
          .string()
          .min(8, "Le mot de passe doit contenir au moins 8 caractères"),
      }),
    },
  });
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    form.handleSubmit();
  };

  return (
    <AuthCard
      description="Écoutez ensemble, chacun sur son service."
      onSwitch={onSwitchToSignUp}
      switchLabel="Créer un compte"
      switchPrompt="Pas encore de compte ?"
      title="Connexion à Unisson"
    >
      <form className="flex flex-col gap-4" noValidate onSubmit={handleSubmit}>
        <FieldGroup className="gap-3.5">
          <form.Field name="email">
            {(field) => (
              <AuthField
                autoComplete="email"
                field={field}
                label="Email"
                type="email"
              />
            )}
          </form.Field>
          <form.Field name="password">
            {(field) => (
              <AuthField
                autoComplete="current-password"
                field={field}
                label="Mot de passe"
                type="password"
              />
            )}
          </form.Field>
        </FieldGroup>

        {failure ? (
          <AuthAlert title="Connexion impossible">{failure}</AuthAlert>
        ) : null}

        <form.Subscribe selector={selectSubmitState}>
          {({ canSubmit, isSubmitting }) => (
            <SubmitButton canSubmit={canSubmit} isSubmitting={isSubmitting}>
              Se connecter
            </SubmitButton>
          )}
        </form.Subscribe>
      </form>
    </AuthCard>
  );
};
