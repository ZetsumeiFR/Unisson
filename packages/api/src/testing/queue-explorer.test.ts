import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import { createRouterClient } from "@orpc/server";
import { joinJam } from "../jam/jam-store";
import { changeQueue } from "../jam/queue-store";
import type { Need } from "../jam/track-identity";
import type { Resolver } from "../jam/track-resolver";
import { createResolver } from "../jam/track-resolver";
import { createBudgetedYouTube } from "../jam/youtube-quota";
import { createAppleCatalog } from "../providers/apple-catalog";
import { createSpotifyCatalog } from "../providers/spotify-catalog";
import { createAppRouter } from "../routers";
import { testContext } from "./context";
import { closeTestDb, createTestDb, truncateAll } from "./db";

// Bound: two evidence arrivals, one membership/queue transition and at
// most one Pacific midnight. Both orders are explored; the transition
// occurs while the other catalogue's request is in flight.
const slots = {
  spotify: { provider: "spotify", storefront: "" },
  fr: { provider: "apple_music", storefront: "fr" },
  us: { provider: "apple_music", storefront: "us" },
  youtube_music: { provider: "youtube_music", storefront: "" },
} as const satisfies Record<string, Need>;
type Slot = keyof typeof slots;
const catalogues = ["spotify", "fr", "us", "youtube_music"] as const;
const evidence = [
  "declared",
  "exact",
  "inferred",
  "text",
  "unavailable",
  503,
  403,
  429,
] as const;
type Evidence = (typeof evidence)[number];
const actions = ["join", "leave", "last leaves", "remove"] as const;
type Action = (typeof actions)[number];
interface Trace {
  action: Action;
  crossing: boolean;
  focusFirst: boolean;
  room: "a" | "b";
}

const traces: Trace[] = [];
for (const action of actions) {
  for (const room of ["a", "b"] as const) {
    for (const crossing of [false, true]) {
      for (const focusFirst of [false, true]) {
        traces.push({ action, crossing, focusFirst, room });
      }
    }
  }
}

const programs = catalogues.flatMap((slot) =>
  evidence
    .filter(
      (kind) =>
        slot !== "youtube_music" || (kind !== "declared" && kind !== "exact")
    )
    .map((kind) => ({ slot, kind }))
);
type Program = (typeof programs)[number];
const midnight = Date.parse("2026-07-02T07:00:00Z");
const keyPair = await crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);
const apple = createAppleCatalog({
  teamId: "TEAM",
  keyId: "KEY",
  privateKeyBase64: Buffer.from(
    await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)
  ).toString("base64"),
});
const spotify = createSpotifyCatalog({
  SPOTIFY_ACCOUNTS_BASE_URL: "https://accounts.test",
  SPOTIFY_API_BASE_URL: "https://api.test",
  SPOTIFY_CLIENT_ID: "id",
  SPOTIFY_CLIENT_SECRET: "secret",
  SPOTIFY_MARKET: "FR",
});
let db: Awaited<ReturnType<typeof createTestDb>>;
let serve: (url: URL) => Promise<Response>;
let failures = 0;

beforeAll(async () => {
  db = await createTestDb();
  await truncateAll(db);
  await db.$client.query(`
    INSERT INTO "user" (id, name, email)
      SELECT id, id, id || '@example.test' FROM unnest(ARRAY['host','spotify','fr','us','youtube_music','second']) AS id;
    INSERT INTO provider_link (id,user_id,provider,status,apple_storefront) VALUES
      ('host','host','spotify','linked',null),
      ('spotify','spotify','spotify','linked',null),
      ('fr','fr','apple_music','linked','fr'),('us','us','apple_music','linked','us'),
      ('youtube_music','youtube_music','youtube_music','linked',null),
      ('second','second','youtube_music','linked',null);
    INSERT INTO jam (id,name,invite_code,host_member_id)
      VALUES ('a','A','A','a-host'),('b','B','B','b-host');
    INSERT INTO jam_playback (jam_id,epoch) VALUES ('a','A'),('b','B');
    INSERT INTO jam_member (id,jam_id,user_id,provider,join_ordinal,role)
      SELECT j.id || '-' || u.id, j.id, u.id, p.provider,
        row_number() OVER (PARTITION BY j.id ORDER BY u.id),
        CASE WHEN u.id='host' THEN 'host' ELSE 'member' END::member_role
      FROM jam j CROSS JOIN "user" u LEFT JOIN provider_link p ON p.user_id=u.id;
    INSERT INTO "user" (id, name, email) VALUES ('picker','Picker','picker@example.test');
    INSERT INTO provider_link(id,user_id,provider,status) VALUES ('picker','picker','youtube_music','linked');
    INSERT INTO jam(id,name,invite_code,host_member_id) VALUES ('picker','Catalogue','P','picker');
    INSERT INTO jam_member(id,jam_id,user_id,provider,join_ordinal,role)
      VALUES ('picker','picker','picker','youtube_music',1,'host');
  `);
  const respond = (input: Parameters<typeof fetch>[0]) =>
    serve(new URL(input instanceof Request ? input.url : input.toString()));
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: fetch.preconnect })
  );
  const report = console.error;
  spyOn(console, "error").mockImplementation((message, ...rest) => {
    if (message === "Track matching failed") {
      failures += 1;
    } else {
      report(message, ...rest);
    }
  });
});

afterAll(async () => {
  mock.restore();
  if (db) {
    await truncateAll(db);
    await closeTestDb(db);
  }
});

// Reset only the fixture rows in the guarded test database, in one round trip.
// The sentinel is an independent, playable text result, not a source alias.
const reset = async ({ slot, kind }: Program, { action, room }: Trace) => {
  const origin =
    slot === "youtube_music" && kind !== "inferred"
      ? "spotify"
      : "youtube_music";
  const sentinel = slot === "fr" || slot === "us" ? "spotify" : "us";
  const other = slots[sentinel];
  const code = kind === "inferred" ? "NULL" : "'ISRC1'";
  await db.$client.query(`
    DELETE FROM queue_item;
    DELETE FROM track;
    DELETE FROM api_quota_usage;
    UPDATE jam_playback SET queue_version=1;
    UPDATE jam_member SET left_at=CASE
      WHEN user_id='second' AND '${action}' <> 'leave' THEN now()
      WHEN user_id='youtube_music' AND '${action}' = 'join' THEN now()
      ELSE NULL END;
    INSERT INTO track(id,isrc,title,artist,duration_ms,source_provider,source_id)
      VALUES ('root',${code},'Song','Aya',123000,'${origin}','base');
    INSERT INTO track_source(id,track_id,provider,provider_track_id,evidence,title,artist,duration_ms)
      VALUES ('origin','root','${origin}','base','inferred','Song','Aya',123000);
    INSERT INTO track_provider_match
      (id,track_id,provider,storefront,provider_track_id,status,method,title,artist,provider_duration_ms)
      VALUES ('origin','root','${origin}','','base','matched','source','Song','Aya',123000),
        ('sentinel','root','${other.provider}','${other.storefront}','local','matched','search','Song','Aya',123000);
    INSERT INTO queue_item(id,jam_id,track_id,track_source_id,position,canonical_duration_ms)
      SELECT id,id,'root','origin',0,123000 FROM jam WHERE id='a' OR id='${room}';
  `);
  failures = 0;
  return { origin, sentinel };
};

const transition = async ({ action, room }: Trace) => {
  if (action === "remove") {
    await changeQueue(db, room, "host", {
      kind: "remove",
      itemId: room,
      qv: 1,
    });
  } else if (action === "join") {
    await joinJam(db, "youtube_music", room.toUpperCase(), "youtube_music");
  } else {
    await testContext({ db }).runtime.leave(
      room,
      action === "leave" ? "second" : "youtube_music"
    );
  }
};

const song = (slot: Slot, isrc: string | null) => ({
  id: slot,
  attributes: {
    name: "Song",
    artistName: "Aya",
    durationInMillis: 123_000,
    isrc,
  },
});
const catalogueReply = (
  slot: Slot,
  kind: Evidence,
  exact: boolean,
  code: string | null = "ISRC1"
) => {
  if (typeof kind === "number") {
    const reason = kind === 429 ? "quotaExceeded" : "forbidden";
    return Response.json({ error: { errors: [{ reason }] } }, { status: kind });
  }
  const hit = kind !== "unavailable" && (!exact || kind === "exact");
  const isrc = kind === "text" ? null : code;
  if (slot === "youtube_music") {
    return Response.json({ items: hit ? [{ id: { videoId: "base" } }] : [] });
  }
  if (slot === "spotify") {
    const track = {
      id: slot,
      name: "Song",
      artists: [{ name: "Aya" }],
      album: { images: [] },
      duration_ms: 123_000,
      external_ids: { isrc },
    };
    if (kind === "declared") {
      return Response.json(track);
    }
    return Response.json({ tracks: { items: hit ? [track] : [] } });
  }
  const data = hit ? [song(slot, isrc)] : [];
  return Response.json(
    exact || kind === "declared" ? { data } : { results: { songs: { data } } }
  );
};

const route = (url: URL): Slot => {
  if (url.pathname.startsWith("/youtube/")) {
    return "youtube_music";
  }
  if (url.pathname.startsWith("/v1/catalog/")) {
    return url.pathname.startsWith("/v1/catalog/us/") ? "us" : "fr";
  }
  return "spotify";
};

interface State {
  audience: string[];
  bindings: string[];
  codes: string[];
  occurrences: string[];
  proofs: string[];
  usage: string[];
}

// Reads use the pool, never the writer's transaction. In particular, a
// callback before COMMIT cannot see the state the batch is about to expose.
const readState = async () => {
  const { rows } = await db.$client.query<State>(`
    SELECT
      ARRAY(SELECT DISTINCT jam_id FROM queue_item WHERE state IN ('current','upcoming') ORDER BY 1) audience,
      ARRAY(SELECT concat(coalesce(nullif(storefront,''),provider::text),':',method,':',
        coalesce(provider_track_id,'-')) FROM track_provider_match ORDER BY 1) bindings,
      ARRAY(SELECT concat(id,':',isrc) FROM track ORDER BY 1) codes,
      ARRAY(SELECT concat(jam_id,':',track_id,':',state,':',canonical_duration_ms) FROM queue_item ORDER BY 1) occurrences,
      ARRAY(SELECT concat(coalesce(nullif(storefront,''),provider::text),':',provider_track_id,':',evidence,':',track_id)
        FROM track_source ORDER BY 1) proofs,
      ARRAY(SELECT concat(day,':',key,':',count) FROM api_quota_usage ORDER BY 1) usage
  `);
  const [state] = rows;
  if (!state) {
    throw new Error("Missing explorer state");
  }
  return state;
};

const peerFor = ({ slot, kind }: Program): Program => ({
  slot: slot === "fr" ? "us" : "fr",
  kind:
    kind === "declared" || kind === "exact" || kind === "inferred"
      ? "text"
      : "exact",
});

const sourceArrival = ({ slot, kind }: Program) =>
  kind === "declared" || (slot === "youtube_music" && kind === "inferred");

const newRun = (program: Program, trace: Trace) => {
  const peer = peerFor(program);
  let time = midnight - 1;
  let transitioned = false;
  const now = () => time;
  const dispatches: number[] = [];
  const events: { jam: string; recording: string; state: State }[] = [];
  const resolver = createResolver({
    now,
    catalogs: { apple, spotify, youtube: createBudgetedYouTube("key", now) },
    onMatchesResolved: async (jam, recording) => {
      events.push({ jam, recording, state: await readState() });
    },
  });
  serve = async (url) => {
    if (url.pathname === "/api/token") {
      return Response.json({ access_token: "app", expires_in: 3600 });
    }
    if (url.pathname === "/youtube/v3/videos") {
      return Response.json({
        items: [
          {
            id: "base",
            snippet: { title: "Song", channelTitle: "Aya" },
            contentDetails: { duration: "PT123S" },
          },
        ],
      });
    }
    const slot = route(url);
    if (slot === peer.slot && !transitioned) {
      transitioned = true;
      if (trace.crossing) {
        time = midnight;
      }
      await transition(trace);
    }
    if (slot === "youtube_music") {
      dispatches.push(time);
    }
    const exact =
      url.searchParams.has("filter[isrc]") ||
      url.searchParams.get("q")?.startsWith("isrc:");
    const result = slot === peer.slot ? peer.kind : program.kind;
    if (slot === "youtube_music" && dispatches.length > 1 && result === 429) {
      return catalogueReply(slot, "text", false);
    }
    return catalogueReply(slot, result, !!exact);
  };
  return {
    resolver,
    events,
    dispatches,
    peer,
    didTransition: () => transitioned,
  };
};

const selectVideo = (resolver: Resolver) =>
  createRouterClient(createAppRouter(resolver).router, {
    context: testContext({ db, userId: "picker" }),
  }).catalog.search({ jamId: "picker", q: "select video" });

const observeSource = async (resolver: Resolver, slot: Slot) => {
  const need = slots[slot];
  if (slot === "youtube_music") {
    await selectVideo(resolver);
  }
  const save = await resolver.resolveTrack(
    need,
    slot === "youtube_music" ? "base" : slot
  );
  await db.transaction(save);
};

const explore = async (program: Program, trace: Trace) => {
  const fixture = await reset(program, trace);
  const { resolver, events, dispatches, peer, didTransition } = newRun(
    program,
    trace
  );
  const expectedEvents: typeof events = [];
  let state = await readState();
  const batch = async (room: string, requests: Program[]) => {
    const before = state;
    await resolver.ensureMatches(
      db,
      room,
      "root",
      requests.map(({ slot }) => slots[slot])
    );
    state = await readState();
    if (
      !(
        isDeepStrictEqual(before.bindings, state.bindings) &&
        isDeepStrictEqual(before.codes, state.codes)
      )
    ) {
      for (const jam of state.audience) {
        expectedEvents.push({ jam, recording: "root", state });
      }
    }
  };
  const order = trace.focusFirst ? [program, peer] : [peer, program];
  if (trace.room === "a" && !sourceArrival(program)) {
    await batch("a", order);
  } else {
    const next = async (index: number): Promise<void> => {
      const step = order[index];
      if (!step) {
        return;
      }
      if (sourceArrival(step)) {
        await observeSource(resolver, step.slot);
        state = await readState();
      } else {
        await batch(step === peer ? "a" : trace.room, [step]);
      }
      await next(index + 1);
    };
    await next(0);
  }
  // Fresh demand must be able to use today's budget, even if yesterday's
  // quota denial or an absent listener prevented the first attempt.
  if (
    program.slot === "youtube_music" &&
    trace.focusFirst &&
    !sourceArrival(program) &&
    (trace.action === "join" || program.kind === 429)
  ) {
    await batch(trace.room, [program]);
  }
  const byJam = (a: (typeof events)[number], b: (typeof events)[number]) =>
    a.jam.localeCompare(b.jam);
  return {
    actual: {
      ...state,
      events: events.sort(byJam),
      dispatches,
      failures,
      transitioned: didTransition(),
    },
    expectedEvents: expectedEvents.sort(byJam),
    fixture,
  };
};

const expectedVideo = (kind: Evidence, trace: Trace) => {
  const after = trace.action === "join" || trace.action === "leave";
  const eligible = trace.focusFirst ? trace.action !== "join" : after;
  const early = trace.focusFirst && eligible;
  const retry = kind === 429 && early && after && trace.crossing;
  const first = early || !trace.crossing ? midnight - 1 : midnight;
  const dispatches: number[] = [];
  const usage: string[] = [];
  if (kind === "inferred") {
    const day =
      trace.crossing && !trace.focusFirst ? "2026-07-02" : "2026-07-01";
    return {
      dispatches: [
        trace.crossing && !trace.focusFirst ? midnight : midnight - 1,
      ],
      usage: [`${day}:youtube:search:1`, `${day}:youtube:search:picker:1`],
      attempted: true,
      retry: false,
    };
  }
  const attempted = eligible || trace.action === "join";
  if (attempted) {
    dispatches.push(first);
    if (kind !== 403) {
      usage.push(
        `${first === midnight ? "2026-07-02" : "2026-07-01"}:youtube:match:1`
      );
    }
  }
  if (retry) {
    dispatches.push(midnight);
    usage.push("2026-07-02:youtube:match:1");
  }
  return { dispatches, usage, attempted, retry };
};

const predictedBinding = ({ kind, slot }: Program): string[] => {
  if (kind === "declared") {
    return [`${slot}:source:${slot}`];
  }
  if (kind === "exact") {
    return [`${slot}:isrc:${slot}`];
  }
  if (kind === "unavailable" || (slot === "youtube_music" && kind === 429)) {
    return [`${slot}:search:-`];
  }
  if (typeof kind === "number" || sourceArrival({ kind, slot })) {
    return [];
  }
  return [`${slot}:search:${slot === "youtube_music" ? "base" : slot}`];
};

const predict = (
  program: Program,
  trace: Trace,
  { fixture, expectedEvents }: Awaited<ReturnType<typeof explore>>
) => {
  const peer = peerFor(program);
  const video =
    program.slot === "youtube_music"
      ? expectedVideo(program.kind, trace)
      : { dispatches: [], usage: [], attempted: true, retry: false };
  const rooms = trace.room === "a" ? ["a"] : ["a", "b"];
  const removed = (id: string) =>
    trace.action === "remove" && id === trace.room;
  const proofs = [`${fixture.origin}:base:inferred:root`];
  for (const { slot, kind } of [program, peer]) {
    if (kind === "exact" || kind === "declared") {
      proofs.push(`${slot}:${slot}:${kind}:root`);
    }
  }
  const focus = video.retry ? { ...program, kind: "text" as const } : program;
  const quotaDenial = program.kind === 429 && program.slot === "youtube_music";
  const providerFailed =
    video.attempted && typeof program.kind === "number" && !quotaDenial;
  return {
    audience: rooms.filter((id) => !removed(id)),
    codes: ["root:ISRC1"],
    occurrences: rooms.map(
      (id) => `${id}:root:${removed(id) ? "removed" : "upcoming"}:123000`
    ),
    bindings: [
      `${fixture.origin}:source:base`,
      `${fixture.sentinel}:search:local`,
      ...predictedBinding(peer),
      ...(video.attempted ? predictedBinding(focus) : []),
    ].sort(),
    proofs: proofs.sort(),
    usage: video.usage,
    dispatches: video.dispatches,
    events: expectedEvents,
    failures: Number(providerFailed),
    transitioned: true,
  };
};

for (const program of programs) {
  test(`I1–I4: ${program.slot} ${program.kind} × ${traces.length} schedules`, async () => {
    const visit = async (index: number): Promise<number> => {
      const trace = traces[index];
      if (!trace) {
        return index;
      }
      const result = await explore(program, trace);
      expect({ trace, ...result.actual }).toEqual({
        trace,
        ...predict(program, trace, result),
      });
      return visit(index + 1);
    };
    expect(await visit(0)).toBe(32);
  });
}

test.each(["absent", "negative", "exact"])(
  "I1/I2: recovering a code into another jam preserves the best independent storefront (%s destination)",
  async (destination) => {
    const program = { slot: "spotify", kind: "inferred" } as const;
    const trace = {
      room: "b",
      action: "leave",
      focusFirst: true,
      crossing: false,
    } as const;
    await reset(program, trace);
    await db.$client.query(`
      INSERT INTO track(id,isrc,title,artist,duration_ms,source_provider,source_id)
        VALUES ('target','ISRC1','Song','Aya',124000,'apple_music','fr');
      INSERT INTO track_source(id,track_id,provider,provider_track_id,storefront,evidence,title,artist,duration_ms)
        VALUES ('target','target','apple_music','fr','fr','declared','Song','Aya',124000);
      INSERT INTO track_provider_match(id,track_id,provider,storefront,provider_track_id,status,method)
        VALUES ('target','target','apple_music','fr','fr','matched','source');
      UPDATE queue_item SET track_id='target',track_source_id='target' WHERE id='b';
    `);
    if (destination === "negative") {
      await db.$client.query(`
        INSERT INTO track_provider_match(id,track_id,provider,storefront,status,method)
          VALUES ('us','target','apple_music','us','unavailable','search')
      `);
    }
    if (destination === "exact") {
      await db.$client.query(`
        INSERT INTO track_source(id,track_id,provider,provider_track_id,storefront,evidence,title,artist,duration_ms)
          VALUES ('us','target','apple_music','american','us','exact','Song','Aya',123000);
        INSERT INTO track_provider_match(id,track_id,provider,storefront,provider_track_id,status,method)
          VALUES ('us','target','apple_music','us','american','matched','isrc')
      `);
    }
    const { resolver, events } = newRun(program, trace);
    await resolver.ensureMatches(db, "a", "root", [slots.spotify]);
    const state = await readState();
    expect(state.codes).toEqual(["target:ISRC1"]);
    expect(state.occurrences).toEqual([
      "a:target:upcoming:123000",
      "b:target:upcoming:123000",
    ]);
    expect(state.bindings).toEqual([
      "fr:source:fr",
      "spotify:search:spotify",
      destination === "exact" ? "us:isrc:american" : "us:search:local",
      "youtube_music:source:base",
    ]);
    expect(events.map(({ jam }) => jam).sort()).toEqual(["a", "b"]);
  }
);

// All 3! delivery orders for one ID. The exact lookup is really in flight
// while the two GET responses are prepared. The original, exact target and
// declared target each have an independent anchor which must survive.
const arrivals = ["exact", "declared", "missing"] as const;
const permutations = arrivals.flatMap((first) =>
  arrivals
    .filter((second) => second !== first)
    .map((second) => [
      first,
      second,
      ...arrivals.filter((last) => last !== first && last !== second),
    ])
);
const identityCases = permutations.flatMap((order) =>
  (["a", "b"] as const).flatMap((room) =>
    [false, true].map((crossing) => ({ order, room, crossing }))
  )
);

const challenge = async (
  slot: Slot,
  { room, order, crossing }: (typeof identityCases)[number]
) => {
  const need = slots[slot];
  await reset(
    { slot, kind: "declared" },
    { room, action: "leave", focusFirst: true, crossing }
  );
  await db.$client.query(`
    INSERT INTO track(id,isrc,title,artist,duration_ms,source_provider,source_id) VALUES
      ('exact','ISRC2','Song','Aya',123000,'youtube_music','two'),
      ('declared','ISRC3','Song','Aya',123000,'youtube_music','three');
    INSERT INTO track_source(id,track_id,provider,provider_track_id,storefront,evidence,title,artist,duration_ms) VALUES
      ('two','exact','youtube_music','two','','inferred','Song','Aya',123000),
      ('three','declared','youtube_music','three','','inferred','Song','Aya',123000),
      ('subject','root','${need.provider}','${slot}','${need.storefront}','inferred','Song','Aya',123000);
    INSERT INTO queue_item(id,jam_id,track_id,track_source_id,position,canonical_duration_ms)
      VALUES ('subject','${room}','root','subject',1,122000);
  `);
  let time = midnight - 1;
  const resolver = createResolver({
    now: () => time,
    catalogs: { apple, spotify },
  });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let code: string | null = null;
  serve = async (url) => {
    if (url.pathname === "/api/token") {
      return Response.json({ access_token: "app", expires_in: 3600 });
    }
    if (
      url.searchParams.has("filter[isrc]") ||
      url.searchParams.get("q") === "isrc:ISRC2"
    ) {
      started.resolve();
      await release.promise;
      return catalogueReply(slot, "exact", true, "ISRC2");
    }
    return catalogueReply(slot, "declared", false, code);
  };
  const exact = resolver.ensureMatches(db, "a", "exact", [need]);
  const states: State[] = [];
  try {
    await started.promise;
    const missing = await resolver.resolveTrack(need, slot);
    code = "ISRC3";
    const declared = await resolver.resolveTrack(need, slot);
    const deliver = async (index: number): Promise<void> => {
      const step = order[index];
      if (!step) {
        return;
      }
      if (step === "exact") {
        release.resolve();
        await exact;
      } else {
        await db.transaction(step === "declared" ? declared : missing);
      }
      states.push(await readState());
      if (crossing) {
        time = midnight;
      }
      await deliver(index + 1);
    };
    await deliver(0);
  } finally {
    release.resolve();
    await exact;
  }
  return states;
};

test.each(["spotify", "fr", "us"] as const)(
  "I1/I2: %s same-ID evidence permutations × 24 schedules",
  async (slot) => {
    const visit = async (index: number): Promise<number> => {
      const scenario = identityCases[index];
      if (!scenario) {
        return index;
      }
      const states = await challenge(slot, scenario);
      let strength = "inferred";
      let target = "root";
      for (const [step, state] of states.entries()) {
        const arrival = scenario.order[step];
        if (
          arrival === "declared" ||
          (arrival === "exact" && strength === "inferred")
        ) {
          target = arrival;
          strength = arrival;
        }
        expect(state.codes).toEqual([
          "declared:ISRC3",
          "exact:ISRC2",
          "root:ISRC1",
        ]);
        expect(state.proofs).toContain(`${slot}:${slot}:${strength}:${target}`);
        expect(state.occurrences).toContain(
          `${scenario.room}:${target}:upcoming:122000`
        );
        expect(state.bindings).toContain(
          `${slot === "spotify" ? "us" : "spotify"}:search:local`
        );
      }
      expect(failures).toBe(0);
      return visit(index + 1);
    };
    expect(await visit(0)).toBe(24);
  }
);

const snapshot = async () => {
  const { rows } = await db.$client.query(`
    SELECT (SELECT jsonb_agg(t ORDER BY id) FROM track t) AS tracks,
      (SELECT jsonb_agg(t ORDER BY id) FROM track_source t) AS sources,
      (SELECT jsonb_agg(t ORDER BY id) FROM track_provider_match t) AS matches,
      (SELECT jsonb_agg(t ORDER BY id) FROM queue_item t) AS items,
      (SELECT jsonb_agg(t ORDER BY jam_id) FROM jam_playback t) AS playback,
      (SELECT jsonb_agg(t ORDER BY id) FROM jam t) AS rooms,
      (SELECT jsonb_agg(t ORDER BY id) FROM jam_member t) AS members,
      (SELECT jsonb_agg(t ORDER BY id) FROM provider_link t) AS links,
      (SELECT jsonb_agg(t ORDER BY day,key) FROM api_quota_usage t) AS quotas
  `);
  return rows;
};

const errorCode = (error: unknown): string => {
  if (!(error instanceof Error)) {
    throw new Error("Missing rejection", { cause: error });
  }
  if (error.cause) {
    return errorCode(error.cause);
  }
  if ("code" in error && typeof error.code === "string") {
    return error.code;
  }
  throw error;
};

const rejection = async (operation: Promise<unknown>) => {
  try {
    await operation;
  } catch (error) {
    return errorCode(error);
  }
  throw new Error("Unexpectedly accepted a rejected operation");
};

const rejectedEdits = async (slot: Slot, trace: Trace) => {
  const program = { slot, kind: "declared" } as const;
  await reset(program, trace);
  const { resolver, events } = newRun(program, trace);
  const app = createAppRouter(resolver);
  const client = (userId: string) =>
    createRouterClient(app.router, {
      context: testContext({ db, userId }),
    });
  // The initiating catalogue response can be prepared before the cut.
  if (slot === "youtube_music") {
    await selectVideo(resolver);
    const respond = serve;
    serve = async (url) =>
      url.pathname === "/v1/catalog/us/search"
        ? catalogueReply("us", "inferred", false)
        : respond(url);
  }
  const jamId = trace.room;
  const stale = { jamId, itemId: jamId, qv: 0 };
  const actor = client(slot);
  const source = {
    provider: slots[slot].provider,
    id: slot === "youtube_music" ? "base" : slot,
  };
  const move = () => actor.queue.move({ ...stale, beforeId: null });
  const remove = () => client("host").queue.remove(stale);
  const checks: { code: string; unchanged: boolean }[] = [];
  const check = async (operation: () => Promise<unknown>) => {
    const before = await snapshot();
    const code = await rejection(operation());
    await app.drain();
    checks.push({
      code,
      unchanged: isDeepStrictEqual(before, await snapshot()),
    });
  };
  const cut = () =>
    resolver.ensureMatches(db, "a", "root", [slots[peerFor(program).slot]]);
  if (!trace.focusFirst) {
    await cut();
  }
  events.length = 0;
  await check(remove);
  await check(move);
  await check(() => actor.queue.add({ jamId, source, qv: 0 }));
  const rejectedSignals = events.length;
  if (trace.focusFirst) {
    await cut();
  }
  events.length = 0;
  if (slot === "youtube_music" && trace.action === "last leaves") {
    await joinJam(db, slot, jamId.toUpperCase(), slot);
  }
  // The final queue_version increment will fail in PostgreSQL (int4).
  // The resolver and occurrence insert have already run in that transaction.
  await db.$client.query("UPDATE jam_playback SET queue_version=2147483647");
  await check(() => actor.queue.add({ jamId, source }));
  return { checks, signals: rejectedSignals + events.length, failures };
};

test.each(catalogues)(
  "I3/I5: %s rejected edits and late rollback × 32 schedules",
  async (slot) => {
    const visit = async (index: number): Promise<number> => {
      const trace = traces[index];
      if (!trace) {
        return index;
      }
      const absent = trace.focusFirst
        ? trace.action === "join"
        : trace.action === "last leaves";
      const addCode =
        slot === "youtube_music" && absent ? "FORBIDDEN" : "CONFLICT";
      expect({ trace, ...(await rejectedEdits(slot, trace)) }).toEqual({
        trace,
        checks: ["CONFLICT", "FORBIDDEN", addCode, "22003"].map((code) => ({
          code,
          unchanged: true,
        })),
        signals: 0,
        failures: 0,
      });
      return visit(index + 1);
    };
    expect(await visit(0)).toBe(32);
  }
);

interface Limits {
  crossing: boolean;
  first: string;
  interactive: number;
  matching: number;
  personal: number;
}

const limits: Limits[] = [];
for (const personal of [14, 15]) {
  for (const interactive of [39, 40]) {
    for (const matching of [59, 60]) {
      for (const first of ["youtube_music", "second"]) {
        for (const crossing of [false, true]) {
          limits.push({ personal, interactive, matching, first, crossing });
        }
      }
    }
  }
}

const outcome = (result: PromiseSettledResult<unknown>) =>
  result.status === "fulfilled" ? "ok" : errorCode(result.reason);

const spend = async (initial: Limits, status: number) => {
  await reset(
    { slot: "youtube_music", kind: "text" },
    {
      action: "leave",
      room: "b",
      focusFirst: true,
      crossing: initial.crossing,
    }
  );
  await db.$client.query(
    `
    INSERT INTO api_quota_usage(day,key,count) VALUES
      ('2026-07-01','youtube:search', $1),
      ('2026-07-01','youtube:search:youtube_music', $2),
      ('2026-07-01','youtube:match', $3)
  `,
    [initial.interactive, initial.personal, initial.matching]
  );
  let time = midnight - 1;
  const now = () => time;
  const youtube = createBudgetedYouTube("key", now);
  const resolver = createResolver({ now, catalogs: { youtube } });
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  serve = async (url) => {
    const query = url.searchParams.get("q");
    calls.push(`${time}:${query}`);
    if (query === "Aya Song" && time < midnight) {
      started.resolve();
      await release.promise;
      return Response.json(
        { error: { errors: [{ reason: "quotaExceeded" }] } },
        { status }
      );
    }
    return Response.json({ items: [] });
  };
  const other = initial.first === "second" ? "youtube_music" : "second";
  const users = [initial.first, other];
  const pair = await Promise.allSettled(
    users.map((id) => resolver.search(db, slots.youtube_music, "shared", id))
  );
  const match = (room: string) =>
    resolver.ensureMatches(db, room, "root", [slots.youtube_music]);
  const owner = match("a");
  if (initial.matching === 59) {
    await started.promise;
  } else {
    await owner;
  }
  if (initial.crossing) {
    time = midnight;
  }
  const waiter = match("b");
  release.resolve();
  await Promise.all([owner, waiter]);
  const later = await Promise.allSettled([
    resolver.search(db, slots.youtube_music, "later", other),
  ]);
  return {
    calls,
    failures,
    usage: (await readState()).usage.sort(),
    results: [...pair, ...later].map(outcome),
  };
};

const budgetOracle = ({
  first,
  personal,
  interactive,
  matching,
  crossing,
}: Limits) => {
  const other = first === "second" ? "youtube_music" : "second";
  const users = [first, other];
  const eligible = users.find((id) => id === "second" || personal < 15);
  const winner = interactive === 39 ? eligible : undefined;
  const denied = "YOUTUBE_QUOTA_EXHAUSTED";
  const results = users.map((id) => (id === winner ? "ok" : denied));
  const calls: string[] = [];
  const usage = [
    "2026-07-01:youtube:match:60",
    "2026-07-01:youtube:search:40",
    `2026-07-01:youtube:search:youtube_music:${personal + Number(winner === "youtube_music")}`,
  ];
  if (winner) {
    calls.push(`${midnight - 1}:shared`);
  }
  if (winner === "second") {
    usage.push("2026-07-01:youtube:search:second:1");
  }
  if (matching === 59) {
    calls.push(`${midnight - 1}:Aya Song`);
  }
  if (crossing) {
    calls.push(`${midnight}:Aya Song`, `${midnight}:later`);
    usage.push(
      "2026-07-02:youtube:match:1",
      "2026-07-02:youtube:search:1",
      `2026-07-02:youtube:search:${other}:1`
    );
  }
  return {
    calls,
    failures: 0,
    usage: usage.sort(),
    results: [...results, crossing ? "ok" : denied],
  };
};

test.each([403, 429])(
  "I4: shared %i denial at all three budget edges × 32 schedules",
  async (status) => {
    const visit = async (index: number): Promise<number> => {
      const initial = limits[index];
      if (!initial) {
        return index;
      }
      const actual = await spend(initial, status);
      expect({ initial, ...actual }).toEqual({
        initial,
        ...budgetOracle(initial),
      });
      return visit(index + 1);
    };
    expect(await visit(0)).toBe(32);
  }
);
