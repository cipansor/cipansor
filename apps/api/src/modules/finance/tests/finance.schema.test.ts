import { describe, expect, it } from 'vitest';
import {
  createInvoiceSchema,
  createPaymentSchema,
  createPaymentTypeSchema,
  submitPaymentProofSchema,
  updateInvoiceSchema,
} from '../finance.schema';

// A bill's deadline is a calendar day, not an instant. The contract accepts
// "YYYY-MM-DD" (what the web date inputs send and what the Swagger says is a
// `format: date`), and refuses a full timestamp — accepting one would let the
// writer silently truncate a time the caller meant.
describe('invoice deadline is a calendar day', () => {
  const base = {
    studentId: '11111111-1111-4111-8111-111111111111',
    paymentTypeId: '22222222-2222-4222-8222-222222222222',
    amount: 350000,
  };

  it('accepts a date-only deadline on create', () => {
    expect(createInvoiceSchema.safeParse({ ...base, dueDate: '2026-08-10' }).success).toBe(true);
  });

  it('refuses an instant on create', () => {
    // The reviewer's example: a caller sends a time, and it would be dropped.
    const parsed = createInvoiceSchema.safeParse({
      ...base,
      dueDate: '2026-08-10T12:00:00.000Z',
    });
    expect(parsed.success).toBe(false);
  });

  it('accepts a date-only deadline on update and refuses an instant', () => {
    expect(updateInvoiceSchema.safeParse({ dueDate: '2026-08-10' }).success).toBe(true);
    expect(updateInvoiceSchema.safeParse({ dueDate: '2026-08-10T12:00:00Z' }).success).toBe(false);
  });
});

// A receipt prints whole rupiah, so money that carries sen must never reach a
// Payment or an Invoice: it would be stored as one amount and printed as
// another (#1188).
describe('money is whole rupiah', () => {
  const ids = {
    studentId: '11111111-1111-4111-8111-111111111111',
    paymentTypeId: '22222222-2222-4222-8222-222222222222',
    invoiceId: '33333333-3333-4333-8333-333333333333',
    unitId: '44444444-4444-4444-8444-444444444444',
  };

  it('accepts whole rupiah', () => {
    expect(
      createPaymentSchema.safeParse({ invoiceId: ids.invoiceId, amount: 150000, method: 'CASH' })
        .success
    ).toBe(true);
    expect(
      submitPaymentProofSchema.safeParse({
        amount: 150000,
        method: 'BANK_TRANSFER',
        proofUrl: 'https://example.test/proof.jpg',
      }).success
    ).toBe(true);
  });

  it('refuses a payment with sen', () => {
    for (const amount of [150000.5, 41666.63, 0.01]) {
      expect(
        createPaymentSchema.safeParse({ invoiceId: ids.invoiceId, amount, method: 'CASH' }).success
      ).toBe(false);
    }
  });

  it('refuses a transfer proof with sen', () => {
    const parsed = submitPaymentProofSchema.safeParse({
      amount: 150000.5,
      method: 'BANK_TRANSFER',
      proofUrl: 'https://example.test/proof.jpg',
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0].message).toMatch(/whole rupiah/);
    }
  });

  it('refuses a bill, a bill update or a payment type with sen', () => {
    expect(
      createInvoiceSchema.safeParse({
        ...ids,
        amount: 333333.33,
        dueDate: '2026-08-10',
      }).success
    ).toBe(false);
    expect(updateInvoiceSchema.safeParse({ amount: 333333.33 }).success).toBe(false);
    expect(
      createPaymentTypeSchema.safeParse({
        unitId: ids.unitId,
        name: 'SPP',
        code: 'SPP',
        amount: 500000.5,
      }).success
    ).toBe(false);
  });
});
