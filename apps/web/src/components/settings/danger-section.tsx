import { useForm, useStore } from "@tanstack/react-form";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@unisson/ui/components/alert-dialog";
import { Button } from "@unisson/ui/components/button";
import { FieldGroup } from "@unisson/ui/components/field";
import { Spinner } from "@unisson/ui/components/spinner";
import { Trash2Icon } from "lucide-react";
import type { FormEvent } from "react";
import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";
import z from "zod";

import { AuthAlert } from "@/components/auth/auth-card";
import { authFailure, UNREACHABLE } from "@/components/auth/auth-failure";
import { AuthField } from "@/components/auth/auth-field";
import { Frame, FramePanel } from "@/components/reui/frame";
import { authClient } from "@/lib/auth-client";

import { SettingRow } from "./setting-row";
import { SettingsSection } from "./settings-section";

const DeleteAccount = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const form = useForm({
    defaultValues: { password: "" },
    onSubmit: async ({ value }) => {
      setFailure(null);
      try {
        const { error } = await authClient.deleteUser({
          password: value.password,
        });
        if (error) {
          setFailure(
            authFailure(error, "Ton compte n'a pas pu être supprimé. Réessaie.")
          );
          return;
        }
      } catch {
        setFailure(UNREACHABLE);
        return;
      }
      // Nothing read for this account may outlive it.
      queryClient.clear();
      toast.success("Compte supprimé");
      await navigate({ to: "/" });
    },
    validators: {
      onSubmit: z.object({
        password: z.string().min(1, "Saisis ton mot de passe"),
      }),
    },
  });
  const isSubmitting = useStore(form.store, (state) => state.isSubmitting);

  const handleOpen = useCallback(() => {
    form.reset();
    setFailure(null);
    setOpen(true);
  }, [form]);
  const handleOpenChange = useCallback(
    (next: boolean) => {
      // A confirmation cannot be dismissed while its request runs.
      if (!(next || isSubmitting)) {
        setOpen(false);
      }
    },
    [isSubmitting]
  );
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    event.stopPropagation();
    form.handleSubmit();
  };

  return (
    <>
      <Button
        className="max-w-full"
        onClick={handleOpen}
        ref={triggerRef}
        size="sm"
        type="button"
        variant="destructive"
      >
        <Trash2Icon aria-hidden="true" data-icon="inline-start" />
        <span className="truncate">Supprimer le compte</span>
      </Button>
      <AlertDialog onOpenChange={handleOpenChange} open={open}>
        <AlertDialogContent
          className="grid-cols-1 wrap-anywhere"
          finalFocus={triggerRef}
        >
          <form
            className="flex flex-col gap-4"
            noValidate
            onSubmit={handleSubmit}
          >
            <AlertDialogHeader>
              <AlertDialogMedia className="bg-destructive/10 text-destructive dark:bg-destructive/20 dark:text-destructive">
                <Trash2Icon aria-hidden="true" />
              </AlertDialogMedia>
              <AlertDialogTitle>Supprimer ton compte ?</AlertDialogTitle>
              <AlertDialogDescription>
                Cette action est définitive. Ton compte, tes services liés, tes
                appareils appairés et ta place dans les jams seront supprimés.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <FieldGroup>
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
              <AuthAlert title="Suppression impossible">{failure}</AuthAlert>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={isSubmitting}>
                <span className="truncate">Annuler</span>
              </AlertDialogCancel>
              <AlertDialogAction
                disabled={isSubmitting}
                type="submit"
                variant="destructive"
              >
                {isSubmitting ? (
                  <Spinner aria-hidden="true" data-icon="inline-start" />
                ) : null}
                <span className="truncate">Supprimer définitivement</span>
              </AlertDialogAction>
            </AlertDialogFooter>
          </form>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

export const DangerSection = () => (
  <SettingsSection
    description="Les actions qui ne peuvent pas être annulées."
    title="Zone sensible"
  >
    <Frame className="border-destructive/30" spacing="default">
      <FramePanel>
        <FieldGroup>
          <SettingRow
            description="Supprime ton compte, tes services liés et ta place dans les jams."
            title="Supprimer le compte"
          >
            <div className="flex w-full justify-start @md/field-group:justify-end">
              <DeleteAccount />
            </div>
          </SettingRow>
        </FieldGroup>
      </FramePanel>
    </Frame>
  </SettingsSection>
);
