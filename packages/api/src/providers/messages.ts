export const providerMessages = {
  SPOTIFY_NOT_ALLOWLISTED:
    "Ce compte Spotify n'est pas encore autorisé sur cette instance d'Unisson. L'app Spotify d'Unisson est en mode Personal : 5 comptes maximum, ajoutés à la main par l'administrateur dans le Spotify Developer Dashboard. Envoie l'email de ton compte Spotify à l'administrateur, puis réessaie.",
  SPOTIFY_PREMIUM_REQUIRED:
    "Unisson pilote ton app Spotify, ce qui exige Spotify Premium. Ce compte n'est pas Premium.",
  SPOTIFY_RATE_LIMITED:
    "Spotify limite temporairement les requêtes, réessaie dans quelques instants.",
  SPOTIFY_TOKEN_INVALID:
    "La connexion à Spotify a expiré. Relie ton compte Spotify.",
  SPOTIFY_UNAVAILABLE:
    "Spotify est momentanément indisponible, réessaie plus tard.",
} as const;
