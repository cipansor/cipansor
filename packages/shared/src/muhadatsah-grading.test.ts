import { describe, expect, it } from "vitest";
import {
  MUHADATSAH_GRADE_SCALE,
  muhadatsahEffectiveScore,
  muhadatsahGrade,
  muhadatsahTotalScore,
} from "./muhadatsah-grading";

describe("muhadatsahGrade", () => {
  it("gives 75 a B — the score that previewed as B and was stored as C", () => {
    // The form's table said B (86/71/56/41) and the service's said C
    // (90/80/70/60). Both now call this function, so the preview and the stored
    // grade cannot disagree.
    expect(muhadatsahGrade(75)).toMatchObject({ grade: "B" });
  });

  it("holds each band at its lower bound", () => {
    const bands: Array<[number, string]> = [
      [100, "A"],
      [86, "A"],
      [85, "B"],
      [71, "B"],
      [70, "C"],
      [56, "C"],
      [55, "D"],
      [41, "D"],
      [40, "E"],
      [0, "E"],
    ];
    for (const [score, grade] of bands) {
      expect(muhadatsahGrade(score).grade).toBe(grade);
    }
  });

  it("reports the band it covers, so the legend is the table", () => {
    expect(
      MUHADATSAH_GRADE_SCALE.map((step) => muhadatsahGrade(step.min).range),
    ).toEqual(["86-100", "71-85", "56-70", "41-55", "0-40"]);
  });

  it("clamps a score outside 0–100 instead of failing", () => {
    expect(muhadatsahGrade(120).grade).toBe("A");
    expect(muhadatsahGrade(-5).grade).toBe("E");
    expect(muhadatsahGrade(Number.NaN).grade).toBe("E");
  });
});

describe("muhadatsahTotalScore", () => {
  it("is the rounded mean of the four components, as the API stores it", () => {
    expect(
      muhadatsahTotalScore({
        fluencyScore: 80,
        grammarScore: 75,
        vocabularyScore: 70,
        pronunciationScore: 75,
      }),
    ).toBe(75);
    expect(
      muhadatsahTotalScore({
        fluencyScore: 0,
        grammarScore: 0,
        vocabularyScore: 0,
        pronunciationScore: 0,
      }),
    ).toBe(0);
  });

  it("agrees with the grade the API stores for that total", () => {
    const total = muhadatsahTotalScore({
      fluencyScore: 75,
      grammarScore: 75,
      vocabularyScore: 75,
      pronunciationScore: 75,
    });
    expect(muhadatsahGrade(total).grade).toBe("B");
  });
});

describe("muhadatsahEffectiveScore", () => {
  const rubric = {
    fluencyScore: 75,
    grammarScore: 75,
    vocabularyScore: 75,
    pronunciationScore: 75,
  };
  const stored = {
    status: "COMPLETED",
    totalScore: 75,
    grade: "C",
    ...rubric,
  };

  it("keeps the stored total and grade when the rubric did not change", () => {
    expect(muhadatsahEffectiveScore(stored, rubric)).toMatchObject({
      totalScore: 75,
      grade: "C",
      label: "Jayyid (Baik)",
      stored: true,
    });
  });

  it("grades on the current scale when a component changes", () => {
    expect(
      muhadatsahEffectiveScore(stored, { ...rubric, fluencyScore: 90 }),
    ).toMatchObject({ totalScore: 79, grade: "B", stored: false });
  });

  it("grades an unscored session on the current scale", () => {
    expect(muhadatsahEffectiveScore(null, rubric)).toMatchObject({
      totalScore: 75,
      grade: "B",
      stored: false,
    });
  });

  it("has no label for a letter that is not on the scale", () => {
    expect(
      muhadatsahEffectiveScore({ ...stored, grade: "Z" }, rubric),
    ).toMatchObject({ grade: "Z", label: null, stored: true });
  });
});
