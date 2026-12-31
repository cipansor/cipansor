import { test, expect } from "@playwright/test";
import {
  apiLogin,
  apiRequest,
  injectSession,
  SEED_USERS,
} from "./helpers/auth-api";
import { gotoAuthedPage } from "./helpers/page-helpers";

/**
 * Beranda wali (`/parent`) reads `GET /parent/dashboard`. It used to look each
 * child's figures up by `c.studentId`, a field the API never sends — the
 * summary carries `child.id` — so every tile fell back to `0` / `—` and the
 * "Harmony Asrama" tile showed even for a santri who lives in no asrama
 * (issue #869, decision K13).
 */
test.describe("Beranda wali — angka dari API, bukan karangan (#869)", () => {
  test("kartu anak menampilkan angka yang benar-benar dikirim /parent/dashboard", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const parent = await apiLogin(SEED_USERS.parent);

    // The API is the source of truth: read the child the page must render.
    const children = await apiRequest<{
      data: Array<{ id: string; name: string }>;
    }>(parent, "GET", "/parent/children");
    expect(children.data.length).toBeGreaterThan(0);
    const child = children.data[0];

    const dashboard = await apiRequest<{
      data: {
        children: Array<{
          child: { id: string };
          recentAttendance: Array<{ status: string }>;
          lastTahfidz: { juz: number } | null;
          memorizedJuz: number | null;
        }>;
      };
    }>(parent, "GET", "/parent/dashboard");
    const summary = dashboard.data.children.find(
      (c) => c.child.id === child.id,
    );
    expect(summary).toBeDefined();

    await injectSession(page, parent);
    await gotoAuthedPage(page, "/parent", /^Selamat Datang/);

    const card = page
      .getByText(child.name, { exact: false })
      .locator("xpath=ancestor::div[contains(@class,'rounded')][1]");
    await expect(card).toBeVisible();

    // Tahfidz must show the memorized total (`memorizedJuz`), not the last
    // setoran's juz number: the pre-fix page printed `lastTahfidz.juz`, so a
    // single ayah of juz 30 read as "30 Juz" (issue #869 review).
    if (summary!.memorizedJuz == null) {
      await expect(card.getByText(/Tahfidz:\s*—/)).toBeVisible();
    } else {
      await expect(
        card.getByText(new RegExp(`Tahfidz:\\s*${summary!.memorizedJuz} Juz`)),
      ).toBeVisible();
    }

    // The English label is gone; the tile is Indonesian and conditional.
    await expect(page.getByText("Harmony Asrama")).toHaveCount(0);
  });
});

/**
 * The bill card and the upload dialog offer the balance the API will accept
 * (#1188).
 *
 * A bill that carries sen can only be settled by its rounded amount. The
 * dialog prefilled the raw balance (`amount - paidAmount`), which
 * `submitPaymentProof` rejects as larger than the balance, while the card
 * printed the sen the parent cannot pay. The bill is served by the test, so
 * the sen are always there rather than depending on what the seed contains.
 */
test.describe("Tagihan wali — nominal bukti bayar = sisa yang dibulatkan", () => {
  const SEN_BILL = {
    id: "11111111-1111-4111-8111-111111111111",
    invoiceNumber: "INV-SEN-0001",
    amount: 41_666.63,
    paidAmount: 0,
    roundingAdjustment: 0,
    dueDate: new Date("2026-12-20T00:00:00.000Z").toISOString(),
    status: "PENDING",
    paymentType: { id: "t-1", name: "SPP Bulanan", code: "SPP" },
    payments: [],
    createdAt: new Date("2026-12-01T00:00:00.000Z").toISOString(),
  };

  test("kartu dan dialog memakai sisa tagihan yang dibulatkan", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const parent = await apiLogin(SEED_USERS.parent);

    await page.route("**/parent/children/*/finance*", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: {
            invoices: [SEN_BILL],
            summary: {
              totalInvoices: 1,
              totalAmount: 41_666.63,
              totalPaid: 0,
              totalOutstanding: 41_667,
              pendingCount: 1,
              overdueCount: 0,
            },
          },
        }),
      }),
    );

    await injectSession(page, parent);
    await gotoAuthedPage(page, "/parent/finance", "Keuangan");

    // The "Daftar Tagihan" card wraps the bill card, so both carry the invoice
    // number; the bill is the innermost one.
    const card = page
      .locator('[data-slot="card"]')
      .filter({ hasText: SEN_BILL.invoiceNumber })
      .last();
    await expect(card).toBeVisible();
    // Rp 41.667, the whole-rupiah figure the API settles the bill by.
    await expect(card.getByText("Sisa: Rp 41.667")).toBeVisible();

    await card.getByRole("button", { name: /Upload/ }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("#proof-amount")).toHaveValue("41667");
  });
});
