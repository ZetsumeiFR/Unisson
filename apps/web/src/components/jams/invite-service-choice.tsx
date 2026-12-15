import {
  Field,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@unisson/ui/components/field";
import {
  Item,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@unisson/ui/components/item";
import { RadioGroup, RadioGroupItem } from "@unisson/ui/components/radio-group";
import { useCallback, useId } from "react";

import { ProviderLogo } from "@/components/app-shell/provider-logo";
import type { Service, ServiceId } from "@/components/providers/services";

/** A service the member has linked, with the account's name when it gave one. */
export interface LinkedService {
  readonly account: string | null;
  readonly service: Service;
}

export interface ServiceChoiceProps {
  /** The join is running: the choice is settled. */
  readonly disabled: boolean;
  readonly entries: readonly LinkedService[];
  readonly onChange: (service: ServiceId) => void;
  readonly selected: LinkedService;
}

/**
 * The service the member will hear the jam on. One linked service is a fact
 * to read; several are a choice to make.
 */
export const ServiceChoice = ({
  disabled,
  entries,
  onChange,
  selected,
}: ServiceChoiceProps) => {
  const groupId = useId();
  const legendId = useId();
  const handleValueChange = useCallback(
    (value: unknown) => {
      const picked = entries.find((entry) => entry.service.id === value);
      if (picked) {
        onChange(picked.service.id);
      }
    },
    [entries, onChange]
  );

  if (entries.length === 1) {
    return (
      <Item size="sm" variant="outline">
        <ItemMedia aria-hidden="true">
          <ProviderLogo provider={selected.service.logo} />
        </ItemMedia>
        <ItemContent>
          <ItemTitle>{selected.service.name}</ItemTitle>
          <ItemDescription className="text-pretty">
            Tu écouteras le jam sur ce compte
            {selected.account ? ` (${selected.account})` : ""}.
          </ItemDescription>
        </ItemContent>
      </Item>
    );
  }

  return (
    <FieldSet className="gap-3">
      <FieldLegend id={legendId} variant="label">
        Écouter avec
      </FieldLegend>
      <RadioGroup
        aria-labelledby={legendId}
        disabled={disabled}
        onValueChange={handleValueChange}
        value={selected.service.id}
      >
        {entries.map(({ account, service }) => {
          const fieldId = `${groupId}-${service.id}`;

          return (
            <Item key={service.id} size="sm" variant="outline">
              <Field className="w-full gap-3" orientation="horizontal">
                {/* The label wraps the whole row so all of it selects; the
                    name alone names the radio and the account describes it. */}
                <RadioGroupItem
                  aria-describedby={`${fieldId}-account`}
                  aria-labelledby={`${fieldId}-name`}
                  id={fieldId}
                  value={service.id}
                />
                <FieldLabel className="items-center gap-3" htmlFor={fieldId}>
                  <span aria-hidden="true" className="flex shrink-0">
                    <ProviderLogo provider={service.logo} />
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span
                      className="truncate font-medium"
                      id={`${fieldId}-name`}
                    >
                      {service.name}
                    </span>
                    <span
                      className="text-muted-foreground font-normal text-pretty"
                      id={`${fieldId}-account`}
                    >
                      {account ?? "Compte lié"}
                    </span>
                  </span>
                </FieldLabel>
              </Field>
            </Item>
          );
        })}
      </RadioGroup>
    </FieldSet>
  );
};
