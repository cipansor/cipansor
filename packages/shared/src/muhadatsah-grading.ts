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
