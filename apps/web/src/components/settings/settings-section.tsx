import type { ReactNode, RefObject } from "react";

export interface SettingsSectionProps {
  /** Sits beside the title. */
  readonly action?: ReactNode;
  readonly children: ReactNode;
  readonly description: string;
  readonly title: string;
  /** Takes the focus when the control that had it leaves the section. */
  readonly titleRef?: RefObject<HTMLHeadingElement | null>;
}

/** One section of the settings: its heading, then its panels. */
export const SettingsSection = ({
  action,
  children,
  description,
  title,
  titleRef,
}: SettingsSectionProps) => (
  <div className="flex flex-col gap-4">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2
          className="text-foreground text-xl leading-7 font-semibold tracking-tight"
          ref={titleRef}
          tabIndex={titleRef ? -1 : undefined}
        >
          {title}
        </h2>
        <p className="text-muted-foreground text-sm text-pretty">
          {description}
        </p>
      </div>
      {action}
    </header>
    {children}
  </div>
);
