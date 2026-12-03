import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  MARKER,
  buildBaseline,
  collectSkipped,
  compare,
  isReviewReason,
  renderComment,
} from "./e2e-report.mjs";

/**
 * The E2E gate used to stay green while the suite contained a test that failed
 * and then passed on retry, and while skipped tests were never reviewed
 * (#1165). These tests pin the three pieces that close that:
 *
 *  - the real `playwright.config.ts` reads `failOnFlakyTests` from CI, and a
 *    flaky mini-suite exits 1 only when it is on;
 *  - the skip ratchet fails on a new skip and on a baseline entry that is no
 *    longer skipped, while ignoring a serial cascade skip;
 *  - the PR comment is rendered by this repo and posted as `cipansor-bot`,
 *    updating one comment instead of using a third-party action.
 */

const require = createRequire(import.meta.url);
const WEB_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(WEB_ROOT, "..", "..");
const PLAYWRIGHT_CLI = join(
  dirname(require.resolve("@playwright/test/package.json")),
  "cli.js",
);
const BASELINE = JSON.parse(
  readFileSync(join(__dirname, "e2e-report.baseline.json"), "utf8"),
);

type Annotation = { type: string; description?: string };

interface FixtureTest {
  project?: string;
  file?: string;
  line?: number;
  title: string;
  status: "expected" | "skipped" | "flaky" | "unexpected";
  annotations?: Annotation[];
  path?: string[];
}

/** Build the subset of Playwright's JSON reporter shape the script reads. */
function makeReport(tests: FixtureTest[], unexpected = 0) {
  const files = new Map<string, any>();

  for (const test of tests) {
    const file = test.file ?? "e2e/example.spec.ts";
    let fileSuite = files.get(file);
    if (!fileSuite) {
      fileSuite = {
        title: file.split("/").pop(),
        file,
        line: 0,
        column: 0,
        specs: [],
        suites: [],
      };
      files.set(file, fileSuite);
    }

    let container = fileSuite;
    for (const title of test.path ?? []) {
      let suite = container.suites.find((entry: any) => entry.title === title);
      if (!suite) {
        suite = { title, specs: [], suites: [] };
        container.suites.push(suite);
      }
      container = suite;
    }

    container.specs.push({
      title: test.title,
      ok: test.status !== "unexpected",
      tags: [],
      file,
      line: test.line ?? 1,
      column: 0,
      tests: [
        {
          timeout: 30_000,
          annotations: test.annotations ?? [],
          expectedStatus: "passed",
          projectId: "",
          projectName: test.project ?? "chromium",
          results: [],
          status: test.status,
        },
      ],
    });
  }

  return {
    config: {},
    suites: [...files.values()],
    errors: [],
    stats: {
      expected: tests.length - unexpected,
      skipped: 0,
      flaky: 0,
      unexpected,
    },
  };
}

const skippedTest: FixtureTest = {
  file: "e2e/example.spec.ts",
  line: 12,
  title: "a capability-only test",
  status: "skipped",
  annotations: [
    { type: "skip", description: "fake media device is Chromium-only" },
  ],
};

function baselineFor(test: FixtureTest = skippedTest) {
  return {
    chromium: [
      {
        file: test.file,
        line: test.line,
        title: test.title,
        path: test.path ?? [],
        reason:
          test.annotations?.find((a) => a.type === "skip")?.description ?? "",
        review: false,
      },
    ],
  };
}

describe("e2e-report skip ratchet", () => {
  it("counts a skip annotation and ignores a serial cascade skip", () => {
    const report = makeReport([
      skippedTest,
      {
        title: "after a failed serial test",
        line: 20,
        status: "skipped",
        annotations: [{ type: "serial", description: "" }],
        path: ["serial group"],
      },
      { title: "passes", line: 30, status: "expected" },
    ]);

    expect(collectSkipped(report).map((test) => test.title)).toEqual([
      "a capability-only test",
    ]);
  });

  it("fails on a skipped test that is not in the baseline", () => {
    const analysis = compare(makeReport([skippedTest]), { chromium: [] });

    expect(analysis.newSkips.map((test) => test.title)).toEqual([
      "a capability-only test",
    ]);
    expect(analysis.violations.length).toBeGreaterThan(0);
  });

  it("passes when the skip is pinned", () => {
    const analysis = compare(makeReport([skippedTest]), baselineFor());

    expect(analysis.violations).toEqual([]);
  });

  it("fails on a baseline entry that is no longer skipped", () => {
    const report = makeReport([
      { ...skippedTest, status: "expected", annotations: [] },
    ]);
    const analysis = compare(report, baselineFor());

    expect(analysis.stale).toHaveLength(1);
    expect(analysis.stale[0].title).toBe("a capability-only test");
  });

  it("does not judge stale entries on a run that did not finish", () => {
    const report = makeReport(
      [{ ...skippedTest, status: "unexpected", annotations: [] }],
      1,
    );
    const analysis = compare(report, baselineFor());

    expect(analysis.complete).toBe(false);
    expect(analysis.stale).toEqual([]);
  });

  it("fails on a skip with no written reason", () => {
    const report = makeReport([
      { ...skippedTest, annotations: [{ type: "skip", description: "" }] },
    ]);
    const analysis = compare(report, { chromium: [] });

    expect(analysis.reasonless).toHaveLength(1);
  });

  it("writes the reason and keeps projects that were not in this run", () => {
    const next = buildBaseline(makeReport([skippedTest]), {
      firefox: [
        {
          file: "e2e/other.spec.ts",
          line: 1,
          title: "firefox-only skip",
          path: [],
          reason: "browser",
          review: false,
        },
      ],
    });

    expect(next.chromium).toHaveLength(1);
    expect(next.chromium[0].reason).toBe("fake media device is Chromium-only");
    expect(next.chromium[0].review).toBe(false);
    expect(next.firefox).toHaveLength(1);
  });

  it("separates capability guards from skips that hide a missing surface", () => {
    expect(isReviewReason("fake media device is Chromium-only")).toBe(false);
    expect(
      isReviewReason("chromium clocks out on screen in the test above"),
    ).toBe(false);
    expect(isReviewReason("Teachers page not available")).toBe(true);
    expect(isReviewReason("Export button not found")).toBe(true);
  });

  it("renders the flaky section, grouped skips and the AI disclosure", () => {
    const report = makeReport([
      skippedTest,
      {
        title: "hides a missing page",
        line: 40,
        status: "skipped",
        annotations: [
          { type: "skip", description: "Teachers page not available" },
        ],
      },
      { title: "flaked", line: 50, status: "flaky" },
    ]);
    const body = renderComment(compare(report, baselineFor()));

    expect(body.startsWith(MARKER)).toBe(true);
    expect(body).toContain("Perlu diselidiki dan diperbaiki: flaky (1)");
    expect(body).toContain("### Sah (1)");
    expect(body).toContain("### Perlu ditinjau (1)");
    expect(body).toContain("Teachers page not available");
    expect(body).toContain("_Dibuat oleh agen AI (cipansor-bot)._");
  });

  it("exits 1 from the CLI on a new skip and on a stale entry", () => {
    const dir = tempDir();
    try {
      const results = join(dir, "results.json");
      const baseline = join(dir, "baseline.json");
      const script = join(__dirname, "e2e-report.mjs");
      const run = () =>
        spawnSync(
          process.execPath,
          [script, "--results", results, "--baseline", baseline],
          { cwd: WEB_ROOT, encoding: "utf8", timeout: 30_000 },
        );

      writeFileSync(results, JSON.stringify(makeReport([skippedTest])));
      writeFileSync(baseline, JSON.stringify({ chromium: [] }));
      const added = run();
      expect(added.status).toBe(1);
      expect(added.stderr).toContain("skip baru");

      writeFileSync(
        results,
        JSON.stringify(
          makeReport([{ ...skippedTest, status: "expected", annotations: [] }]),
        ),
      );
      writeFileSync(baseline, JSON.stringify(baselineFor()));
      const removed = run();
      expect(removed.status).toBe(1);
      expect(removed.stderr).toContain("baseline basi");

      writeFileSync(results, JSON.stringify(makeReport([skippedTest])));
      const clean = run();
      expect(clean.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pins three projects and gives every baseline entry a reason", () => {
    for (const project of ["chromium", "firefox", "webkit"]) {
      expect(Array.isArray(BASELINE[project]), `${project} baseline`).toBe(
        true,
      );
      expect(
        BASELINE[project].length,
        `${project} baseline is not empty`,
      ).toBeGreaterThan(0);
    }

    const entries = ["chromium", "firefox", "webkit"].flatMap(
      (project) => BASELINE[project],
    );
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.file, JSON.stringify(entry)).toMatch(/^e2e\/.+\.spec\.ts$/);
      expect(entry.reason.trim(), JSON.stringify(entry)).not.toBe("");
      expect(typeof entry.review, JSON.stringify(entry)).toBe("boolean");
    }
  });
});

describe("e2e-report workflow", () => {
  const workflow = readFileSync(
    join(REPO_ROOT, ".github", "workflows", "e2e-tests.yml"),
    "utf8",
  );

  it("no longer uses the third-party comment action", () => {
    expect(workflow).not.toContain("daun/playwright-report-comment");
  });

  it("comments with the cipansor-bot token through gh, updating one comment", () => {
    expect(workflow).toContain(
      "GH_TOKEN: ${{ secrets.CIPANSOR_BOT_TOKEN || github.token }}",
    );
    expect(workflow).toContain(
      "node apps/web/scripts/e2e-report.mjs --comment",
    );
    expect(workflow).toContain("gh pr comment");
    expect(workflow).toContain("issues/comments/$id");
    expect(workflow).toContain("-X PATCH");
  });

  it("keeps the cosmetic comment step from failing the gate", () => {
    const start = workflow.indexOf("- name: Comment PR with test results");
    expect(start).toBeGreaterThan(-1);
    const nextStep = workflow.indexOf("\n      - name:", start + 1);
    const block = workflow.slice(start, nextStep === -1 ? undefined : nextStep);
    expect(block).toContain("continue-on-error: true");
  });

  it("runs the ratchet after the tests in every job", () => {
    expect(
      workflow.match(/node apps\/web\/scripts\/e2e-report\.mjs/g)?.length,
    ).toBeGreaterThanOrEqual(3);
  });
});

function runPlaywright(
  cwd: string,
  config: string,
  env: Record<string, string>,
) {
  return spawnSync(
    process.execPath,
    [PLAYWRIGHT_CLI, "test", "--config", config],
    {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, ...env },
    },
  );
}

function tempDir() {
  const root = join(WEB_ROOT, "test-results");
  mkdirSync(root, { recursive: true });
  return mkdtempSync(join(root, "e2e-report-test-"));
}

describe("failOnFlakyTests", () => {
  it("is read from the real playwright.config.ts only when CI is set", () => {
    const dir = tempDir();
    try {
      writeFileSync(
        join(dir, "probe.spec.ts"),
        'import { test, expect } from "@playwright/test";\ntest("passes", () => expect(1).toBe(1));\n',
      );
      writeFileSync(
        join(dir, "wrapper.config.ts"),
        [
          `import base from ${JSON.stringify(join(WEB_ROOT, "playwright.config.ts"))};`,
          "export default {",
          "  ...base,",
          `  testDir: ${JSON.stringify(dir)},`,
          "  globalSetup: undefined,",
          "  globalTeardown: undefined,",
          "  webServer: undefined,",
          `  outputDir: ${JSON.stringify(join(dir, "test-results"))},`,
          `  reporter: [["json", { outputFile: ${JSON.stringify(join(dir, "results.json"))} }]],`,
          '  projects: [{ name: "probe" }],',
          "  retries: 0,",
          "};",
        ].join("\n"),
      );

      const withCi = runPlaywright(dir, "wrapper.config.ts", { CI: "true" });
      expect(withCi.status, withCi.stdout + withCi.stderr).toBe(0);
      const ciReport = JSON.parse(
        readFileSync(join(dir, "results.json"), "utf8"),
      );
      expect(ciReport.config.failOnFlakyTests).toBe(true);

      const withoutCi = runPlaywright(dir, "wrapper.config.ts", { CI: "" });
      expect(withoutCi.status, withoutCi.stdout + withoutCi.stderr).toBe(0);
      const localReport = JSON.parse(
        readFileSync(join(dir, "results.json"), "utf8"),
      );
      expect(localReport.config.failOnFlakyTests).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("makes a fail-then-pass test exit 1, and only then", () => {
    const dir = tempDir();
    try {
      writeFileSync(
        join(dir, "flaky.spec.ts"),
        [
          'import { test } from "@playwright/test";',
          'test("fails once then passes", ({}, testInfo) => {',
          '  if (testInfo.retry === 0) throw new Error("first attempt");',
          "});",
        ].join("\n"),
      );

      for (const [file, flag, expected] of [
        ["off.config.ts", "false", 0],
        ["on.config.ts", "true", 1],
      ] as const) {
        writeFileSync(
          join(dir, file),
          [
            'import { defineConfig } from "@playwright/test";',
            "export default defineConfig({",
            `  testDir: ${JSON.stringify(dir)},`,
            `  outputDir: ${JSON.stringify(join(dir, `out-${file}`))},`,
            "  retries: 1,",
            `  failOnFlakyTests: ${flag},`,
            '  reporter: [["line"]],',
            "});",
          ].join("\n"),
        );
        const run = runPlaywright(dir, file, { CI: "" });
        expect(run.status, `${file}\n${run.stdout}${run.stderr}`).toBe(
          expected,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
