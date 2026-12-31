/**
 * Muhadatsah — the grade a rubric score earns, written once.
 *
 * The API stores `grade` next to `totalScore` and the evaluate screen shows a
 * preview before saving. Two tables used to exist: the form graded 86/71/56/41
 * (the pesantren scale, the same one Muhadhoroh and the rapor use) while the
 * service graded 90/80/70/60, so a session of 75 previewed as B and was stored
 * as C. Both now read this file.
 *
 * `MUHADATSAH_GRADE_SCALE` is ordered best-first; `min` is the lowest score
 * that earns the grade, so the legend on screen and the stored grade cannot
 * drift apart again.
 */

export interface MuhadatsahGradeStep {
  grade: "A" | "B" | "C" | "D" | "E";
  /** Lowest score that earns this grade (inclusive). */
  min: number;
  label: string;
}

export const MUHADATSAH_GRADE_SCALE: readonly MuhadatsahGradeStep[] = [
  { grade: "A", min: 86, label: "Mumtaz (Istimewa)" },
  { grade: "B", min: 71, label: "Jayyid Jiddan (Sangat Baik)" },
  { grade: "C", min: 56, label: "Jayyid (Baik)" },
  { grade: "D", min: 41, label: "Maqbul (Cukup)" },
  { grade: "E", min: 0, label: "Rasib (Perlu Peningkatan)" },
] as const;

export interface MuhadatsahGrade {
  grade: MuhadatsahGradeStep["grade"];
  label: string;
  /** The band this grade covers, e.g. `"71-85"`. */
  range: string;
}

/** The grade a rubric score earns. Scores outside 0–100 are clamped. */
export function muhadatsahGrade(score: number): MuhadatsahGrade {
  const safe = Number.isFinite(score) ? Math.min(100, Math.max(0, score)) : 0;
  const index = MUHADATSAH_GRADE_SCALE.findIndex((step) => safe >= step.min);
  const step =
    MUHADATSAH_GRADE_SCALE[
      index === -1 ? MUHADATSAH_GRADE_SCALE.length - 1 : index
    ];
  const upper = index <= 0 ? 100 : MUHADATSAH_GRADE_SCALE[index - 1].min - 1;
  return {
    grade: step.grade,
    label: step.label,
    range: `${step.min}-${upper}`,
  };
}

/** The four rubric components of one session. */
export interface MuhadatsahRubric {
  fluencyScore: number;
  grammarScore: number;
  vocabularyScore: number;
  pronunciationScore: number;
}

/**
 * The session total: the mean of the four components, rounded — the number the
 * API stores and the preview shows.
 */
export function muhadatsahTotalScore(rubric: MuhadatsahRubric): number {
  const total =
    rubric.fluencyScore +
    rubric.grammarScore +
    rubric.vocabularyScore +
    rubric.pronunciationScore;
  return Math.round(total / 4);
}

/** The label of a stored grade letter, or `null` when that letter is not on the
 *  current scale — a session graded under an older table keeps its letter, and
 *  showing today's description next to it would describe a different grade. */
export function muhadatsahGradeLabel(
  grade: string | null | undefined,
): string | null {
  if (!grade) return null;
  return (
    MUHADATSAH_GRADE_SCALE.find((step) => step.grade === grade)?.label ?? null
  );
}

/** A session as it is stored today. */
export interface MuhadatsahStoredScore {
  status?: string | null;
  totalScore?: number | null;
  grade?: string | null;
  fluencyScore?: number | null;
  grammarScore?: number | null;
  vocabularyScore?: number | null;
  pronunciationScore?: number | null;
}

export interface MuhadatsahEffectiveScore {
  totalScore: number;
  grade: string;
  label: string | null;
  /** The stored total and grade were kept because the rubric did not change. */
  stored: boolean;
}

/**
 * The total and grade a save will leave behind — the one rule the API and the
 * form share.
 *
 * A correction that leaves the four components untouched keeps the score the
 * session was already given: the thresholds moved since it was graded, and
 * re-grading a note fix would silently turn a stored C into a B. Anything else
 * (a changed component, an unscored session) is graded on the current scale.
 */
export function muhadatsahEffectiveScore(
  stored: MuhadatsahStoredScore | null | undefined,
  rubric: MuhadatsahRubric,
): MuhadatsahEffectiveScore {
  const scored =
    stored?.status === "COMPLETED" &&
    typeof stored.totalScore === "number" &&
    typeof stored.grade === "string" &&
    stored.grade.length > 0;
  const unchanged =
    scored &&
    stored.fluencyScore === rubric.fluencyScore &&
    stored.grammarScore === rubric.grammarScore &&
    stored.vocabularyScore === rubric.vocabularyScore &&
    stored.pronunciationScore === rubric.pronunciationScore;

  if (unchanged) {
    return {
      totalScore: stored.totalScore as number,
      grade: stored.grade as string,
      label: muhadatsahGradeLabel(stored.grade),
      stored: true,
    };
  }

  const totalScore = muhadatsahTotalScore(rubric);
  const graded = muhadatsahGrade(totalScore);
  return {
    totalScore,
    grade: graded.grade,
    label: graded.label,
    stored: false,
  };
}
