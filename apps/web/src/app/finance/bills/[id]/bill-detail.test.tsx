import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense, act } from "react";
import { invoiceFromApi, paymentFromApi } from "../../__fixtures__/invoice-api";

const mocks = vi.hoisted(() => ({
  createPayment: vi.fn(),
  bill: null as any,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/components/layout", () => ({
  MainLayout: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
vi.mock("@/hooks/use-finance", async (importOriginal) => {
  const idle = () => ({ mutateAsync: vi.fn(), isPending: false });
  return {
    ...(await importOriginal<typeof import("@/hooks/use-finance")>()),
    useBill: () => ({ data: mocks.bill, isLoading: false }),
    useCreatePayment: () => ({
      mutateAsync: mocks.createPayment,
      isPending: false,
    }),
    useDeletePayment: idle,
    useDeleteBill: idle,
  };
});

import BillDetailPage from "./page";

function billWithPayments() {
  return {
    ...invoiceFromApi,
    paidAmount: "200000",
    status: "PARTIAL",
    student: {
      ...invoiceFromApi.student!,
      unit: { id: "unit-smp", name: "SMP IT Cipansor" },
    },
    // GET /finance/invoices/:id carries the payments; there is no
    // /invoices/:id/payments route.
    payments: [
      { ...paymentFromApi("FINAL_APPROVED"), amount: "200000" },
      paymentFromApi("PENDING_VERIFICATION"),
    ],
  };
}

describe("bill detail", () => {
  beforeEach(() => {
    mocks.bill = billWithPayments();
    mocks.createPayment.mockReset();
    mocks.createPayment.mockResolvedValue({});
  });

  it("shows the bill's kind, period, santri and unit, and its payments with their status", async () => {
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <BillDetailPage params={Promise.resolve({ id: invoiceFromApi.id })} />
        </Suspense>,
      );
    });

    expect(screen.getByText("INV-202609-0412")).toBeDefined();
    expect(screen.getByText("SPP Bulanan")).toBeDefined();
    expect(screen.getByText("September 2026")).toBeDefined();
    expect(screen.getByText("Muhammad Rizky")).toBeDefined();
    expect(screen.getByText("SMP IT Cipansor")).toBeDefined();
    // 500.000 − 200.000 from Decimal strings, not string arithmetic.
    expect(screen.getByText(/300\.000/)).toBeDefined();
    expect(screen.getByText("Sah")).toBeDefined();
    expect(screen.getByText("Menunggu verifikasi TU")).toBeDefined();
    expect(screen.getAllByText("Transfer Bank").length).toBe(2);
  });

  it("records a fractional bill's balance as whole rupiah, never a fraction", async () => {
    // The API accepts whole rupiah only; an old bill with sen is settled by
    // paying its rounded balance, so the receipt prints no "undefined" (#1188).
    mocks.bill = {
      ...billWithPayments(),
      amount: "41666.63",
      paidAmount: "0",
      status: "PENDING",
      payments: [],
    };
    const user = userEvent.setup();
    await act(async () => {
      render(
        <Suspense fallback={null}>
          <BillDetailPage params={Promise.resolve({ id: invoiceFromApi.id })} />
        </Suspense>,
      );
    });

    await user.click(screen.getByRole("button", { name: /Catat Pembayaran/ }));
    await user.click(screen.getByRole("button", { name: /Bayar penuh/ }));
    await user.click(screen.getByRole("button", { name: "Simpan" }));

    expect(mocks.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 41667 }),
    );
  });
});
