import type { AnyFieldApi } from "@tanstack/react-form";
import { Field, FieldError, FieldLabel } from "@unisson/ui/components/field";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@unisson/ui/components/input-group";
import { EyeIcon, EyeOffIcon } from "lucide-react";
import type { ChangeEvent } from "react";
import { useCallback, useState } from "react";

import { REVEAL } from "@/lib/reveal";

export interface AuthFieldProps {
  readonly autoComplete: string;
  readonly field: AnyFieldApi;
  readonly label: string;
  readonly type?: "email" | "password";
}

export const AuthField = ({
  autoComplete,
  field,
  label,
  type,
}: AuthFieldProps) => {
  const [revealed, setRevealed] = useState(false);
  const handleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) =>
      field.handleChange(event.target.value),
    [field]
  );
  const toggleRevealed = useCallback(
    () => setRevealed((current) => !current),
    []
  );

  const { errors } = field.state.meta;
  const invalid = errors.length > 0;
  const errorId = `${field.name}-error`;
  const isPassword = type === "password";

  return (
    <Field className="gap-2" data-invalid={invalid}>
      <FieldLabel htmlFor={field.name}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupInput
          aria-describedby={invalid ? errorId : undefined}
          aria-invalid={invalid}
          autoComplete={autoComplete}
          id={field.name}
          name={field.name}
          onBlur={field.handleBlur}
          onChange={handleChange}
          type={isPassword && revealed ? "text" : type}
          value={field.state.value}
        />
        {isPassword ? (
          <InputGroupAddon align="inline-end">
            <InputGroupButton
              aria-label={
                revealed
                  ? "Masquer le mot de passe"
                  : "Afficher le mot de passe"
              }
              aria-pressed={revealed}
              className="text-muted-foreground hover:text-foreground"
              onClick={toggleRevealed}
              size="icon-xs"
            >
              {revealed ? (
                <EyeOffIcon aria-hidden="true" />
              ) : (
                <EyeIcon aria-hidden="true" />
              )}
            </InputGroupButton>
          </InputGroupAddon>
        ) : null}
      </InputGroup>
      <FieldError className={REVEAL} errors={errors} id={errorId} />
    </Field>
  );
};
