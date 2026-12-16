import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@unisson/ui/components/empty";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { IconStack } from "@/components/reui/icon-stack";

export interface ListEmptyProps {
  /** The one action that fills the list, for a viewer who may take it. */
  readonly action?: ReactNode;
  readonly children: string;
  readonly icon: LucideIcon;
  readonly title: string;
}

/** A list with nothing in it yet, inside its panel. */
export const ListEmpty = ({
  action,
  children,
  icon: Icon,
  title,
}: ListEmptyProps) => (
  <Empty className="gap-7 border-0 px-0 py-8 md:px-0 md:py-12">
    <EmptyHeader className="max-w-md gap-4">
      <EmptyMedia className="mb-0">
        <IconStack aria-hidden="true" className="h-24 w-22">
          <Icon className="size-5" />
        </IconStack>
      </EmptyMedia>

      <div className="flex flex-col items-center gap-2">
        <EmptyTitle className="text-2xl font-semibold tracking-tight">
          {title}
        </EmptyTitle>
        <EmptyDescription className="max-w-100 text-sm/relaxed">
          {children}
        </EmptyDescription>
      </div>
    </EmptyHeader>

    {action ? (
      <EmptyContent className="max-w-none gap-0">
        <div className="flex w-full flex-wrap items-center justify-center gap-2">
          {action}
        </div>
      </EmptyContent>
    ) : null}
  </Empty>
);
