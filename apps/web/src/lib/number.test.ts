import { describe, expect, it } from "vitest";
import { terbilang } from "./number";

describe("terbilang", () => {
  it("spells a whole amount without the double spaces the old function left", () => {
    expect(terbilang(1500000)).toBe("Satu Juta Lima Ratus Ribu");
    expect(terbilang(500000)).toBe("Lima Ratus Ribu");
    expect(terbilang(1000)).toBe("Seribu");
    expect(terbilang(1000000)).toBe("Satu Juta");
  });

  it("says Nol for zero instead of an empty line", () => {
    expect(terbilang(0)).toBe("Nol");
  });

  it("rounds sen half up, the same rule the printed amount uses", () => {
    // 150000,5 prints as Rp 150.001 and is spelled as that.
    expect(terbilang(150000.5)).toBe("Seratus Lima Puluh Ribu Satu");
    expect(terbilang(250000.25)).toBe("Dua Ratus Lima Puluh Ribu");
    expect(terbilang(41666.63)).toBe(
      "Empat Puluh Satu Ribu Enam Ratus Enam Puluh Tujuh",
    );
    expect(terbilang(1234567.89)).toBe(
      "Satu Juta Dua Ratus Tiga Puluh Empat Ribu Lima Ratus Enam Puluh Delapan",
    );
  });

  it("never leaks undefined", () => {
    for (const value of [0, 0.5, 100.99, 150000.5, 41666.63, 1234567.89]) {
      expect(terbilang(value)).not.toContain("undefined");
      expect(terbilang(value)).not.toMatch(/ {2}/);
      expect(terbilang(value).trim()).toBe(terbilang(value));
    }
  });

  it("reaches miliar and triliun, the top of Decimal(15,2)", () => {
    expect(terbilang(1000000000)).toBe("Satu Miliar");
    expect(terbilang(1000000000000)).toBe("Satu Triliun");
    // 9.999.999.999.999,99 is the largest Decimal(15,2) value.
    expect(terbilang(9999999999999.99)).toBe("Sepuluh Triliun");
    expect(terbilang(999999999999)).toBe(
      "Sembilan Ratus Sembilan Puluh Sembilan Miliar Sembilan Ratus Sembilan Puluh Sembilan Juta Sembilan Ratus Sembilan Puluh Sembilan Ribu Sembilan Ratus Sembilan Puluh Sembilan",
    );
  });
});
