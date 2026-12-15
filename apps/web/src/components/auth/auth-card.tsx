import { Button } from "@unisson/ui/components/button";
import { Spinner } from "@unisson/ui/components/spinner";
import { CircleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/reui/alert";
import { Frame, FramePanel } from "@/components/reui/frame";
import { REVEAL } from "@/lib/reveal";

export interface AuthCardProps {
  readonly children: ReactNode;
  readonly description: string;
  readonly onSwitch: () => void;
  readonly switchLabel: string;
  readonly switchPrompt: string;
  readonly title: string;
}

/** The card both auth forms share: heading, the form, the link to the other flow. */
export const AuthCard = ({
  children,
  description,
  onSwitch,
  switchLabel,
  switchPrompt,
  title,
}: AuthCardProps) => (
  <Frame className="w-full max-w-md wrap-anywhere" spacing="lg">
    <FramePanel className="flex flex-col gap-6">
      <div className="flex flex-col items-center gap-1 text-center">
        <h1 className="text-foreground text-xl font-semibold tracking-tight text-balance">
          {title}
        </h1>
        <p className="text-muted-foreground text-sm text-pretty">
          {description}
        </p>
      </div>

      {children}

      <p className="text-muted-foreground flex flex-wrap items-center justify-center text-sm">
        {switchPrompt}
        <Button
          className="max-w-full"
          onClick={onSwitch}
          size="sm"
          type="button"
          variant="link"
        >
          <span className="truncate">{switchLabel}</span>
        </Button>
      </p>
    </FramePanel>
  </Frame>
);

export interface AuthAlertProps {
  readonly children: string;
  readonly title: string;
}

/** Why the last sign-in or sign-up request did not go through. */
export const AuthAlert = ({ children, title }: AuthAlertProps) => (
  <Alert className={REVEAL} variant="destructive">
    <CircleAlertIcon aria-hidden="true" />
    {/* The stock title clamps to one line, which cuts it on a narrow card. */}
    <AlertTitle className="line-clamp-none">{title}</AlertTitle>
    {/* Muted text on the red tint falls just under 4.5:1 in the light theme. */}
    <AlertDescription className="text-foreground">
      <p className="text-pretty">{children}</p>
    </AlertDescription>
  </Alert>
);

export interface SubmitState {
  readonly canSubmit: boolean;
  readonly isSubmitting: boolean;
}

export const selectSubmitState = (state: SubmitState): SubmitState => ({
  canSubmit: state.canSubmit,
  isSubmitting: state.isSubmitting,
});

export interface SubmitButtonProps extends SubmitState {
  readonly children: string;
}

export const SubmitButton = ({
  canSubmit,
  children,
  isSubmitting,
}: SubmitButtonProps) => (
  <Button
    className="w-full"
    disabled={!canSubmit || isSubmitting}
    type="submit"
  >
    {isSubmitting ? (
      <Spinner aria-hidden="true" data-icon="inline-start" />
    ) : null}
    <span className="truncate">{children}</span>
  </Button>
);
