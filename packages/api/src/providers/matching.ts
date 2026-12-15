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

const durationWindowMs = 5000;

export const scoreCandidate = (canonical: Recording, candidate: Recording) => {
  const left = tokens(canonical.title);
  const right = tokens(candidate.title);
  const shared = left.intersection(right).size;
  const unionSize = Math.max(1, left.union(right).size);
  const artist = normalize(canonical.artist);
  const artistMatch = artist && normalize(candidate.artist).includes(artist);
  const delta = Math.abs(canonical.durationMs - candidate.durationMs);
  // Keep the 5:3:2 weights integral until the final division so exact
  // threshold scores cannot round down when the components are added.
  const scale = unionSize * durationWindowMs;
  const titlePoints = 5 * shared * durationWindowMs;
  const artistPoints = artistMatch ? 3 * scale : 0;
  const durationPoints = 2 * Math.max(0, durationWindowMs - delta) * unionSize;
  return (titlePoints + artistPoints + durationPoints) / (10 * scale);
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
