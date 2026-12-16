import type { ReactNode } from "react";

import { ProviderLogoTile } from "@/components/app-shell/provider-logo";
import type { Service } from "@/components/providers/services";
import type { BadgeProps } from "@/components/reui/badge";
import { Badge } from "@/components/reui/badge";
import { Frame, FrameFooter, FramePanel } from "@/components/reui/frame";

/**
 * What the server holds for one service: nothing, a link that works, a link
 * whose service refuses to play, or a link the service has ended.
 */
export type LinkState = "blocked" | "broken" | "linked" | "unlinked";

const STATE_BADGES: Record<
  LinkState,
  { readonly label: string; readonly variant: BadgeProps["variant"] }
> = {
  blocked: { label: "Lecture bloquée", variant: "destructive-light" },
  broken: { label: "À relier", variant: "destructive-light" },
  linked: { label: "Lié", variant: "success-light" },
  unlinked: { label: "Non lié", variant: "invert-light" },
};

export interface ServiceCardProps {
  /** The card's actions, the main one first. */
  readonly children: ReactNode;
  readonly description: ReactNode;
  /** What went wrong with the link, once something has. */
  readonly notice?: ReactNode;
  readonly service: Service;
  readonly state: LinkState;
}

export const ServiceCard = ({
  children,
  description,
  notice,
  service,
  state,
}: ServiceCardProps) => {
  const badge = STATE_BADGES[state];

  return (
    <Frame spacing="default">
      <FramePanel className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          {/* The heading below already names the service. */}
          <span aria-hidden="true" className="flex shrink-0">
            <ProviderLogoTile provider={service.logo} />
          </span>
          <span aria-live="polite" className="flex min-w-0">
            <Badge variant={badge.variant}>{badge.label}</Badge>
          </span>
        </div>
        <div className="flex flex-col gap-0.5">
          <h3 className="text-foreground text-sm font-semibold tracking-tight">
            {service.name}
          </h3>
          <div className="text-muted-foreground text-sm text-pretty">
            {description}
          </div>
        </div>
        {notice}
      </FramePanel>
      <FrameFooter className="flex-row flex-wrap items-center justify-between">
        {children}
      </FrameFooter>
    </Frame>
  );
};
