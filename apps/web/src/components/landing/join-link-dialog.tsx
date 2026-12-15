import { useNavigate } from "@tanstack/react-router";
import { Button } from "@unisson/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@unisson/ui/components/dialog";
import { Input } from "@unisson/ui/components/input";
import { Label } from "@unisson/ui/components/label";
import { Link2Icon } from "lucide-react";
import type { ChangeEvent, FormEvent } from "react";
import { useCallback, useId, useState } from "react";

/** A bare invite code, or any URL whose path ends with `/j/<code>`. */
const INVITE_PATTERN =
  /(?:^|\/j\/)(?<code>[0-9a-hjkmnp-tv-z]{10})(?:[/?#].*)?$/iu;

export const JoinLinkDialog = () => {
  const navigate = useNavigate();
  const inputId = useId();
  const errorId = useId();
  const [value, setValue] = useState("");
  const [isInvalid, setIsInvalid] = useState(false);

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) {
      setValue("");
      setIsInvalid(false);
    }
  }, []);

  const handleChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setValue(event.target.value);
    setIsInvalid(false);
  }, []);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const code = INVITE_PATTERN.exec(value.trim())?.groups?.code;
      if (!code) {
        setIsInvalid(true);
        return;
      }
      await navigate({ href: `/j/${code.toUpperCase()}` });
    },
    [navigate, value]
  );

  return (
    <Dialog onOpenChange={handleOpenChange}>
      <DialogTrigger render={<Button size="lg" variant="outline" />}>
        <Link2Icon aria-hidden="true" data-icon="inline-start" />
        Rejoindre avec un lien
      </DialogTrigger>
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          noValidate
          onSubmit={handleSubmit}
        >
          <DialogHeader>
            <DialogTitle>Rejoindre un jam</DialogTitle>
            <DialogDescription>
              Colle le lien d'invitation que tu as reçu, ou son code de 10
              caractères.
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2">
            <Label htmlFor={inputId}>Lien d'invitation</Label>
            <Input
              aria-describedby={isInvalid ? errorId : undefined}
              aria-invalid={isInvalid}
              autoComplete="off"
              id={inputId}
              name="invite"
              onChange={handleChange}
              value={value}
            />
            {isInvalid ? (
              <p className="text-destructive text-xs" id={errorId} role="alert">
                Ce lien n'est pas un lien d'invitation Unisson. Vérifie qu'il
                est complet.
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button type="submit">Rejoindre</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
