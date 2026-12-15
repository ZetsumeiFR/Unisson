import { cn } from "@unisson/ui/lib/utils";
import type * as React from "react";

export interface LandingSectionProps {
  readonly children: React.ReactNode;
  readonly className?: string;
  readonly id?: string;
  readonly labelledBy: string;
}

/** One shared gutter and measure, so every landing region keeps the same edges. */
export const LandingSection = ({
  children,
  className,
  id,
  labelledBy,
}: LandingSectionProps) => (
  <section
    aria-labelledby={labelledBy}
    className={cn("w-full scroll-mt-16 px-4 py-8 sm:px-6 sm:py-12", className)}
    id={id}
  >
    <div className="@container mx-auto w-full max-w-6xl">{children}</div>
  </section>
);
