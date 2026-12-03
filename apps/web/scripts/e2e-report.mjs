#!/usr/bin/env node
/**
 * E2E result report and skip ratchet.
 *
 * Playwright records three kinds of tests that do not simply pass:
 *
 *   - `flaky`   — failed at least once and passed on retry. `failOnFlakyTests`
 *                 in `playwright.config.ts` makes the run fail; this script
 *                 names them so the comment says what to investigate.
 *   - `skipped` — carries a `skip` annotation with the reason. The set is
 *                 pinned per project in `e2e-report.baseline.json`; a skip not
 *                 in the baseline fails, and a baseline entry that is no longer
 *                 skipped also fails (the ratchet may only shrink).
 *   - serial cascade — a test Playwright skipped because an earlier test in a
 *                 `mode: "serial"` group failed. It has a `serial` annotation
 *                 and NO `skip` annotation, so it is not a decision to skip and
 *                 is deliberately not counted.
 *
 *   node scripts/e2e-report.mjs                    # check the ratchet
 *   node scripts/e2e-report.mjs --comment          # markdown for a PR comment
 *   node scripts/e2e-report.mjs --update-baseline  # accept the current skips
 *
 * `--results` and `--baseline` override the default paths. `--update-baseline`
 * only rewrites the projects present in the report; the other projects keep
 * their entries, so the three browsers can be generated one run at a time.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const MARKER = "<!-- e2e-report -->";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_RESULTS = join(WEB_ROOT, "test-results", "results.json");
const DEFAULT_BASELINE = join(WEB_ROOT, "scripts", "e2e-report.baseline.json");

const BASELINE_COMMENT =
  "Skip ratchet for the Playwright suite, one list per project. Every entry is a " +
  "test the suite decides to skip, with the reason from its `skip` annotation. " +
  "It may only shrink: a new skip fails the E2E gate, and an entry that is no " +
  "longer skipped must be removed. Regenerate with " +
  "`node scripts/e2e-report.mjs --update-baseline` after a run of that project.";

/** Browser capability, production-API guards and cross-project isolation are
 *  legitimate reasons to skip. Everything else hides a page, control or row
 *  that should exist, so it is surfaced as "perlu ditinjau". */
const VALID_REASONS = [
  /\bchromium\b/i,
  /\bfirefox\b/i,
  /\bwebkit\b/i,
  /\bbrowser\b/i,
  /\bfake media device\b/i,
  /\bcamera\b/i,
  /\bAPI_URL\b.*\bproduksi\b/i,
  /\bproduction API\b/i,
  /\bwrites? a record\b/i,
  /\bwould write a record\b/i,
  /\bone financial period per unit and day\b/i,
];

/** @returns {boolean} */
export function isReviewReason(reason) {
  return !VALID_REASONS.some((pattern) => pattern.test(reason));
}

/** Paths in the JSON reporter are relative to apps/web; the HTML report's are
 *  relative to e2e/. Normalise both so a baseline generated from either matches. */
/** @returns {string} */
export function normalizeFile(file) {
  const path = String(file ?? "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!path) return "";
  if (path.startsWith("e2e/")) return path;
  return `e2e/${path}`;
}

function walkSuite(suite, parentPath, out) {
  const isFileSuite = parentPath === null;
  const path = isFileSuite ? [] : [...parentPath, suite.title];

  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const skip = (test.annotations ?? []).find(
        (annotation) => annotation.type === "skip",
      );
      const reason = String(skip?.description ?? "").trim();
      out.push({
        project: test.projectName || "default",
        file: normalizeFile(spec.file ?? suite.file),
        line: Number(spec.line ?? 0),
        title: spec.title ?? "",
        path,
        status: test.status ?? "unknown",
        skipped: test.status === "skipped",
        hasSkipAnnotation: Boolean(skip),
        reason,
        review: reason ? isReviewReason(reason) : false,
      });
    }
  }

  for (const child of suite.suites ?? []) walkSuite(child, path, out);
}

/** Every test in a Playwright JSON report, flattened with its project, file,
 *  describe path, status and skip reason. */
/** @returns {Array<any>} */
export function collectTests(report) {
  const out = [];
  for (const suite of report?.suites ?? []) walkSuite(suite, null, out);
  return out;
}

/** A skip is a test with a `skip` annotation. A serial cascade skip has only
 *  the `serial` annotation and is excluded here on purpose. */
/** @returns {Array<any>} */
export function collectSkipped(report) {
  return collectTests(report).filter(
    (test) => test.skipped && test.hasSkipAnnotation,
  );
}

/** @returns {Array<any>} */
export function collectFlaky(report) {
  return collectTests(report).filter((test) => test.status === "flaky");
}

/** @returns {string} */
export function entryKey(entry) {
  return [entry.file, (entry.path ?? []).join(" > "), entry.title].join("|");
}

function baselineEntries(baseline) {
  const out = {};
  for (const [project, entries] of Object.entries(baseline ?? {})) {
    if (project.startsWith("$")) continue;
    if (!Array.isArray(entries)) continue;
    out[project] = entries;
  }
  return out;
}

/**
 * Compare a run with the baseline.
 *
 * `stale` is only meaningful when the run finished: with `--max-failures` the
 * runner stops early and the tests it never reached are absent from the report,
 * which would otherwise look like "no longer skipped" and fail a job that is
 * already red for the real reason.
 */
export function compare(report, baseline = {}) {
  const tests = collectTests(report);
  const projects = [...new Set(tests.map((test) => test.project))].sort();
  const skipped = tests.filter(
    (test) => test.skipped && test.hasSkipAnnotation,
  );
  const flaky = tests.filter((test) => test.status === "flaky");
  const complete = Number(report?.stats?.unexpected ?? 0) === 0;
  const reasonless = skipped.filter((test) => !test.reason);
  const newSkips = [];
  const stale = [];
  const entries = baselineEntries(baseline);

  for (const project of projects) {
    const actual = skipped.filter((test) => test.project === project);
    const actualKeys = new Set(actual.map(entryKey));
    const pinned = entries[project] ?? [];
    const pinnedKeys = new Set(pinned.map(entryKey));

    for (const test of actual) {
      if (!pinnedKeys.has(entryKey(test))) newSkips.push(test);
    }
    if (complete) {
      for (const entry of pinned) {
        if (!actualKeys.has(entryKey(entry))) {
          stale.push({ ...entry, project });
        }
      }
    }
  }

  return {
    tests,
    projects,
    skipped,
    flaky,
    newSkips,
    stale,
    reasonless,
    complete,
    violations: [...newSkips, ...reasonless, ...stale],
  };
}

function entrySort(a, b) {
  return (
    a.file.localeCompare(b.file) ||
    a.line - b.line ||
    a.title.localeCompare(b.title)
  );
}

/** Build the next baseline from a report, preserving projects not in it. */
/** @returns {Record<string, any>} */
export function buildBaseline(report, previous = {}) {
  const tests = collectTests(report);
  const projects = [...new Set(tests.map((test) => test.project))].sort();
  const entries = baselineEntries(previous);

  for (const project of projects) {
    entries[project] = tests
      .filter(
        (test) =>
          test.project === project && test.skipped && test.hasSkipAnnotation,
      )
      .map((test) => ({
        file: test.file,
        line: test.line,
        title: test.title,
        path: test.path,
        reason: test.reason,
        review: test.review,
      }))
      .sort(entrySort);
  }

  const ordered = {};
  for (const project of ["chromium", "firefox", "webkit"]) {
    if (entries[project]) ordered[project] = entries[project];
  }
  for (const project of Object.keys(entries).sort()) {
    if (!(project in ordered)) ordered[project] = entries[project];
  }

  return { $comment: BASELINE_COMMENT, ...ordered };
}

function location(entry) {
  return `${entry.file}:${entry.line}`;
}

function projectSuffix(entry) {
  return entry.project ? ` (${entry.project})` : "";
}

function groupByReason(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const reason = entry.reason || "(tanpa alasan)";
    const group = groups.get(reason) ?? {
      reason,
      review: false,
      entries: [],
    };
    group.entries.push(entry);
    group.review ||= entry.review;
    groups.set(reason, group);
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(a.review) - Number(b.review) ||
      b.entries.length - a.entries.length ||
      a.reason.localeCompare(b.reason),
  );
}

/** @returns {string} */
export function renderComment(analysis) {
  const lines = [MARKER, "## Hasil E2E", ""];
  const flaky = analysis.flaky ?? [];
  const skipped = analysis.skipped ?? [];

  lines.push(`**Perlu diselidiki dan diperbaiki: flaky (${flaky.length})**`);
  if (flaky.length === 0) {
    lines.push("", "Tidak ada tes yang gagal lalu lulus di retry.");
  } else {
    for (const test of flaky) {
      lines.push(
        `- \`${location(test)}\` — ${test.title}${projectSuffix(test)}`,
      );
    }
  }

  const violations = analysis.violations ?? [];
  if (violations.length > 0) {
    lines.push("", "**Ratchet skip gagal**");
    if (analysis.newSkips?.length) {
      lines.push("", "Skip baru yang belum tercatat di baseline:");
      for (const test of analysis.newSkips) {
        lines.push(
          `- \`${location(test)}\` — ${test.title}${projectSuffix(test)} — ${
            test.reason || "tanpa alasan"
          }`,
        );
      }
    }
    if (analysis.reasonless?.length) {
      lines.push("", "Skip tanpa alasan tertulis:");
      for (const test of analysis.reasonless) {
        lines.push(
          `- \`${location(test)}\` — ${test.title}${projectSuffix(test)}`,
        );
      }
    }
    if (analysis.stale?.length) {
      lines.push(
        "",
        "Entri baseline yang sudah tidak dilewati (wajib dicabut):",
      );
      for (const entry of analysis.stale) {
        lines.push(
          `- \`${location(entry)}\` — ${entry.title}${projectSuffix(entry)}`,
        );
      }
    }
  } else if (analysis.complete === false) {
    lines.push(
      "",
      "_Pemeriksaan entri baseline yang basi dilewati: run ini belum selesai (ada tes gagal)._",
    );
  }

  const groups = groupByReason(skipped);
  const valid = groups.filter((group) => !group.review);
  const review = groups.filter((group) => group.review);
  const validCount = valid.reduce((n, group) => n + group.entries.length, 0);
  const reviewCount = review.reduce((n, group) => n + group.entries.length, 0);

  lines.push(
    "",
    `**Tes dilewati: ${skipped.length}** — sah ${validCount}, perlu ditinjau ${reviewCount}.`,
    "",
    "<details>",
    "<summary>Tes yang dilewati, dikelompokkan menurut alasannya</summary>",
  );

  const section = (title, items) => {
    lines.push(
      "",
      `### ${title} (${items.reduce((n, g) => n + g.entries.length, 0)})`,
    );
    if (items.length === 0) {
      lines.push("", "Tidak ada.");
      return;
    }
    for (const group of items) {
      lines.push("", `- ${group.reason} (${group.entries.length})`);
      for (const entry of group.entries) {
        lines.push(
          `  - \`${location(entry)}\` — ${entry.title}${projectSuffix(entry)}`,
        );
      }
    }
  };

  section("Sah", valid);
  section("Perlu ditinjau", review);
  lines.push("", "</details>", "", "_Dibuat oleh agen AI (cipansor-bot)._");
  return `${lines.join("\n")}\n`;
}

function printViolations(analysis) {
  if (analysis.violations.length === 0) {
    console.log(
      `e2e-report: ${analysis.skipped.length} skip sesuai baseline` +
        (analysis.flaky.length
          ? `, ${analysis.flaky.length} flaky perlu diselidiki`
          : "") +
        ".",
    );
    return;
  }

  console.error("e2e-report: ratchet skip gagal.");
  for (const test of analysis.newSkips) {
    console.error(
      `  skip baru: ${location(test)} — ${test.title}${projectSuffix(test)} — ${
        test.reason || "tanpa alasan"
      }`,
    );
  }
  for (const test of analysis.reasonless) {
    console.error(
      `  skip tanpa alasan: ${location(test)} — ${test.title}${projectSuffix(test)}`,
    );
  }
  for (const entry of analysis.stale) {
    console.error(
      `  baseline basi: ${location(entry)} — ${entry.title}${projectSuffix(entry)}`,
    );
  }
  if (!analysis.complete) {
    console.error(
      "  (entri basi tidak diperiksa karena run belum selesai; perbaiki kegagalan dulu)",
    );
  }
}

function parseArgs(argv) {
  const args = {
    results: DEFAULT_RESULTS,
    baseline: DEFAULT_BASELINE,
    updateBaseline: false,
    comment: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--results") args.results = resolve(argv[++i]);
    else if (arg === "--baseline") args.baseline = resolve(argv[++i]);
    else if (arg === "--update-baseline") args.updateBaseline = true;
    else if (arg === "--comment") args.comment = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function usage() {
  return [
    "Usage: node scripts/e2e-report.mjs [options]",
    "",
    "  --results <file>    Playwright JSON report (default: test-results/results.json)",
    "  --baseline <file>   skip baseline (default: scripts/e2e-report.baseline.json)",
    "  --update-baseline   accept the skips in this run for its project(s)",
    "  --comment           print a markdown PR comment body to stdout",
  ].join("\n");
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error.message}\n\n${usage()}`);
    process.exit(2);
  }

  if (args.help) {
    console.log(usage());
    return;
  }

  if (!existsSync(args.results)) {
    const message = `e2e-report: tidak ada hasil di ${args.results}; tidak ada yang diperiksa.`;
    if (args.comment) {
      process.stdout.write(
        `${MARKER}\n## Hasil E2E\n\nHasil E2E tidak tersedia (tidak ada \`results.json\`).\n\n_Dibuat oleh agen AI (cipansor-bot)._\n`,
      );
    } else {
      console.log(message);
    }
    return;
  }

  const report = JSON.parse(readFileSync(args.results, "utf8"));
  const previous = existsSync(args.baseline)
    ? JSON.parse(readFileSync(args.baseline, "utf8"))
    : {};

  if (args.updateBaseline) {
    const next = buildBaseline(report, previous);
    writeFileSync(args.baseline, `${JSON.stringify(next, null, 2)}\n`);
    const projects = Object.keys(next).filter((key) => !key.startsWith("$"));
    console.log(
      `e2e-report: baseline diperbarui untuk ${projects.join(", ")}.`,
    );
    return;
  }

  const analysis = compare(report, previous);
  if (args.comment) {
    process.stdout.write(renderComment(analysis));
    return;
  }

  printViolations(analysis);
  if (analysis.violations.length > 0) process.exitCode = 1;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main();
}
