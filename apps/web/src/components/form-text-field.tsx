import type { AnyFieldApi } from "@tanstack/react-form";
import { Input } from "@unisson/ui/components/input";
import { Label } from "@unisson/ui/components/label";
import type { ChangeEvent } from "react";
import { useCallback } from "react";

interface FormTextFieldProps {
  field: AnyFieldApi;
  label: string;
  type?: "email" | "password";
}

export default function FormTextField({
  field,
  label,
  type,
}: FormTextFieldProps) {
  const handleChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) =>
      field.handleChange(event.target.value),
    [field]
  );

  return (
    <div className="space-y-2">
      <Label htmlFor={field.name}>{label}</Label>
      <Input
        id={field.name}
        name={field.name}
        onBlur={field.handleBlur}
        onChange={handleChange}
        type={type}
        value={field.state.value}
      />
      {field.state.meta.errors.map((error) => (
        <p className="text-red-500" key={error?.message}>
          {error?.message}
        </p>
      ))}
    </div>
  );
}
