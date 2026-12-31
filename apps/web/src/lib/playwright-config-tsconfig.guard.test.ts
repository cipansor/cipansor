import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript";

/**
 * Every `playwright*.config.ts` at the root of `apps/web` must be excluded from
 * the app tsconfig and included in the e2e tsconfig.
 *
 * `next build` typechecks the app with `tsconfig.json`, and its `exclude` only
 * filters root files — a config left in `include` still pulls in everything it
 * imports. `playwright.config.ts` imports `./e2e/helpers/workers`, while
 * `.dockerignore` keeps each app's `e2e/` out of the Docker build context, so one
 * Playwright config left as a root file breaks
 * `docker build -f apps/web/Dockerfile .`. That is how `playwright.pwa.config.ts`
 * — which imports `./playwright.config` — broke the web image (#1216).
 *
 * `tsconfig.e2e.json` is the home that still typechecks these configs.
 */

const WEB = path.resolve(__dirname, "../..");

function stringArray(file: string, key: "include" | "exclude"): string[] {
  const { config, error } = ts.readConfigFile(
    path.join(WEB, file),
    ts.sys.readFile,
  );
  if (error) {
    throw new Error(
      `${file}: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`,
    );
  }
  const value = config?.[key];
  return Array.isArray(value) ? value : [];
}

describe("Playwright configs stay out of the Next typecheck", () => {
  const configs = fs
    .readdirSync(WEB, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && /^playwright.*\.config\.ts$/.test(entry.name),
    )
    .map((entry) => entry.name);

  it("finds the Playwright configs", () => {
    expect(configs).toContain("playwright.config.ts");
  });

  for (const name of configs) {
    it(`${name} is excluded from the app tsconfig`, () => {
      expect(stringArray("tsconfig.json", "exclude")).toContain(name);
    });

    it(`${name} is included in the e2e tsconfig`, () => {
      expect(stringArray("tsconfig.e2e.json", "include")).toContain(name);
    });
  }
});
