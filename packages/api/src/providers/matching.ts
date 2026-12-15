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

interface Score {
  readonly denominator: bigint;
  readonly numerator: bigint;
}

const durationWindowMs = 5000;

const createScorer = (canonical: Recording) => {
  const left = tokens(canonical.title);
  const artist = normalize(canonical.artist);
  return (candidate: Recording, delta: number): Score => {
    const right = tokens(candidate.title);
    let shared = 0;
    for (const word of right) {
      if (left.has(word)) {
        shared += 1;
      }
    }
    const union = BigInt(Math.max(1, left.size + right.size - shared));
    const artistMatch = artist && normalize(candidate.artist).includes(artist);
    // Scale all three weights by the same denominator. Catalogue durations
    // are integer milliseconds; only the public numeric score needs division.
    const scale = union * BigInt(durationWindowMs);
    const titlePoints = 5n * BigInt(shared) * BigInt(durationWindowMs);
    const artistPoints = artistMatch ? 3n * scale : 0n;
    const remaining = BigInt(Math.max(0, durationWindowMs - delta));
    return {
      numerator: titlePoints + artistPoints + 2n * remaining * union,
      denominator: 10n * scale,
    };
  };
};

export const scoreCandidate = (canonical: Recording, candidate: Recording) => {
  const delta = Math.abs(canonical.durationMs - candidate.durationMs);
  const { numerator, denominator } = createScorer(canonical)(candidate, delta);
  return Number(numerator) / Number(denominator);
};

// Rank eligible recordings by exact score, then smaller duration gap.
// On a complete tie, retain the provider's original search order.
export const pickBest = <T extends Recording>(
  canonical: Recording,
  candidates: readonly T[]
): T | null => {
  const score = createScorer(canonical);
  let best: { candidate: T; delta: number; score: Score } | undefined;
  for (const candidate of candidates) {
    const delta = Math.abs(canonical.durationMs - candidate.durationMs);
    if (delta > 3000) {
      continue;
    }
    const current = score(candidate, delta);
    if (4n * current.numerator < 3n * current.denominator) {
      continue;
    }
    if (best) {
      const difference =
        current.numerator * best.score.denominator -
        best.score.numerator * current.denominator;
      if (difference < 0n || (difference === 0n && delta >= best.delta)) {
        continue;
      }
    }
    best = { candidate, delta, score: current };
  }
  return best?.candidate ?? null;
};
