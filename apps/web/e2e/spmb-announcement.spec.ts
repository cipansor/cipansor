/**
 * The SPMB announcement on the public site: a banner under the header, and a
 * dialog that opens once, a few seconds in.
 *
 * What it says is derived from the units' intakes, so "a registration is open"
 * is the trigger. This spec creates its own open period (and deletes it), so it
 * does not depend on whatever the seed happens to have open on the day it runs.
 *
 * The component steps aside under browser automation (`navigator.webdriver`)
 * unless `localStorage["spmb-announcement-force"]` is "1", so the rest of the
 * e2e suite — which is not about this notice — is not raced by a dialog five
 * seconds into a page load. This spec sets that flag; one test proves the guard
 * itself.
 *
 * WRITES one period, then deletes it; skipped against a production API.
 */
import { test, expect, type Page } from "@playwright/test";
import { DEMO_ACCOUNTS } from "../../../packages/shared/src/types/demo-accounts";
import { apiLogin, apiRequest, type AuthSession } from "./helpers/auth-api";
import { isProductionApi } from "./helpers/api-env";

const SUPER = DEMO_ACCOUNTS.find((a) => a.roleCode === "SUPER_ADMIN")!;

/** A WIB calendar day, `offset` days from today. */
const wibDay = (offset: number) =>
  new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);

/**
 * Load the origin once, turn the notice back on for this context, and leave the
 * caller to navigate where it means to test. localStorage is per-origin, so the
 * flag set here is seen by the next `goto`.
 */
async function arm(page: Page) {
  await page.goto("/");
  await page.evaluate(() =>
    localStorage.setItem("spmb-announcement-force", "1"),
  );
}

test.describe("Pengumuman SPMB di situs publik", () => {
  test.describe.configure({ mode: "serial" });
  let admin: AuthSession;
  let periodId = "";
  const runId = `e2e-${Date.now()}`;

  test.beforeAll(async () => {
    test.skip(await isProductionApi(), "API produksi; uji ini menulis data");
    admin = await apiLogin(SUPER);
    const units = (
      await apiRequest<{ data: Array<{ id: string; type: string }> }>(
        admin,
        "GET",
        "/units",
      )
    ).data;
    const tk = units.find((u) => u.type === "TK_QURAN")!;
    const year = (
      await apiRequest<{ data: Array<{ id: string }> }>(
        admin,
        "GET",
        "/academic-years?limit=1",
      )
    ).data[0];
    const { data } = await apiRequest<{ data: { id: string } }>(
      admin,
      "POST",
      "/admissions/periods",
      {
        unitId: tk.id,
        academicYearId: year.id,
        name: `SPMB ${runId}`,
        startDate: wibDay(-1),
        endDate: wibDay(30),
        registrationFee: 0,
      },
    );
    periodId = data.id;
  });

  test.afterAll(async () => {
    if (!admin || !periodId) return;
    const period = await apiRequest<{ data: { waves: Array<{ id: string }> } }>(
      admin,
      "GET",
      `/admissions/periods/${periodId}`,
    ).catch(() => null);
    for (const w of period?.data.waves ?? []) {
      await apiRequest(admin, "DELETE", `/admissions/waves/${w.id}`).catch(
        () => undefined,
      );
    }
    await apiRequest(admin, "DELETE", `/admissions/periods/${periodId}`).catch(
      () => undefined,
    );
  });

  test("stays out of the way of unrelated runs under automation", async ({
    page,
  }) => {
    // No `arm`: this is the default a spec that is not about the notice sees.
    await page.goto("/");
    await expect(page.getByTestId("spmb-announcement-banner")).toHaveCount(0);
    // Past the dialog delay, and still nothing.
    await page.waitForTimeout(6000);
    await expect(page.getByTestId("spmb-announcement-dialog")).toHaveCount(0);
  });

  test("the server-rendered banner is hidden before paint, so nothing shifts", async ({
    page,
  }) => {
    // No `arm`. The banner is server-rendered (point 3), but the guard that
    // keeps it out of unrelated specs is client-only — so without the pre-paint
    // script in the root layout the banner was painted and then removed on
    // hydration, pushing the hero up ~52px while Playwright sat between its
    // stability check and its click. The landing spec's "Daftar SPMB" link
    // missed exactly so, intermittently. The script adds a root class that
    // hides the banner from the first paint; this proves the class is there,
    // the banner never paints, and no layout shift follows.
    await page.addInitScript(() => {
      (window as unknown as { __shift: number }).__shift = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const entry = e as PerformanceEntry & {
            hadRecentInput: boolean;
            value: number;
          };
          if (!entry.hadRecentInput) {
            (window as unknown as { __shift: number }).__shift += entry.value;
          }
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const response = await page.goto("/");
    const html = (await response?.text()) ?? "";
    // The server did render it — the hiding is the client's first-paint job,
    // not the server omitting it.
    expect(html).toContain("spmb-announcement-banner");
    await expect
      .poll(() =>
        page.evaluate(() =>
          document.documentElement.classList.contains("spmb-under-automation"),
        ),
      )
      .toBe(true);
    await expect(page.getByTestId("spmb-announcement-banner")).toBeHidden();
    await page.waitForTimeout(6000);
    const cls = await page.evaluate(
      () => (window as unknown as { __shift: number }).__shift,
    );
    expect(cls).toBeLessThan(0.01);
  });

  test("shows a banner under the header when a unit is open", async ({
    page,
  }) => {
    await arm(page);
    await page.goto("/");
    const banner = page.getByTestId("spmb-announcement-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Pendaftaran SPMB");
    await expect(
      banner.getByRole("link", { name: "Daftar sekarang" }),
    ).toHaveAttribute("href", "/public/spmb");
  });

  test("the banner clears the fixed navbar on the homepage and an inner page", async ({
    page,
  }) => {
    // Point 1 of the review: the banner is the first child of `<main>`, so on a
    // fresh (unscrolled) page its top must sit at or below the fixed navbar's
    // bottom edge — never behind it — on both the homepage and a `PublicPage`.
    await arm(page);
    for (const path of ["/", "/profil"]) {
      await page.goto(path);
      const banner = page.getByTestId("spmb-announcement-banner");
      await expect(banner).toBeVisible();
      const bannerBox = await banner.boundingBox();
      const navBox = await page.locator("header.fixed").first().boundingBox();
      expect(bannerBox, `banner box on ${path}`).not.toBeNull();
      expect(navBox, `navbar box on ${path}`).not.toBeNull();
      // 1px tolerance for sub-pixel rounding.
      expect(bannerBox!.y).toBeGreaterThanOrEqual(navBox!.height - 1);
    }
  });

  test("shows the banner on an inner public page too", async ({ page }) => {
    await arm(page);
    await page.goto("/profil");
    await expect(page.getByTestId("spmb-announcement-banner")).toBeVisible();
  });

  test("the banner is in the first paint, so the page does not shift", async ({
    page,
  }) => {
    // Point 3 of the review: rendering the banner only after the client query
    // resolved left it out of the first paint, and inserting it pushed the page
    // down — a measured CLS of 0.035 on `/`, `/profil` and `/wakaf-infaq`.
    // The server now fetches the intakes and renders the banner into the HTML;
    // this drives a real load and asserts the banner is in the server response
    // *and* that no layout shift follows.
    await arm(page);
    await page.addInitScript(() => {
      (window as unknown as { __shift: number }).__shift = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const entry = e as PerformanceEntry & {
            hadRecentInput: boolean;
            value: number;
          };
          if (!entry.hadRecentInput) {
            (window as unknown as { __shift: number }).__shift += entry.value;
          }
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const response = await page.goto("/");
    const html = (await response?.text()) ?? "";
    expect(html).toContain("spmb-announcement-banner");
    await expect(page.getByTestId("spmb-announcement-banner")).toBeVisible();
    // Well past the dialog delay, so a late insertion would have shifted by now.
    await page.waitForTimeout(6000);
    const cls = await page.evaluate(
      () => (window as unknown as { __shift: number }).__shift,
    );
    expect(cls).toBeLessThan(0.01);
  });

  test("shows the banner — but no dialog — on the donation page", async ({
    page,
  }) => {
    // /wakaf-infaq builds its own chrome, so it mounts the banner by hand with
    // `withDialog={false}`: a five-second dialog must not interrupt giving.
    await arm(page);
    await page.goto("/wakaf-infaq");
    await expect(page.getByTestId("spmb-announcement-banner")).toBeVisible();
    await page.waitForTimeout(6000);
    await expect(page.getByTestId("spmb-announcement-dialog")).toHaveCount(0);
  });

  test("opens the dialog a few seconds in, not at once", async ({ page }) => {
    await arm(page);
    await page.goto("/");
    const dialog = page.getByTestId("spmb-announcement-dialog");
    await expect(dialog).toHaveCount(0);
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toContainText("SPMB");
  });

  test("dismissing the banner keeps it hidden on the next visit", async ({
    page,
  }) => {
    await arm(page);
    await page.goto("/");
    const banner = page.getByTestId("spmb-announcement-banner");
    await expect(banner).toBeVisible();
    await banner.getByRole("button", { name: "Tutup pengumuman" }).click();
    await expect(banner).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("spmb-announcement-banner")).toHaveCount(0);
  });

  test("the dialog appears once a visit, not on every page", async ({
    page,
  }) => {
    await arm(page);
    await page.goto("/");
    await expect(page.getByTestId("spmb-announcement-dialog")).toBeVisible({
      timeout: 10_000,
    });
    // Unanswered, it used to return five seconds into every page.
    await page.goto("/profil");
    await page.waitForTimeout(7_000);
    await expect(page.getByTestId("spmb-announcement-dialog")).toHaveCount(0);
  });

  test("the dialog is a card at the bottom that never hides keyboard focus", async ({
    page,
  }) => {
    // Decided 2026-10-09: centred, the dialog covered the reading area and
    // hid five links a keyboard user tabbed to (WCAG 2.2 SC 2.4.11). This
    // walks the page with Tab and fails if any focused element is entirely
    // under the card — moving it back to the middle turns this red.
    test.setTimeout(90_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await arm(page);
    await page.goto("/profil");
    const dialog = page.getByTestId("spmb-announcement-dialog");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    // The card slides in over 200 ms; a boundingBox read mid-animation reports
    // a y still on its way up. Measure the settled card.
    await dialog.evaluate(async (element) => {
      await Promise.all(
        element
          .getAnimations({ subtree: true })
          .map((animation) => animation.finished.catch(() => undefined)),
      );
    });
    const box = (await dialog.boundingBox())!;
    expect(box.y).toBeGreaterThan(900 / 2);
    expect(box.x).toBeLessThan(1280 / 2);

    const hidden: string[] = [];
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Tab");
      const under = await page.evaluate(async () => {
        const card = document.querySelector(
          '[data-testid="spmb-announcement-dialog"]',
        );
        if (!card) return null;
        const deadline = performance.now() + 500;
        for (;;) {
          const el = document.activeElement as HTMLElement | null;
          if (!el || card.contains(el) || el === document.body) return null;
          const b = el.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          const inside =
            b.width > 0 &&
            b.left >= c.left &&
            b.right <= c.right &&
            b.top >= c.top &&
            b.bottom <= c.bottom;
          // `useReserveBottom` scrolls the focused content clear of the card.
          // Under load that scroll lands a frame or two after Tab; sampling at
          // once recorded a link mid-scroll ("Kegiatan", WebKit, #1165). Wait
          // for the settled position and report only an overlap still there.
          if (!inside) return null;
          if (performance.now() >= deadline) {
            return (el.innerText || el.tagName).slice(0, 40);
          }
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
        }
      });
      if (under) hidden.push(under);
    }
    expect(hidden).toEqual([]);
  });

  test("a click on a footer link beside the card still navigates", async ({
    page,
  }) => {
    // A pointer press focuses its target before the button is released. The
    // focus handler used to check only the vertical span, so a footer link
    // level with the card but beside it was scrolled up under the pointer and
    // the click landed on whatever replaced it (#1177). The unit column is
    // beside the card at 1280 px, so this drives a real click on it.
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await arm(page);
    await page.goto("/profil");
    const dialog = page.getByTestId("spmb-announcement-dialog");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    const card = (await dialog.boundingBox())!;

    // The lowest unit link: scrolling to the bottom leaves it inside the
    // viewport with the card still open above it.
    const link = page.locator('footer a[href^="/unit/"]').last();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const box = (await link.boundingBox())!;
    if (box.y < card.y || box.y + box.height > card.y + card.height) {
      await page.evaluate(
        (delta) => window.scrollBy(0, delta),
        box.y - (card.y + 8),
      );
    }

    const aligned = (await link.boundingBox())!;
    // Precondition: level with the card, but entirely beside it.
    expect(aligned.y).toBeGreaterThanOrEqual(card.y);
    expect(aligned.y).toBeLessThan(card.y + card.height);
    expect(aligned.x).toBeGreaterThan(card.x + card.width);

    const href = await link.getAttribute("href");
    await link.click();
    await expect(page).toHaveURL(new RegExp(`${href}$`));
  });

  test("a Tab press on the page does not dismiss the dialog", async ({
    page,
  }) => {
    await arm(page);
    await page.goto("/");
    const dialog = page.getByTestId("spmb-announcement-dialog");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    // Focus moving to the page used to close it and record a dismissal.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(dialog).toBeVisible();
    expect(
      await page.evaluate(() =>
        localStorage.getItem("spmb-announcement-dialog"),
      ),
    ).toBeNull();
  });

  test("'Nanti saja' closes it for the visit; the X closes it for the intake", async ({
    page,
  }) => {
    await arm(page);
    await page.goto("/");
    const dialog = page.getByTestId("spmb-announcement-dialog");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole("button", { name: "Nanti saja" }).click();
    await expect(dialog).toHaveCount(0);

    // The next visit (a new session) brings it back…
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await dialog.getByRole("button", { name: "Tutup pengumuman" }).click();
    await expect(dialog).toHaveCount(0);

    // …and once closed with the X it stays closed, visit after visit.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await page.waitForTimeout(7_000);
    await expect(dialog).toHaveCount(0);
  });

  test("the banner's link reaches the SPMB page", async ({ page }) => {
    await arm(page);
    await page.goto("/");
    await page
      .getByTestId("spmb-announcement-banner")
      .getByRole("link", { name: "Daftar sekarang" })
      .click();
    await expect(page).toHaveURL(/\/public\/spmb/);
  });
});
