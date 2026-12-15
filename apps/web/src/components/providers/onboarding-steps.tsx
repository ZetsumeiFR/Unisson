import { Button } from "@unisson/ui/components/button";
import { CardContent, CardFooter } from "@unisson/ui/components/card";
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
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleCheckIcon } from "lucide-react";
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { useCallback, useId, useRef, useState } from "react";

import { ProviderLogo } from "@/components/app-shell/provider-logo";
import { IconStack } from "@/components/reui/icon-stack";
import type { RingsLinkedIconHandle } from "@/reui/icons/animated/outline/rings-linked";
import { RingsLinkedIcon } from "@/reui/icons/animated/outline/rings-linked";

import { STEP_TITLES, stepPanelProps } from "./onboarding-progress";
import type { Service, ServiceId } from "./services";

export interface StepHeadingProps {
  readonly description: string;
  readonly title: string;
}

export const StepHeading = ({ description, title }: StepHeadingProps) => (
  <div className="flex flex-col gap-2">
    <h2 className="text-foreground text-xl leading-7 font-semibold tracking-tight">
      {title}
    </h2>
    <p className="text-muted-foreground text-sm leading-5 text-pretty">
      {description}
    </p>
  </div>
);

/** Leaves the wizard without linking: spectators need no service. */
const SkipButton = ({ onSkip }: { readonly onSkip: () => void }) => (
  <Button className="w-full" onClick={onSkip} type="button" variant="ghost">
    <span className="truncate">Plus tard</span>
  </Button>
);

export interface ChooseStepProps {
  readonly notice: ReactNode;
  readonly onChoose: (service: ServiceId) => void;
  readonly onSkip: () => void;
  /** The services this instance enables. */
  readonly services: readonly Service[];
}

export const ChooseStep = ({
  notice,
  onChoose,
  onSkip,
  services,
}: ChooseStepProps) => {
  const formId = useId();
  const legendId = useId();
  const [draft, setDraft] = useState<ServiceId>();
  const selected =
    services.find((service) => service.id === draft) ?? services[0];

  const handleValueChange = useCallback(
    (value: unknown) => {
      const picked = services.find((service) => service.id === value);
      if (picked) {
        setDraft(picked.id);
      }
    },
    [services]
  );
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (selected) {
      onChoose(selected.id);
    }
  };
  // These radios are not native inputs, so Enter does not submit by itself.
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter") {
      event.currentTarget.closest("form")?.requestSubmit();
    }
  };

  return (
    <>
      <CardContent className="flex flex-col gap-6" {...stepPanelProps(1)}>
        <StepHeading
          description="Unisson lancera la lecture sur ton propre compte."
          title={STEP_TITLES[0]}
        />
        {notice}
        <form id={formId} onSubmit={handleSubmit}>
          <FieldSet className="gap-3">
            <FieldLegend className="sr-only" id={legendId}>
              Service de musique
            </FieldLegend>
            <RadioGroup
              aria-labelledby={legendId}
              onKeyDown={handleKeyDown}
              onValueChange={handleValueChange}
              value={selected?.id}
            >
              {services.map((service) => {
                const fieldId = `${formId}-${service.id}`;

                return (
                  <Item key={service.id} size="sm" variant="outline">
                    <Field className="w-full gap-3" orientation="horizontal">
                      {/* The label wraps the whole row so all of it selects;
                          the name alone names the radio and the requirement
                          describes it. */}
                      <RadioGroupItem
                        aria-describedby={`${fieldId}-requirement`}
                        aria-labelledby={`${fieldId}-name`}
                        id={fieldId}
                        value={service.id}
                      />
                      <FieldLabel
                        className="items-center gap-3"
                        htmlFor={fieldId}
                      >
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
                            id={`${fieldId}-requirement`}
                          >
                            {service.requirement}
                          </span>
                        </span>
                      </FieldLabel>
                    </Field>
                  </Item>
                );
              })}
            </RadioGroup>
          </FieldSet>
        </form>
      </CardContent>
      <CardFooter className="flex-col gap-2">
        <Button className="w-full" form={formId} type="submit">
          <span className="truncate">Continuer</span>
        </Button>
        <SkipButton onSkip={onSkip} />
      </CardFooter>
    </>
  );
};

const CONNECT_DESCRIPTIONS: Record<ServiceId, string> = {
  apple: "Autorise Unisson à piloter la lecture sur Apple Music.",
  spotify: "Autorise Unisson à piloter la lecture sur Spotify.",
  youtube: "L'appairage de l'agent Windows n'est pas encore disponible.",
};

export interface ConnectStepProps {
  /** A request is running: the action is locked. */
  readonly busy: boolean;
  readonly notice: ReactNode;
  /** Absent while the service cannot be linked yet. */
  readonly onConnect?: () => void;
  readonly onSkip: () => void;
  readonly retry?: boolean;
  readonly service: Service;
  /** The account is being checked after the return from the service. */
  readonly verifying: boolean;
}

export const ConnectStep = ({
  busy,
  notice,
  onConnect,
  onSkip,
  retry,
  service,
  verifying,
}: ConnectStepProps) => {
  // Null while the spinner takes the icon's place.
  const iconRef = useRef<RingsLinkedIconHandle | null>(null);
  const handleMouseEnter = useCallback(
    () => iconRef.current?.startAnimation(),
    []
  );
  const handleMouseLeave = useCallback(
    () => iconRef.current?.stopAnimation(),
    []
  );

  return (
    <>
      <CardContent className="flex flex-col gap-6" {...stepPanelProps(2)}>
        <StepHeading
          description={CONNECT_DESCRIPTIONS[service.id]}
          title={STEP_TITLES[1]}
        />
        {notice}
        <Item size="sm" variant="outline">
          <ItemMedia aria-hidden="true">
            <ProviderLogo provider={service.logo} />
          </ItemMedia>
          <ItemContent>
            <ItemTitle>{service.name}</ItemTitle>
            {/* Same line in both states, so the actions below never move. */}
            {verifying ? (
              <ItemDescription role="status">
                Vérification de ton compte…
              </ItemDescription>
            ) : (
              <ItemDescription className="text-pretty">
                {service.requirement}
              </ItemDescription>
            )}
          </ItemContent>
        </Item>
      </CardContent>
      <CardFooter className="flex-col gap-2">
        <Button
          className="w-full"
          disabled={busy || !onConnect}
          onClick={onConnect}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          type="button"
        >
          {busy ? (
            <Spinner aria-hidden="true" data-icon="inline-start" />
          ) : (
            <RingsLinkedIcon
              aria-hidden="true"
              data-icon="inline-start"
              ref={iconRef}
            />
          )}
          <span className="truncate">
            {retry ? "Réessayer" : service.connectLabel}
          </span>
        </Button>
        <SkipButton onSkip={onSkip} />
      </CardFooter>
    </>
  );
};

export interface ReadyStepProps {
  /** The linked account's display name, when the service gave one. */
  readonly accountName: string | null;
  readonly busy?: boolean;
  readonly continueLabel: string;
  readonly notice?: ReactNode;
  readonly onContinue: () => void;
  readonly onDisconnect?: () => void;
  readonly service: Service;
}

export const ReadyStep = ({
  accountName,
  busy,
  continueLabel,
  notice,
  onContinue,
  onDisconnect,
  service,
}: ReadyStepProps) => (
  <>
    <CardContent
      className="flex flex-col items-center gap-3 text-center"
      {...stepPanelProps(3)}
    >
      <div
        aria-hidden="true"
        className="flex h-28 w-full items-center justify-center"
      >
        <IconStack className="text-primary h-24 w-22">
          <CircleCheckIcon className="text-primary size-5" strokeWidth="1.8" />
        </IconStack>
      </div>
      <div className="flex max-w-sm flex-col gap-2">
        <h2 className="text-foreground text-2xl leading-8 font-semibold tracking-tight">
          {STEP_TITLES[2]}
        </h2>
        <p className="text-muted-foreground text-sm leading-6 text-pretty">
          {service.name} est connecté{accountName ? ` (${accountName})` : ""}.
          Unisson lancera la lecture sur ce compte.
        </p>
      </div>
      {notice}
    </CardContent>
    <CardFooter className="flex-col gap-2">
      <Button className="w-full" onClick={onContinue} type="button">
        <span className="truncate">{continueLabel}</span>
      </Button>
      {onDisconnect ? (
        <Button
          className="w-full"
          disabled={busy}
          onClick={onDisconnect}
          type="button"
          variant="ghost"
        >
          Déconnecter {service.name}
        </Button>
      ) : null}
    </CardFooter>
  </>
);
