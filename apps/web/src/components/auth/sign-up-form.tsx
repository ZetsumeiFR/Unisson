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

export interface SignUpFormProps {
  readonly onSwitchToSignIn: () => void;
  /** Same-origin path the onboarding returns to once a service is linked. */
  readonly redirect?: string;
}

export const SignUpForm = ({ onSwitchToSignIn, redirect }: SignUpFormProps) => {
  const navigate = useNavigate();
  const [failure, setFailure] = useState<string | null>(null);

  const form = useForm({
    defaultValues: {
      email: "",
      password: "",
      name: "",
    },
    onSubmit: async ({ value }) => {
      setFailure(null);
      try {
        await authClient.signUp.email(
          {
            email: value.email,
            password: value.password,
            name: value.name,
          },
          {
            onSuccess: () => {
              navigate({ to: "/onboarding", search: { redirect } });
            },
            onError: ({ error }) => {
              setFailure(
                authFailure(error, "La création du compte a échoué. Réessaie.")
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
        name: z.string().min(2, "Le nom doit contenir au moins 2 caractères"),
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
      onSwitch={onSwitchToSignIn}
      switchLabel="Se connecter"
      switchPrompt="Déjà un compte ?"
      title="Créer un compte"
    >
      <form className="flex flex-col gap-4" noValidate onSubmit={handleSubmit}>
        <FieldGroup className="gap-3.5">
          <form.Field name="name">
            {(field) => (
              <AuthField autoComplete="name" field={field} label="Nom" />
            )}
          </form.Field>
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
                autoComplete="new-password"
                field={field}
                label="Mot de passe"
                type="password"
              />
            )}
          </form.Field>
        </FieldGroup>

        {failure ? (
          <AuthAlert title="Inscription impossible">{failure}</AuthAlert>
        ) : null}

        <form.Subscribe selector={selectSubmitState}>
          {({ canSubmit, isSubmitting }) => (
            <SubmitButton canSubmit={canSubmit} isSubmitting={isSubmitting}>
              Créer mon compte
            </SubmitButton>
          )}
        </form.Subscribe>
      </form>
    </AuthCard>
  );
};
