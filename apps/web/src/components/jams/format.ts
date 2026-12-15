const DAY = new Intl.DateTimeFormat("fr-FR", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

/** A day as "12 déc. 2026", in the reader's time zone. */
export const formatDay = (date: Date): string => DAY.format(date);

/** French counts 0 and 1 as singular. */
export const participants = (count: number): string =>
  `${count} participant${count > 1 ? "s" : ""}`;

/** `jam_member.role`, as the member reads it. */
export const ROLE_LABELS = { host: "Hôte", member: "Membre" } as const;
