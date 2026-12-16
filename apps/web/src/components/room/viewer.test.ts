import { expect, test } from "bun:test";

import { createJamSession, stands } from "@/sync/jam-session";
import { commit, LEASE_LOST, lab, member, snapshot } from "@/sync/testing";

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

test("a refusal that lands after the stream moved on takes nothing away: the queue stays open, and a player taken back stays held", async () => {
  const world = lab();
  const session = createJamSession({
    isClosed: () => Promise.resolve(false),
    now: () => 9000,
    open: (_request, signal) => world.open(signal),
    wait: world.wait,
  });
  session.subscribe(world.changed);
  const members = [member("a", { provider: "apple_music", role: "host" })];
  const live = (seq: number) =>
    world.until(() => {
      const { status, view } = session.getState();
      return status === "live" && view?.seq === seq ? true : undefined;
    });
  /** What the room grants the host, read off the session as the room reads it. */
  const granted = () => {
    const state = session.getState();
    const me = state.view?.members.find((entry) => entry.id === "a");
    return state.view && me
      ? viewerOf(
          {
            hostMemberId: state.view.hostMemberId,
            leaseLost: state.view.leaseLost,
            live: stands(state),
            member: me,
          },
          links()
        )
      : undefined;
  };
  session.follow({ jamId: "jam", key: "jam fr" });
  const first = await world.nextFeed();
  first.push(snapshot({ members }));
  await live(5);

  // A command leaves; the player goes to another tab and the stream says so;
  // only then does the server's refusal of that command land.
  const refused = session.asking();
  first.push(LEASE_LOST);
  first.push(commit(6, { upsertMembers: members }));
  await live(6);
  refused();
  expect(granted()).toMatchObject({
    canAdd: true,
    canControl: false,
    canEdit: true,
    canInvite: true,
  });

  // The member takes the player back before another late refusal lands.
  const late = session.asking();
  session.takeOver();
  (await world.nextFeed()).push(snapshot({ members, seq: 7 }));
  await live(7);
  late();
  expect(granted()).toMatchObject({
    canAdd: true,
    canControl: true,
    canEdit: true,
    canInvite: true,
  });
  session.follow(null);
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
