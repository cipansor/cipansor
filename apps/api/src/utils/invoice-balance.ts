import { Prisma } from '@prisma/client';

/**
 * One settlement rule for the rupiah the pesantren collects.
 *
 * A receipt prints no sen and `Intl` rounds half up, so bills are created in
 * whole rupiah — but legacy rows can still carry sen, and a payment is always
 * whole rupiah. That leaves two ways to be wrong: rounding the balance up
 * rejects the payment as larger than the balance, rounding it down leaves a
 * sub-rupiah debt that can never be paid. The rule here is the same one for
 * validation, status and the form: the balance is paid by its rounded amount,
 * and the sub-rupiah difference is written off (or absorbed) at settlement.
 */

/** A decimal amount as the whole rupiah a receipt would spell out. */
export function wholeRupiah(value: Prisma.Decimal | Prisma.Decimal.Value): Prisma.Decimal {
  return new Prisma.Decimal(value).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP);
}

export interface InvoiceBalanceFields {
  amount: Prisma.Decimal | Prisma.Decimal.Value;
  paidAmount: Prisma.Decimal | Prisma.Decimal.Value;
  roundingAdjustment?: Prisma.Decimal | Prisma.Decimal.Value | null;
}

/** What the invoice still asks for: amount, less payments, less the rounding
 *  adjustment an earlier settlement recorded. */
export function invoiceBalance(invoice: InvoiceBalanceFields): Prisma.Decimal {
  return new Prisma.Decimal(invoice.amount)
    .sub(invoice.paidAmount)
    .sub(invoice.roundingAdjustment ?? 0);
}

/** The whole-rupiah amount that settles the bill. Paying it clears the invoice
 *  even when the true balance ends in sen. */
export function settlementAmount(invoice: InvoiceBalanceFields): Prisma.Decimal {
  const balance = invoiceBalance(invoice);
  return balance.gt(0) ? wholeRupiah(balance) : new Prisma.Decimal(0);
}

/** The sub-rupiah remainder a settlement writes off, or `null` when the payment
 *  leaves a real balance. Bounded by the rounding itself: `settlementAmount`
 *  differs from the true balance by at most half a rupiah, so anything larger
 *  is a shortfall, not a rounding. */
export function roundingWriteOff(balanceAfter: Prisma.Decimal): Prisma.Decimal | null {
  // `settlementAmount` rounds half up, so a balance of exactly +0.5 is settled
  // by the next rupiah and must be written off; -0.5 is an overpayment that
  // needs no write-off at all. A symmetric `abs() <= 0.5` left the +0.5 case
  // as a debt the payer could not clear.
  return balanceAfter.gte(-0.5) && balanceAfter.lt(0.5) ? balanceAfter : null;
}
