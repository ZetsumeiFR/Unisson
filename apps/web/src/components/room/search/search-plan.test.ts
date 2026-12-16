import { expect, test } from "bun:test";
import { ORPCError } from "@orpc/client";
import { QueryClient } from "@tanstack/react-query";

import type { Catalogue, Viewer } from "@/components/room/viewer";
import { ViewerMoved } from "@/components/room/viewer-checks";

import type { SearchRequest } from "./search-plan";
import {
  searchKey,
  searchPlan,
  searchQuery,
  searchRequest,
  termOf,
} from "./search-plan";

const SPOTIFY: Catalogue = { provider: "spotify", storefront: "" };
const YOUTUBE: Catalogue = { provider: "youtube_music", storefront: "" };
const APPLE_FR: Catalogue = { provider: "apple_music", storefront: "fr" };
const APPLE_US: Catalogue = { provider: "apple_music", storefront: "us" };

const viewer = (
  catalogue: Catalogue | null,
  canAdd = catalogue !== null
): Viewer => ({
  canAdd,
  canControl: false,
  canEdit: false,
  canInvite: false,
  catalogue,
  isHost: false,
});

/** A server that reads the member's catalogue as `reads`, whatever it is asked for. */
const server = (reads: Catalogue) => {
  const asked: SearchRequest[] = [];

  return {
    ask: (request: SearchRequest) => {
      asked.push(request);
      const { provider, storefront } = request.expect;
      if (provider !== reads.provider || storefront !== reads.storefront) {
        return Promise.reject(new ORPCError("CONFLICT"));
      }
      return Promise.resolve([
        { id: `${reads.provider}:${reads.storefront}`, provider },
      ]);
    },
    asked,
  };
};

test("words are sent as they are typed only while the stream holds the member on Spotify or Apple Music", () => {
  // An unknown viewer, a stream being asked again, a spectator: no search.
  expect(searchPlan(undefined)).toBeNull();
  expect(searchPlan(viewer(SPOTIFY, false))).toBeNull();
  expect(searchPlan(viewer(null))).toBeNull();
  expect(searchPlan(viewer(SPOTIFY))).toEqual({
    catalogue: SPOTIFY,
    mode: "as-typed",
  });
  expect(searchPlan(viewer(APPLE_FR))).toEqual({
    catalogue: APPLE_FR,
    mode: "as-typed",
  });
  expect(searchPlan(viewer(YOUTUBE))).toEqual({
    catalogue: YOUTUBE,
    mode: "on-demand",
  });
});

test("on YouTube Music, typing alone asks nothing: only submitted words go out", () => {
  const typing = { paused: "testing 987", submitted: "" };
  expect(termOf("as-typed", typing)).toBe("testing 987");
  expect(termOf("on-demand", typing)).toBe("");
  const youtube = server(YOUTUBE);
  const whileTyping = searchQuery({
    ask: youtube.ask,
    jamId: "jam",
    plan: { catalogue: YOUTUBE, mode: "on-demand" },
    term: termOf("on-demand", typing),
    watch: () => () => new ViewerMoved(),
  });
  expect(whileTyping.enabled).toBe(false);
  expect(
    termOf("on-demand", { paused: "testing 987", submitted: "testing 987" })
  ).toBe("testing 987");
});

test("a search names the catalogue its words are meant for", () => {
  expect(searchRequest("jam", SPOTIFY, "daft")).toEqual({
    expect: { provider: "spotify", storefront: "" },
    jamId: "jam",
    q: "daft",
  });
  expect(searchRequest("jam", APPLE_FR, "country").expect).toEqual({
    provider: "apple_music",
    storefront: "fr",
  });
});

test("words typed for Spotify after the member moved to YouTube Music are refused, and nothing is shown for them", async () => {
  const queryClient = new QueryClient();
  const youtube = server(YOUTUBE);
  let rereads = 0;
  const typed = searchQuery({
    ask: youtube.ask,
    jamId: "jam",
    plan: { catalogue: SPOTIFY, mode: "as-typed" },
    term: "testing 987",
    watch: () => () => {
      rereads += 1;
      return new ViewerMoved();
    },
  });
  await expect(queryClient.fetchQuery(typed)).rejects.toBeInstanceOf(
    ViewerMoved
  );
  // The room reads the member again, and the search is not sent a second time.
  expect(rereads).toBe(1);
  expect(youtube.asked).toHaveLength(1);
  expect(
    queryClient.getQueryData(searchKey("jam", SPOTIFY, "testing 987"))
  ).toBeUndefined();
});

test("an answer is filed under the storefront the server searched, and none read for another is ever kept", async () => {
  const queryClient = new QueryClient();
  // The member's storefront is the United States now, whatever this tab last read.
  const us = server(APPLE_US);
  const query = (catalogue: Catalogue) =>
    searchQuery({
      ask: us.ask,
      jamId: "jam",
      plan: { catalogue, mode: "as-typed" },
      term: "country",
      watch: () => () => new ViewerMoved(),
    });

  await expect(queryClient.fetchQuery(query(APPLE_FR))).rejects.toBeInstanceOf(
    ViewerMoved
  );
  expect(
    queryClient.getQueryData(searchKey("jam", APPLE_FR, "country"))
  ).toBeUndefined();

  expect(await queryClient.fetchQuery(query(APPLE_US))).toEqual([
    { id: "apple_music:us", provider: "apple_music" },
  ]);
  expect(
    queryClient.getQueryData(searchKey("jam", APPLE_US, "country"))
  ).toHaveLength(1);
  // Back on France later, within the time an answer stays fresh: nothing of
  // the United States is there to show.
  expect(
    queryClient.getQueryData(searchKey("jam", APPLE_FR, "country"))
  ).toBeUndefined();
  expect(us.asked.map((request) => request.expect.storefront)).toEqual([
    "fr",
    "us",
  ]);
});

test("an answer from another service than the one asked means the member moved", async () => {
  const queryClient = new QueryClient();
  const stray = searchQuery({
    ask: () => Promise.resolve([{ id: "video", provider: "youtube_music" }]),
    jamId: "jam",
    plan: { catalogue: SPOTIFY, mode: "as-typed" },
    term: "nothing",
    watch: () => () => new ViewerMoved(),
  });
  await expect(queryClient.fetchQuery(stray)).rejects.toBeInstanceOf(
    ViewerMoved
  );
  expect(
    queryClient.getQueryData(searchKey("jam", SPOTIFY, "nothing"))
  ).toBeUndefined();
});
