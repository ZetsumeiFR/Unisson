interface Recording {
  readonly artist: string;
  readonly durationMs: number;
  readonly title: string;
}

const annotation = /\([^()]*\)|\[[^[\]]*\]/gu;
const variant = /remaster|live|version|edit|feat/u;

export const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(annotation, (part) => (variant.test(part) ? " " : part))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const tokens = (title: string) =>
  new Set(normalize(title).split(" ").filter(Boolean));

export const scoreCandidate = (canonical: Recording, candidate: Recording) => {
  const left = tokens(canonical.title);
  const right = tokens(candidate.title);
  const unionSize = left.union(right).size;
  const similarity = unionSize ? left.intersection(right).size / unionSize : 0;
  const artist = normalize(canonical.artist);
  const artistMatch = artist && normalize(candidate.artist).includes(artist);
  const delta = Math.abs(canonical.durationMs - candidate.durationMs);
  return (
    0.5 * similarity +
    (artistMatch ? 0.3 : 0) +
    0.2 * Math.max(0, 1 - delta / 5000)
  );
};

export const pickBest = <T extends Recording>(
  canonical: Recording,
  candidates: readonly T[]
): T | null => {
  let best: T | null = null;
  let highest = 0;
  for (const candidate of candidates) {
    const score = scoreCandidate(canonical, candidate);
    if (score > highest) {
      highest = score;
      best = candidate;
    }
  }
  if (
    best &&
    highest >= 0.75 &&
    Math.abs(best.durationMs - canonical.durationMs) <= 3000
  ) {
    return best;
  }
  return null;
};
