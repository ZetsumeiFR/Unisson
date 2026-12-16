import type { AnyFieldApi } from "@tanstack/react-form";
import { useForm } from "@tanstack/react-form";
import { Button } from "@unisson/ui/components/button";
import {
  FieldError,
  FieldGroup,
  FieldSeparator,
} from "@unisson/ui/components/field";
import { Input } from "@unisson/ui/components/input";
import { Skeleton } from "@unisson/ui/components/skeleton";
import { Spinner } from "@unisson/ui/components/spinner";
import type { ChangeEvent, FormEvent, ReactNode } from "react";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import z from "zod";

import { AuthAlert } from "@/components/auth/auth-card";
import { authFailure, UNREACHABLE } from "@/components/auth/auth-failure";
import { LoadFailure } from "@/components/jams/load-failure";
import { Frame, FrameFooter, FramePanel } from "@/components/reui/frame";
import { authClient } from "@/lib/auth-client";
import { REVEAL } from "@/lib/reveal";

import { SettingRow } from "./setting-row";
import { SettingsSection } from "./settings-section";

const NAME_ID = "settings-name";
const NAME_ERROR_ID = `${NAME_ID}-error`;

const NameField = ({ field }: { readonly field: AnyFieldApi }) => {
  const handleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) =>
      field.handleChange(event.target.value),
    [field]
  );
  const { errors } = field.state.meta;
  const invalid = errors.length > 0;

  return (
    <SettingRow
      description="Affiché aux participants de tes jams."
      invalid={invalid}
      labelFor={NAME_ID}
      title="Nom"
    >
      <Input
        aria-describedby={invalid ? NAME_ERROR_ID : undefined}
        aria-invalid={invalid}
        autoComplete="name"
        id={NAME_ID}
        name={field.name}
        onBlur={field.handleBlur}
        onChange={handleChange}
        value={field.state.value}
      />
      <FieldError className={REVEAL} errors={errors} id={NAME_ERROR_ID} />
    </SettingRow>
  );
};

interface SaveState {
  readonly canSubmit: boolean;
  readonly isDefaultValue: boolean;
  readonly isSubmitting: boolean;
}

const selectSaveState = (state: SaveState): SaveState => ({
  canSubmit: state.canSubmit,
  isDefaultValue: state.isDefaultValue,
  isSubmitting: state.isSubmitting,
});

interface ProfileFormProps {
  readonly email: string;
  readonly name: string;
}

const ProfileForm = ({ email, name }: ProfileFormProps) => {
  const [failure, setFailure] = useState<string | null>(null);
  const form = useForm({
    defaultValues: { name },
    onSubmit: async ({ formApi, value }) => {
      setFailure(null);
      const next = value.name.trim();
      try {
        const { error } = await authClient.updateUser({ name: next });
        if (error) {
          setFailure(
            authFailure(error, "Ton nom n'a pas pu être enregistré. Réessaie.")
          );
          return;
        }
      } catch {
        setFailure(UNREACHABLE);
        return;
      }
      formApi.reset({ name: next });
      toast.success("Nom enregistré");
    },
    validators: {
      onSubmit: z.object({
        name: z
          .string()
          .trim()
          .min(2, "Le nom doit contenir au moins 2 caractères"),
      }),
    },
  });
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    form.handleSubmit();
  };

  return (
    <form noValidate onSubmit={handleSubmit}>
      <Frame spacing="default">
        <FramePanel className="flex flex-col gap-4">
          <FieldGroup>
            <form.Field name="name">
              {(field) => <NameField field={field} />}
            </form.Field>
            <FieldSeparator />
            <SettingRow
              description="Ton identifiant de connexion."
              title="Email"
            >
              <p className="text-foreground text-sm wrap-anywhere">{email}</p>
            </SettingRow>
          </FieldGroup>
          {failure ? (
            <AuthAlert title="Enregistrement impossible">{failure}</AuthAlert>
          ) : null}
        </FramePanel>
        <FrameFooter className="flex-row justify-end">
          <form.Subscribe selector={selectSaveState}>
            {({ canSubmit, isDefaultValue, isSubmitting }) => (
              <Button
                className="max-w-full"
                disabled={!canSubmit || isSubmitting || isDefaultValue}
                size="sm"
                type="submit"
              >
                {isSubmitting ? (
                  <Spinner aria-hidden="true" data-icon="inline-start" />
                ) : null}
                <span className="truncate">Enregistrer</span>
              </Button>
            )}
          </form.Subscribe>
        </FrameFooter>
      </Frame>
    </form>
  );
};

const SKELETON_ROWS = ["name", "email"] as const;

const ProfileSkeleton = () => (
  <Frame aria-busy="true" spacing="default">
    <FramePanel>
      <p className="sr-only" role="status">
        Chargement de ton profil…
      </p>
      <FieldGroup>
        {SKELETON_ROWS.map((row) => (
          <div
            className="flex flex-col gap-4 @md/field-group:flex-row"
            key={row}
          >
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-4 w-48 max-w-full" />
            </div>
            <Skeleton className="h-8 w-full @md/field-group:max-w-xs" />
          </div>
        ))}
      </FieldGroup>
    </FramePanel>
    <FrameFooter className="flex-row justify-end">
      <Skeleton className="h-7 w-24" />
    </FrameFooter>
  </Frame>
);

export const ProfileSection = () => {
  const session = authClient.useSession();
  const { refetch } = session;
  const handleRetry = useCallback(() => {
    refetch();
  }, [refetch]);

  let body: ReactNode;
  if (session.data) {
    const { email, name } = session.data.user;
    body = <ProfileForm email={email} name={name} />;
  } else if (session.isPending) {
    body = <ProfileSkeleton />;
  } else {
    body = (
      <Frame spacing="default">
        <FramePanel>
          <LoadFailure onRetry={handleRetry} retrying={session.isRefetching}>
            Ton profil n'a pas pu être chargé.
          </LoadFailure>
        </FramePanel>
      </Frame>
    );
  }

  return (
    <SettingsSection
      description="Ton nom tel que les autres participants le voient."
      title="Profil"
    >
      {body}
    </SettingsSection>
  );
};
