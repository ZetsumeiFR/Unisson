import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import type { ManagerOptions, Socket, SocketOptions } from "socket.io-client";
import { io } from "socket.io-client";

// Contract of the YTMDesktop v2 Companion Server, API v1, read from the pinned
// source ytmdesktop/ytmdesktop@76c2f49 (see .omo/evidence/task-28-unisson.md):
// - REST under /api/v1, `Authorization: <raw token>` (no `Bearer` prefix),
//   401 `{ "error": "UNAUTHORIZED" }` when the token is missing or unknown;
// - CORS is off unless the user enables the wildcard toggle, so REST goes
//   through @tauri-apps/plugin-http (Rust side, no CORS);
// - realtime is the Socket.IO namespace /api/v1/realtime on the default engine
//   path, websocket transport only, token in the handshake `auth`.
export const COMPANION_DEFAULT_ORIGIN = "http://127.0.0.1:9863";
export const COMPANION_REALTIME_NAMESPACE = "/api/v1/realtime";
const API_PREFIX = "/api/v1";
const STATE_UPDATE_EVENT = "state-update";
const HTTP_NO_CONTENT = 204;
const HTTP_UNAUTHORIZED = 401;
const HTTP_TOO_MANY_REQUESTS = 429;
const MS_PER_SECOND = 1000;
const DEFAULT_RECONNECTION_DELAY_MS = 1000;
const DEFAULT_RECONNECTION_DELAY_MAX_MS = 5000;
// Message of the server's UnauthenticatedError, the only middleware rejection
// of the realtime namespace.
const REALTIME_AUTH_ERROR_MESSAGE = "Authentication not provided or invalid";
// The server disconnects sockets itself only when their token is revoked.
const SERVER_DISCONNECT_REASON = "io server disconnect";

export type CompanionErrorCode =
  | "UNAUTHORIZED"
  | "RATE_LIMITED"
  | "HTTP_ERROR"
  | (string & {});

export class CompanionError extends Error {
  readonly code: CompanionErrorCode;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    code: CompanionErrorCode,
    message: string,
    options: { status?: number; retryAfterMs?: number } = {}
  ) {
    super(message);
    this.name = "CompanionError";
    this.code = code;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface CompanionThumbnail {
  height: number;
  url: string;
  width: number;
}

// Shape of `transformPlayerState` for API v1 (trackState: -1 unknown,
// 0 paused, 1 playing, 2 buffering; videoProgress in seconds).
export interface CompanionState {
  player: {
    trackState: number;
    videoProgress: number;
    volume: number;
    muted: boolean;
    adPlaying: boolean;
    queue: {
      autoplay: boolean;
      items: unknown[];
      automixItems: unknown[];
      isGenerating: boolean;
      isInfinite: boolean;
      repeatMode: number;
      selectedItemIndex: number;
      shuffleEnabled: boolean;
    } | null;
  };
  playlistId: string | null;
  video: {
    author: string;
    channelId: string;
    title: string;
    album: string | null;
    albumId: string | null;
    likeStatus: number;
    thumbnails: CompanionThumbnail[];
    durationSeconds: number;
    id: string;
    isLive: boolean;
    videoType: number;
    metadataFilled: boolean;
  } | null;
}

export interface CompanionRequestInit {
  body?: unknown;
  method?: "GET" | "POST";
}

export type CompanionFetch = (
  input: string,
  init: RequestInit
) => Promise<Response>;

export type CompanionConnect = (
  url: string,
  options: Partial<ManagerOptions & SocketOptions>
) => Socket;

export interface CompanionTransportOptions {
  connect?: CompanionConnect;
  fetch?: CompanionFetch;
  onError?: (error: CompanionError) => void;
  origin?: string;
  reconnectionDelayMaxMs?: number;
  reconnectionDelayMs?: number;
  token: string;
}

export interface CompanionTransport {
  close: () => void;
  // The socket opens with the first listener and closes with the last one.
  onState: (listener: (state: CompanionState) => void) => () => void;
  // `path` is relative to /api/v1 (e.g. "/state"). Resolves the parsed JSON
  // body, or undefined for 204; rejects with CompanionError.
  request: (path: string, init?: CompanionRequestInit) => Promise<unknown>;
}

const retryAfterMs = (response: Response): number | undefined => {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0
    ? seconds * MS_PER_SECOND
    : undefined;
};

const readJson = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  if (text === "") {
    return;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const errorFromResponse = async (
  response: Response
): Promise<CompanionError> => {
  const { status } = response;
  const body = await readJson(response);
  const fields =
    typeof body === "object" && body !== null
      ? (body as { code?: unknown; message?: unknown })
      : {};
  const message =
    typeof fields.message === "string"
      ? fields.message
      : `Companion Server answered HTTP ${status}`;
  if (status === HTTP_UNAUTHORIZED) {
    return new CompanionError("UNAUTHORIZED", message, { status });
  }
  if (status === HTTP_TOO_MANY_REQUESTS) {
    return new CompanionError("RATE_LIMITED", message, {
      status,
      retryAfterMs: retryAfterMs(response),
    });
  }
  const code = typeof fields.code === "string" ? fields.code : "HTTP_ERROR";
  return new CompanionError(code, message, { status });
};

export const createCompanionTransport = (
  options: CompanionTransportOptions
): CompanionTransport => {
  const origin = options.origin ?? COMPANION_DEFAULT_ORIGIN;
  const send = options.fetch ?? tauriFetch;
  const connect = options.connect ?? io;
  const listeners = new Set<(state: CompanionState) => void>();
  let socket: Socket | undefined;

  const reportError = (error: CompanionError): void => {
    options.onError?.(error);
  };

  const request = async (
    path: string,
    init: CompanionRequestInit = {}
  ): Promise<unknown> => {
    const headers: Record<string, string> = { Authorization: options.token };
    const hasBody = init.body !== undefined;
    if (hasBody) {
      headers["Content-Type"] = "application/json";
    }
    const response = await send(`${origin}${API_PREFIX}${path}`, {
      method: init.method ?? (hasBody ? "POST" : "GET"),
      headers,
      body: hasBody ? JSON.stringify(init.body) : undefined,
    });
    if (!response.ok) {
      throw await errorFromResponse(response);
    }
    if (response.status === HTTP_NO_CONTENT) {
      return;
    }
    return await readJson(response);
  };

  const openSocket = (): Socket => {
    const opened = connect(`${origin}${COMPANION_REALTIME_NAMESPACE}`, {
      transports: ["websocket"],
      auth: { token: options.token },
      reconnectionDelay:
        options.reconnectionDelayMs ?? DEFAULT_RECONNECTION_DELAY_MS,
      reconnectionDelayMax:
        options.reconnectionDelayMaxMs ?? DEFAULT_RECONNECTION_DELAY_MAX_MS,
    });
    opened.on(STATE_UPDATE_EVENT, (state: CompanionState) => {
      for (const listener of listeners) {
        listener(state);
      }
    });
    opened.on("connect_error", (error: Error) => {
      // A middleware rejection is final (socket.io does not retry it); a
      // network failure keeps the built-in reconnection running.
      if (error.message === REALTIME_AUTH_ERROR_MESSAGE) {
        reportError(new CompanionError("UNAUTHORIZED", error.message));
        return;
      }
      reportError(new CompanionError("REALTIME_UNAVAILABLE", error.message));
    });
    opened.on("disconnect", (reason: string) => {
      if (reason === SERVER_DISCONNECT_REASON) {
        reportError(
          new CompanionError("UNAUTHORIZED", "Companion token was revoked")
        );
      }
    });
    return opened;
  };

  const closeSocket = (): void => {
    socket?.removeAllListeners();
    socket?.disconnect();
    socket = undefined;
  };

  const onState = (listener: (state: CompanionState) => void): (() => void) => {
    listeners.add(listener);
    socket ??= openSocket();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        closeSocket();
      }
    };
  };

  const close = (): void => {
    listeners.clear();
    closeSocket();
  };

  return { request, onState, close };
};
