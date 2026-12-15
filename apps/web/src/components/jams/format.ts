const DAY = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

export const formatDay = (date: Date): string => DAY.format(date);

/** French counts 0 and 1 as singular. */
export const participants = (count: number): string =>
  `${count} participant${count > 1 ? "s" : ""}`;

export const tracks = (count: number): string =>
  `${count} morceau${count > 1 ? "x" : ""}`;

export const ROLE_LABELS = { host: "Hôte", member: "Membre" } as const;
