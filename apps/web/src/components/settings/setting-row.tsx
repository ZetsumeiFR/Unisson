import {
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
} from "@unisson/ui/components/field";
import type { ReactNode } from "react";

export interface SettingRowProps {
  /** The control, or the value when the setting cannot be changed here. */
  readonly children: ReactNode;
  readonly description: string;
  readonly invalid?: boolean;
  /** The id of the control this row labels, when it has one. */
  readonly labelFor?: string;
  readonly title: string;
}

/**
 * A setting inside a `FieldGroup`: what it is on one side, its control on the
 * other, stacked when the group is narrow.
 */
export const SettingRow = ({
  children,
  description,
  invalid,
  labelFor,
  title,
}: SettingRowProps) => (
  <Field className="gap-4" data-invalid={invalid} orientation="responsive">
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      {labelFor ? (
        <FieldLabel htmlFor={labelFor}>{title}</FieldLabel>
      ) : (
        <FieldTitle className="font-medium">{title}</FieldTitle>
      )}
      <FieldDescription className="text-sm">{description}</FieldDescription>
    </div>
    <FieldContent className="w-full min-w-0 gap-2 @md/field-group:max-w-xs">
      {children}
    </FieldContent>
  </Field>
);
