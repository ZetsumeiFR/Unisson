import type { InferRouterOutputs } from "@orpc/server";
import type { AppRouter } from "@unisson/api/routers/index";

import type { ProviderId } from "@/components/app-shell/provider-logo";
import { SERVICES } from "@/components/providers/services";

/** The member's links to the music services. */
export type Links = InferRouterOutputs<AppRouter>["providers"]["status"];

/** What the jam's stream last said of the member who is looking. */
export interface Membership {
  readonly hostMemberId: string | null;
  /** Another stream of the member took over their player. */
  readonly leaseLost: boolean;
  /**
   * Whether that is the server's latest word. It is not while the stream is
   * being asked again, or while something has cast doubt on the viewer.
   */
  readonly live: boolean;
  readonly member: {
    readonly id: string;
    readonly provider: ProviderId | null;
  };
}

/**
 * Where a member's titles, covers and identifiers come from: one service and,
 * on Apple Music, one storefront.
 */
export interface Catalogue {
  readonly provider: ProviderId;
  /** Empty on the services that have a single catalogue. */
  readonly storefront: string;
}

/**
 * What the room knows about the person looking at it. Who they are is read
 * off the stream's last word, which may be a moment old. What they may do
 * right now is granted only while that word is the server's latest.
 */
export interface Viewer {
  /** May search their catalogue and add tracks. */
  readonly canAdd: boolean;
  /** May play, pause, skip and seek. */
  readonly canControl: boolean;
  /** May move and remove tracks. */
  readonly canEdit: boolean;
  /** May replace the jam's invitation. */
  readonly canInvite: boolean;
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
export const catalogueOf = (
  provider: ProviderId | null,
  links: Links
): Catalogue | null => {
  const service = SERVICES.find((entry) => entry.logo === provider);
  if (!(provider && service && links[service.id].linked)) {
    return null;
  }
  if (provider !== "apple_music") {
    return { provider, storefront: "" };
  }
  const { storefront } = links.apple;

  return storefront ? { provider, storefront } : null;
};

/**
 * The one place that says what a member may do in the room, as the server
 * would answer. The invitation takes the host. So does the transport, on the
 * stream that still holds the member's player. Adding takes a catalogue to
 * search. Moving and removing take the host, and a catalogue as well: a
 * spectator only reads the queue, even as the host.
 *
 * `undefined` while a member who chose a service waits for their links.
 */
export const viewerOf = (
  { hostMemberId, leaseLost, live, member }: Membership,
  links: Links | undefined
): Viewer | undefined => {
  if (member.provider !== null && links === undefined) {
    return;
  }
  const catalogue = links ? catalogueOf(member.provider, links) : null;
  const isHost = member.id === hostMemberId;

  return {
    canAdd: live && catalogue !== null,
    canControl: live && isHost && !leaseLost,
    canEdit: live && isHost && catalogue !== null,
    canInvite: live && isHost,
    catalogue,
    isHost,
  };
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
 * Names a catalogue. Every answer to a search is filed under the catalogue it
 * was asked of, so a member who changes service or storefront is never handed
 * the previous one's titles, covers or identifiers.
 */
export const scopeOf = (catalogue: Catalogue | null): string =>
  catalogue ? `${catalogue.provider}:${catalogue.storefront}` : "spectator";
