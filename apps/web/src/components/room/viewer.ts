import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@unisson/api/routers/index";

import type { ProviderId } from "@/components/app-shell/provider-logo";
import { SERVICES } from "@/components/providers/services";

type Outputs = InferRouterOutputs<AppRouter>;
type Membership = Pick<Outputs["jam"]["get"], "hostMemberId" | "member">;

/** The member's links to the music services. */
export type Links = Outputs["providers"]["status"];

/**
 * Where a member's titles, covers and identifiers come from: one service and,
 * on Apple Music, one storefront.
 */
export interface Catalogue {
  readonly provider: ProviderId;
  /** Empty on the services that have a single catalogue. */
  readonly storefront: string;
}

/** What the room knows about the person looking at it. */
export interface Viewer {
  /** May move and remove tracks. */
  readonly canEdit: boolean;
  /**
   * The catalogue the member searches and adds from; `null` for a spectator,
   * who has no service to listen through.
   */
  readonly catalogue: Catalogue | null;
  readonly isHost: boolean;
}

/**
 * The catalogue the server reads for a member: the service chosen in the jam,
 * as long as its link stands, with its storefront on Apple Music.
 */
const catalogueOf = (provider: ProviderId, links: Links): Catalogue | null => {
  const service = SERVICES.find((entry) => entry.logo === provider);
  if (!(service && links[service.id].linked)) {
    return null;
  }
  if (provider !== "apple_music") {
    return { provider, storefront: "" };
  }
  const { storefront } = links.apple;

  return storefront ? { provider, storefront } : null;
};

/**
 * The one place that says what a member may do to the queue. Adding takes a
 * catalogue to search. Moving and removing take the host, and a catalogue as
 * well: a spectator only reads the queue, even as the host.
 *
 * `undefined` while a member who chose a service waits for their links.
 */
export const viewerOf = (
  { hostMemberId, member }: Membership,
  links: Links | undefined
): Viewer | undefined => {
  const { provider } = member;
  const isKnown = provider === null || links !== undefined;
  const catalogue = provider && links ? catalogueOf(provider, links) : null;
  const isHost = member.id === hostMemberId;

  return isKnown
    ? { canEdit: isHost && catalogue !== null, catalogue, isHost }
    : undefined;
};

/**
 * What a member's links say that the room depends on: which services are
 * linked, and the Apple Music storefront. Two answers that differ here are a
 * change of links.
 */
export const linkFacts = (links: Links): string =>
  [
    ...SERVICES.map((service) => `${service.id}:${links[service.id].linked}`),
    links.apple.storefront ?? "",
  ].join("|");

/**
 * Names a catalogue. Every copy of the queue and of a search is filed under
 * the catalogue it was read for, so a member who changes service or storefront
 * is never handed the previous one's titles, covers or identifiers.
 */
export const scopeOf = (catalogue: Catalogue | null): string =>
  catalogue ? `${catalogue.provider}:${catalogue.storefront}` : "spectator";
