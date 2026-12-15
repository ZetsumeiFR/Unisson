interface AuthError {
  readonly code?: string;
  readonly status: number;
}

const TOO_MANY_REQUESTS = 429;

const CAUSES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: "Email ou mot de passe incorrect.",
  USER_ALREADY_EXISTS: "Un compte existe déjà avec cet email.",
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL:
    "Un compte existe déjà avec cet email.",
};

export const UNREACHABLE =
  "Le serveur est injoignable. Vérifie ta connexion, puis réessaie.";

/** The French cause of a rejected sign-in or sign-up, from Better Auth's code. */
export const authFailure = (error: AuthError, fallback: string): string => {
  if (error.status === TOO_MANY_REQUESTS) {
    return "Trop de tentatives. Réessaie dans une minute.";
  }
  return (error.code ? CAUSES[error.code] : undefined) ?? fallback;
};
