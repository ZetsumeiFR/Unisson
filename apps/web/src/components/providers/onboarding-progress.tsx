import { Button } from "@unisson/ui/components/button";
import { CardHeader } from "@unisson/ui/components/card";
import { ArrowLeftIcon } from "lucide-react";

import {
  Stepper,
  StepperIndicator,
  StepperItem,
  StepperNav,
  StepperTrigger,
} from "@/components/reui/stepper";

export const STEP_TITLES = [
  "Choisis ton service",
  "Connecte-le",
  "C'est prêt",
] as const;

export type StepNumber = 1 | 2 | 3;

/**
 * The stepper names each step's panel `stepper-panel-<n>` in `aria-controls`
 * without rendering it; the step that is shown carries these.
 */
export const stepPanelProps = (step: StepNumber) =>
  ({
    "aria-labelledby": `stepper-tab-${step}`,
    id: `stepper-panel-${step}`,
    role: "tabpanel",
  }) as const;

export interface OnboardingProgressProps {
  /** Shown only on a step the user can leave backwards. */
  readonly onBack?: () => void;
  readonly step: StepNumber;
}

export const OnboardingProgress = ({
  onBack,
  step,
}: OnboardingProgressProps) => (
  <CardHeader className="gap-3">
    <div className="flex min-h-7 items-center gap-2">
      {onBack ? (
        <Button
          aria-label="Étape précédente"
          onClick={onBack}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <ArrowLeftIcon aria-hidden="true" />
        </Button>
      ) : null}
      <p className="text-muted-foreground text-xs font-medium tabular-nums">
        Étape {step} sur {STEP_TITLES.length}
      </p>
    </div>

    {/* Progress only: the steps follow from the choice and the link, so the
        segments cannot be used to jump. `flex` keeps the root as tall as
        its bars instead of a line of text. */}
    <Stepper className="flex" value={step}>
      <StepperNav className="gap-1.5">
        {STEP_TITLES.map((title, index) => (
          <StepperItem className="flex-1" disabled key={title} step={index + 1}>
            <StepperTrigger className="w-full disabled:opacity-100">
              <StepperIndicator className="bg-border data-[state=active]:bg-primary data-[state=completed]:bg-primary h-1 w-full rounded-full">
                <span className="sr-only">{title}</span>
              </StepperIndicator>
            </StepperTrigger>
          </StepperItem>
        ))}
      </StepperNav>
    </Stepper>
  </CardHeader>
);
