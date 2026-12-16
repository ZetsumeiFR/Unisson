import { ORPCError } from "@orpc/client";
import { providerMessages } from "@unisson/api/providers/messages";

type ProviderCode = keyof typeof providerMessages;

export interface ProviderFailure {
  readonly message: string;
  /** Whether running the same verification again can succeed. */
  readonly retry: boolean;
}

const isProviderCode = (code: unknown): code is ProviderCode =>
  typeof code === "string" && code in providerMessages;

const codeOf = (error: unknown): unknown => {
  if (!(error instanceof ORPCError)) {
    return;
  }
  const data: unknown = error.data;
  return typeof data === "object" && data !== null && "code" in data
    ? data.code
    : undefined;
};

/** What the server recorded on a link whose service refused the account. */
export const linkProblem = (code: string): string =>
  isProviderCode(code)
    ? providerMessages[code]
    : "Spotify a signalé un problème avec ce compte.";

/**
 * `?error=` values Better Auth appends when the Spotify callback fails. A
 * profile read that fails there is Spotify refusing an account outside the
 * app's allowlist.
 */
const LINK_FAILURES: Record<string, string> = {
  access_denied: "Tu as annulé l'autorisation sur Spotify.",
  account_already_linked_to_different_user:
    "Ce compte Spotify est déjà relié à un autre compte Unisson.",
  unable_to_get_user_info: providerMessages.SPOTIFY_NOT_ALLOWLISTED,
};

export const linkFailure = (code: string | undefined): string =>
  (code ? LINK_FAILURES[code] : undefined) ??
  "La liaison avec Spotify n'a pas abouti. Réessaie.";

export const START_FAILURE =
  "La connexion à Spotify n'a pas pu démarrer. Réessaie.";

/** After these codes the server has already removed the link: only linking again helps. */
const RELINK_CODES: ReadonlySet<ProviderCode> = new Set([
  "SPOTIFY_NOT_ALLOWLISTED",
  "SPOTIFY_TOKEN_INVALID",
]);

export const verifyFailure = (error: unknown): ProviderFailure => {
  const code = codeOf(error);
  if (isProviderCode(code)) {
    return { message: providerMessages[code], retry: !RELINK_CODES.has(code) };
  }
  return {
    message: "La vérification de ton compte Spotify a échoué.",
    retry: true,
  };
};
