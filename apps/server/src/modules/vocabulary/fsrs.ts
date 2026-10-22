export interface MemoryState {
  state: 0 | 1 | 2 | 3;
  stability: number | null;
  difficulty: number | null;
  due: number;
  reps: number;
  lapses: number;
  lastReviewedAt: number | null;
  learningStep: number | null;
}
export const FSRS_PARAMETERS = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
  0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658,
  0.1542,
] as const;
export function newCard(now: number): MemoryState {
  return {
    state: 0,
    stability: null,
    difficulty: null,
    due: now,
    reps: 0,
    lapses: 0,
    lastReviewedAt: null,
    learningStep: 0,
  };
}
const w = FSRS_PARAMETERS;
const decay = -w[20];
const factor = 0.9 ** (1 / decay) - 1;
const clamp = (d: number) => Math.min(10, Math.max(1, d));
const initialDifficulty = (r: number) => w[4] - Math.exp(w[5] * (r - 1)) + 1;
function roundEven(n: number) {
  const f = Math.floor(n);
  return n - f === 0.5 ? f + (f % 2) : Math.round(n);
}
export function schedule(
  card: MemoryState,
  rating: 1 | 2 | 3 | 4,
  now: number,
): MemoryState {
  let state: 1 | 2 | 3 = card.state === 0 ? 1 : card.state;
  let step = card.state === 0 ? 0 : card.learningStep;
  let s = card.stability;
  let d = card.difficulty;
  const elapsed =
    card.lastReviewedAt === null
      ? null
      : Math.floor((now - card.lastReviewedAt) / 86400000);
  if (s === null || d === null) {
    s = Math.max(w[rating - 1]!, 0.001);
    d = clamp(initialDifficulty(rating));
  } else {
    if (elapsed !== null && elapsed < 1) {
      let increase = Math.exp(w[17] * (rating - 3 + w[18])) * s ** -w[19];
      if (rating !== 1) increase = Math.max(1, increase);
      s = Math.max(0.001, s * increase);
    } else {
      const r =
        card.lastReviewedAt === null
          ? 0
          : (1 + (factor * Math.max(0, elapsed ?? 0)) / s) ** decay;
      if (rating === 1)
        s = Math.max(
          0.001,
          Math.min(
            w[11] *
              d ** -w[12] *
              ((s + 1) ** w[13] - 1) *
              Math.exp((1 - r) * w[14]),
            s / Math.exp(w[17] * w[18]),
          ),
        );
      else
        s = Math.max(
          0.001,
          s *
            (1 +
              Math.exp(w[8]) *
                (11 - d) *
                s ** -w[9] *
                (Math.exp((1 - r) * w[10]) - 1) *
                (rating === 2 ? w[15] : 1) *
                (rating === 4 ? w[16] : 1)),
        );
    }
    d = clamp(
      w[7] * initialDifficulty(4) +
        (1 - w[7]) * (d + ((10 - d) * (-w[6] * (rating - 3))) / 9),
    );
  }
  const interval = () =>
    Math.min(
      36500,
      Math.max(1, roundEven((s! / factor) * (0.9 ** (1 / decay) - 1))),
    ) * 86400000;
  let delay: number;
  if (state === 2) {
    if (rating === 1) {
      state = 3;
      step = 0;
      delay = 600000;
    } else delay = interval();
  } else {
    const steps = state === 1 ? [60000, 600000] : [600000];
    const index = step ?? 0;
    if ((index >= steps.length && rating !== 1) || rating === 4) {
      state = 2;
      step = null;
      delay = interval();
    } else if (rating === 1) {
      step = 0;
      delay = steps[0]!;
    } else if (rating === 2)
      delay =
        index === 0
          ? steps.length === 1
            ? steps[0]! * 1.5
            : (steps[0]! + steps[1]!) / 2
          : steps[index]!;
    else if (index + 1 === steps.length) {
      state = 2;
      step = null;
      delay = interval();
    } else {
      step = index + 1;
      delay = steps[step]!;
    }
  }
  return {
    ...card,
    state,
    stability: s,
    difficulty: d,
    learningStep: step,
    due: now + delay,
    lastReviewedAt: now,
    reps: card.reps + 1,
    lapses: card.lapses + (card.state === 2 && rating === 1 ? 1 : 0),
  };
}
export function memoryStage(card: MemoryState) {
  return card.state === 0
    ? "new"
    : card.state !== 2
      ? "learning"
      : card.stability !== null && card.stability >= 21
        ? "mastered"
        : card.stability !== null && card.stability >= 7
          ? "familiar"
          : "learning";
}
export function hideLetters(
  word: string,
  random: () => number = Math.random,
): { pattern: (string | null)[]; answers: string[] } | null {
  const chars = Array.from(word);
  const candidates: number[] = [];
  let first = true;
  let count = 0;
  chars.forEach((c, i) => {
    if (c === " " || c === "-") first = true;
    else if (/\p{L}/u.test(c)) {
      count++;
      if (!first) candidates.push(i);
      first = false;
    }
  });
  if (count < 3 || !candidates.length) return null;
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
  }
  const hidden = new Set(
    candidates.slice(
      0,
      Math.min(candidates.length, Math.max(1, Math.round(count * 0.4))),
    ),
  );
  return {
    pattern: chars.map((c, i) => (hidden.has(i) ? null : c)),
    answers: chars.filter((_, i) => hidden.has(i)),
  };
}
