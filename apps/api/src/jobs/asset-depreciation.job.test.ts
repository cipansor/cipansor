import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';

// `runMonthlyDepreciation` builds its period from the host clock. The API
// container sets no TZ, so `getFullYear()`/`getMonth()` read UTC: a run at
// 00:00–06:59 WIB (the first hours of the WIB month — and, on 1 January, the
// first hours of the WIB year) stamps the month that just ended. That string is
// both the reference written to the journal and the idempotence key, so the
// wrong month is stored and the "already ran this month?" check never matches
// the previous run, writing the same month's journal again.
//
// Same trap already fixed for the other monthly jobs (finance-billing.job.ts,
// spp-reminder.job.ts), which derive the month from `wibMonthYear`.

vi.mock('@/lib/prisma', () => ({
  prisma: {
    unit: { findMany: vi.fn() },
    setting: { findMany: vi.fn() },
    asset: { findMany: vi.fn() },
    journalEntry: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('@prisma/client', () => ({
  AssetStatus: {
    ACTIVE: 'ACTIVE',
    MAINTENANCE: 'MAINTENANCE',
    DAMAGED: 'DAMAGED',
    DISPOSED: 'DISPOSED',
  },
  Prisma: {
    Decimal: class Decimal {
      constructor(public readonly value: number) {}
    },
  },
}));

import { prisma } from '@/lib/prisma';
import { runMonthlyDepreciation } from './asset-depreciation.job';

const UNIT_ID = 'unit-1';
const ASSET_CODE = 'AST-001';

const assetFields = {
  id: 'asset-1',
  code: ASSET_CODE,
  name: 'Laptop',
  unitId: UNIT_ID,
  status: 'ACTIVE',
  purchasePrice: 12_000_000,
  residualValue: 0,
  usefulLife: 60,
  // Date-only column: its day is stored at midnight UTC.
  purchaseDate: new Date('2026-01-15T00:00:00.000Z'),
};

const asset = assetFields as never;

const createMany = vi.fn();

const prevTz = process.env.TZ;

describe('runMonthlyDepreciation stamps the WIB calendar month, not the UTC one', () => {
  beforeAll(() => {
    process.env.TZ = 'UTC';
    vi.useFakeTimers();
  });
  afterAll(() => {
    vi.useRealTimers();
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.unit.findMany).mockResolvedValue([{ id: UNIT_ID, name: 'SD IT' } as never]);
    vi.mocked(prisma.setting.findMany).mockResolvedValue([
      { key: 'DEPRECIATION_EXPENSE_ACCOUNT', value: 'acct-expense' },
      { key: 'ACCUMULATED_DEPRECIATION_ACCOUNT', value: 'acct-accum' },
    ] as never);
    vi.mocked(prisma.asset.findMany).mockResolvedValue([asset]);
    vi.mocked(prisma.journalEntry.findFirst).mockResolvedValue(null);
    vi.mocked(prisma.$transaction).mockImplementation((async (
      cb: (tx: unknown) => Promise<unknown>
    ) => cb({ journalEntry: { createMany } })) as never);
  });

  function referenceChecked() {
    return vi.mocked(prisma.journalEntry.findFirst).mock.calls[0][0]?.where?.reference;
  }

  function referencesWritten(): string[] {
    const rows = (createMany.mock.calls[0]?.[0]?.data ?? []) as Array<{ reference: string }>;
    return rows.map((r) => r.reference);
  }

  it('writes the August period at 2026-08-01 01:00 WIB (still 31 July UTC)', async () => {
    vi.setSystemTime(new Date('2026-07-31T18:00:00Z'));
    await runMonthlyDepreciation(UNIT_ID);

    expect(referenceChecked()).toBe(`DEPR-${ASSET_CODE}-2026-08`);
    expect(referencesWritten()).toEqual([
      `DEPR-${ASSET_CODE}-2026-08`,
      `DEPR-${ASSET_CODE}-2026-08`,
    ]);
  });

  it('rolls the year at 2026-01-01 01:00 WIB (still 31 December 2025 UTC)', async () => {
    // The purchase month itself is not depreciated, so the asset must predate
    // the period under test.
    vi.mocked(prisma.asset.findMany).mockResolvedValue([
      { ...assetFields, purchaseDate: new Date('2025-01-15T00:00:00.000Z') } as never,
    ]);
    vi.setSystemTime(new Date('2025-12-31T18:00:00Z'));
    await runMonthlyDepreciation(UNIT_ID);

    expect(referenceChecked()).toBe(`DEPR-${ASSET_CODE}-2026-01`);
    expect(referencesWritten()).toEqual([
      `DEPR-${ASSET_CODE}-2026-01`,
      `DEPR-${ASSET_CODE}-2026-01`,
    ]);
  });

  it('keeps the month mid-month, where the two calendars agree', async () => {
    vi.setSystemTime(new Date('2026-08-15T04:00:00Z'));
    await runMonthlyDepreciation(UNIT_ID);

    expect(referenceChecked()).toBe(`DEPR-${ASSET_CODE}-2026-08`);
  });

  it('skips an asset whose WIB month is already booked (idempotence)', async () => {
    vi.setSystemTime(new Date('2026-07-31T18:00:00Z'));
    vi.mocked(prisma.journalEntry.findFirst).mockResolvedValue({ id: 'j-1' } as never);

    await runMonthlyDepreciation(UNIT_ID);

    // The check queries the WIB month, and a hit means no journal is written.
    expect(referenceChecked()).toBe(`DEPR-${ASSET_CODE}-2026-08`);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });
});

describe('runMonthlyDepreciation books exactly the useful life, starting the month after purchase', () => {
  // Simulates the journal table: a reference already written is found by the
  // idempotence check, and a new row is recorded so later months see it.
  let booked: Set<string>;
  let written: Array<{ reference: string; debit: { value: number }; credit: { value: number } }>;

  beforeEach(() => {
    booked = new Set<string>();
    written = [];
    vi.mocked(prisma.journalEntry.findFirst).mockImplementation((async (args: {
      where: { reference: string };
    }) => (booked.has(args.where.reference) ? { id: 'existing' } : null)) as never);
    vi.mocked(prisma.$transaction).mockImplementation((async (
      cb: (tx: unknown) => Promise<unknown>
    ) =>
      cb({
        journalEntry: {
          createMany: async ({
            data,
          }: {
            data: Array<{ reference: string; debit: { value: number }; credit: { value: number } }>;
          }) => {
            for (const row of data) {
              booked.add(row.reference);
              written.push(row);
            }
          },
        },
      })) as never);
  });

  function useAsset(overrides: Partial<typeof assetFields>) {
    vi.mocked(prisma.asset.findMany).mockResolvedValue([{ ...assetFields, ...overrides } as never]);
  }

  it('books a 60-month asset on months 1..60 only (2026-02 … 2031-01)', async () => {
    useAsset({});
    for (let i = 0; i < 62; i++) {
      vi.setSystemTime(new Date(Date.UTC(2026, i, 15, 4)));
      await runMonthlyDepreciation(UNIT_ID);
    }

    const references = [...booked].sort();
    expect(references).toHaveLength(60);
    expect(references[0]).toBe(`DEPR-${ASSET_CODE}-2026-02`);
    expect(references[59]).toBe(`DEPR-${ASSET_CODE}-2031-01`);
  });

  it('books a one-month asset exactly once across January, February and March 2026', async () => {
    useAsset({ usefulLife: 1 });
    for (const runAt of ['2026-01-20T04:00:00Z', '2026-02-15T04:00:00Z', '2026-03-15T04:00:00Z']) {
      vi.setSystemTime(new Date(runAt));
      await runMonthlyDepreciation(UNIT_ID);
    }

    expect([...booked]).toEqual([`DEPR-${ASSET_CODE}-2026-02`]);
  });

  it('writes nothing in the purchase month or before it', async () => {
    useAsset({ purchaseDate: new Date('2026-03-10T00:00:00.000Z') });
    for (const runAt of ['2026-02-15T04:00:00Z', '2026-03-01T04:00:00Z', '2026-03-20T04:00:00Z']) {
      vi.setSystemTime(new Date(runAt));
      await runMonthlyDepreciation(UNIT_ID);
    }

    expect(written).toEqual([]);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('keeps the per-month amount at (cost - residual) / usefulLife', async () => {
    useAsset({});
    vi.setSystemTime(new Date('2026-02-15T04:00:00Z'));
    await runMonthlyDepreciation(UNIT_ID);

    expect(written).toHaveLength(2);
    const expense = written.find((row) => row.debit.value > 0);
    const accumulated = written.find((row) => row.credit.value > 0);
    expect(expense?.debit.value).toBe(200_000);
    expect(accumulated?.credit.value).toBe(200_000);
  });
});
