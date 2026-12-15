import { serve } from "bun";
import { z } from "zod";

const track = (name: string, isrc: string, seconds: number) => {
  const id = `unisson000${isrc}`;
  return {
    id,
    uri: `spotify:track:${id}`,
    type: "track",
    name,
    artists: [{ name: "Daft Punk" }],
    album: { name: "Random Access Memories", images: [] },
    external_ids: { isrc },
    duration_ms: seconds * 1000,
  };
};

// Recording metadata: Deezer album 6575789, tracks 67238728–67238737.
const tracks = [
  track("Give Life Back to Music", "USQX91300101", 274),
  track("The Game of Love", "USQX91300102", 321),
  track("Giorgio by Moroder", "USQX91300103", 544),
  track("Within", "USQX91300104", 228),
  track("Instant Crush (feat. Julian Casablancas)", "USQX91300105", 337),
  track(
    "Lose Yourself to Dance (feat. Pharrell Williams)",
    "USQX91300106",
    353
  ),
  track("Touch (feat. Paul Williams)", "USQX91300107", 498),
  track(
    "Get Lucky (feat. Pharrell Williams and Nile Rodgers)",
    "USQX91300108",
    367
  ),
  track("Beyond", "USQX91300109", 290),
  track("Motherboard", "USQX91300110", 341),
];

const search = (params: URLSearchParams) => {
  const query = params.get("q")?.trim().toLowerCase() ?? "";
  const matches = tracks.filter(({ name, album, external_ids }) => {
    if (query.startsWith("isrc:")) {
      return external_ids.isrc.toLowerCase() === query.slice(5);
    }
    return `${name} Daft Punk ${album.name}`.toLowerCase().includes(query);
  });
  const items = matches.slice(0, Number(params.get("limit") ?? 10));
  return Response.json({ tracks: { items, total: matches.length } });
};

const scenarioInput = z.object({
  token: z.string().min(1),
  scenario: z.enum([
    "ok",
    "not-allowlisted",
    "premium-required",
    "no-device",
    "rate-limited",
  ]),
});
type Scenario = z.infer<typeof scenarioInput>["scenario"];
const playInput = z.object({
  uris: z.array(z.string()).min(1).optional(),
  position_ms: z.int().nonnegative().optional(),
});
const device = {
  id: "demo-device",
  name: "Unisson Demo",
  type: "Computer",
  is_active: true,
  is_restricted: false,
};
const empty = () => new Response(null, { status: 204 });
const failure = (status: number, reason: string) =>
  Response.json(
    { error: { status, reason, message: reason } },
    { status, headers: status === 429 ? { "Retry-After": "5" } : {} }
  );

interface Playback {
  item: ReturnType<typeof track>;
  position: number;
  startedAt: number | null;
}

const progress = ({ item, position, startedAt }: Playback, now: number) =>
  Math.min(
    item.duration_ms,
    position + (startedAt === null ? 0 : now - startedAt)
  );

const play = async (
  request: Request,
  current: Playback | undefined,
  now: number
) => {
  const body = await request.text();
  const input = playInput.safeParse(body ? JSON.parse(body) : {});
  if (!input.success) {
    return failure(400, "INVALID_PLAY");
  }
  const { uris, position_ms } = input.data;
  const item = uris ? tracks.find((t) => t.uri === uris[0]) : current?.item;
  if (!item) {
    return failure(404, "NO_TRACK");
  }
  const resume = current && !uris ? progress(current, now) : 0;
  return { item, position: position_ms ?? resume, startedAt: now };
};

const player = async (
  request: Request,
  token: string,
  players: Map<string, Playback>,
  now: number
) => {
  const url = new URL(request.url);
  const current = players.get(token);
  if (url.pathname === "/v1/me/player/play") {
    const next = await play(request, current, now);
    if (next instanceof Response) {
      return next;
    }
    players.set(token, next);
    return empty();
  }
  if (!current) {
    return request.method === "GET" ? empty() : failure(404, "NO_TRACK");
  }
  const position = progress(current, now);
  if (position === current.item.duration_ms) {
    current.startedAt = null;
    current.position = position;
  }
  if (request.method === "GET") {
    return Response.json({
      device,
      item: current.item,
      progress_ms: position,
      is_playing: current.startedAt !== null,
      timestamp: now,
      currently_playing_type: "track",
    });
  }
  if (url.pathname === "/v1/me/player/pause") {
    players.set(token, { item: current.item, position, startedAt: null });
    return empty();
  }
  const seek = Number(url.searchParams.get("position_ms") ?? Number.NaN);
  if (!Number.isSafeInteger(seek) || seek < 0) {
    return failure(400, "INVALID_POSITION");
  }
  current.position = seek;
  if (current.startedAt !== null) {
    current.startedAt = now;
  }
  return empty();
};

const bearer = /^Bearer (?<token>.+)$/iu;
const issueToken = () =>
  Response.json({
    access_token: "demo-catalog",
    token_type: "Bearer",
    expires_in: 3600,
  });

type Handler = (
  request: Request,
  token: string,
  scenario: Scenario
) => Response | Promise<Response>;

export const startFakeSpotify = ({ port = 3099, now = Date.now } = {}) => {
  const scenarios = new Map<string, Scenario>();
  const players = new Map<string, Playback>();
  const setScenario = async (request: Request) => {
    const input = scenarioInput.safeParse(await request.json());
    if (!input.success) {
      return failure(400, "INVALID_SCENARIO");
    }
    scenarios.set(input.data.token, input.data.scenario);
    return empty();
  };
  const authenticated = (handler: Handler) => (request: Request) => {
    const token = bearer.exec(request.headers.get("Authorization") ?? "")
      ?.groups?.token;
    if (!token) {
      return failure(401, "INVALID_TOKEN");
    }
    const scenario = scenarios.get(token) ?? "ok";
    if (scenario === "rate-limited") {
      return failure(429, "RATE_LIMITED");
    }
    return handler(request, token, scenario);
  };
  const handle = authenticated((request, token, scenario) => {
    if (scenario === "no-device") {
      return failure(404, "NO_ACTIVE_DEVICE");
    }
    if (
      scenario === "premium-required" &&
      new URL(request.url).pathname.endsWith("/play")
    ) {
      return failure(403, "PREMIUM_REQUIRED");
    }
    return player(request, token, players, now());
  });
  const profile = authenticated((_, token, scenario) =>
    scenario === "not-allowlisted"
      ? failure(403, "NOT_ALLOWLISTED")
      : Response.json({ id: token, display_name: token, product: "premium" })
  );
  const devices = authenticated((_, _token, scenario) =>
    Response.json({ devices: scenario === "no-device" ? [] : [device] })
  );
  const getTrack = authenticated((request) => {
    const id = new URL(request.url).pathname.split("/").at(-1);
    const item = tracks.find((t) => t.id === id);
    return item ? Response.json(item) : failure(404, "NO_TRACK");
  });
  return serve({
    hostname: "127.0.0.1",
    port,
    routes: {
      "/api/token": { POST: issueToken },
      "/__scenario": { POST: setScenario },
      "/v1/me": { GET: profile },
      "/v1/search": {
        GET: authenticated((req) => search(new URL(req.url).searchParams)),
      },
      "/v1/tracks/:id": { GET: getTrack },
      "/v1/me/player": { GET: handle },
      "/v1/me/player/devices": { GET: devices },
      "/v1/me/player/play": { PUT: handle },
      "/v1/me/player/pause": { PUT: handle },
      "/v1/me/player/seek": { PUT: handle },
    },
    error(error) {
      if (error instanceof SyntaxError) {
        return failure(400, "INVALID_JSON");
      }
      throw error;
    },
  });
};
