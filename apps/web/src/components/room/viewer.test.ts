import { expect, test } from "bun:test";

import type { Links, Membership } from "./viewer";
import { catalogueOf, linkFacts, viewerOf } from "./viewer";

const link = (linked: boolean) => ({
  displayName: null,
  enabled: true,
  errorCode: null,
  linked,
  status: linked ? ("linked" as const) : null,
});

const links = (over: Partial<Links> = {}): Links => ({
  apple: { ...link(true), storefront: "fr" },
  spotify: link(true),
  youtube: link(false),
  ...over,
});

const host = (over: Partial<Membership> = {}): Membership => ({
  hostMemberId: "a",
  leaseLost: false,
  live: true,
  member: { id: "a", provider: "apple_music" },
  ...over,
});

test("a host on the stream that holds their player may do everything", () => {
  expect(viewerOf(host(), links())).toEqual({
    canAdd: true,
    canControl: true,
    canEdit: true,
    canInvite: true,
    catalogue: { provider: "apple_music", storefront: "fr" },
    isHost: true,
  });
});

test("a host who lost the player to another tab keeps the queue and loses the transport", () => {
  expect(viewerOf(host({ leaseLost: true }), links())).toMatchObject({
    canAdd: true,
    canControl: false,
    canEdit: true,
    canInvite: true,
    isHost: true,
  });
});

test("nothing is granted while the stream is not the server's latest word", () => {
  expect(viewerOf(host({ live: false }), links())).toMatchObject({
    canAdd: false,
    canControl: false,
    canEdit: false,
    canInvite: false,
    isHost: true,
  });
});

test("a guest has no transport, and a spectator nothing to add or edit, even as the host", () => {
  expect(viewerOf(host({ hostMemberId: "b" }), links())).toMatchObject({
    canAdd: true,
    canControl: false,
    canEdit: false,
    canInvite: false,
    isHost: false,
  });
  const spectator = host({ member: { id: "a", provider: null } });
  expect(viewerOf(spectator, links())).toMatchObject({
    canAdd: false,
    canControl: true,
    canEdit: false,
    catalogue: null,
  });
  // A spectator is known without their links; a listener is not.
  expect(viewerOf(spectator, undefined)?.catalogue).toBeNull();
  expect(viewerOf(host(), undefined)).toBeUndefined();
});

test("a catalogue needs its link and, on Apple Music, its storefront", () => {
  expect(catalogueOf("spotify", links())).toEqual({
    provider: "spotify",
    storefront: "",
  });
  expect(catalogueOf("spotify", links({ spotify: link(false) }))).toBeNull();
  expect(catalogueOf("youtube_music", links())).toBeNull();
  expect(
    catalogueOf(
      "apple_music",
      links({ apple: { ...link(true), storefront: null } })
    )
  ).toBeNull();
  expect(catalogueOf(null, links())).toBeNull();
});

test("links that differ in a storefront or in what is linked are a change of links; a name is not", () => {
  const before = linkFacts(links());
  expect(
    linkFacts(links({ apple: { ...link(true), storefront: "us" } }))
  ).not.toBe(before);
  expect(linkFacts(links({ youtube: link(true) }))).not.toBe(before);
  expect(
    linkFacts(links({ spotify: { ...link(true), displayName: "Aya" } }))
  ).toBe(before);
});
