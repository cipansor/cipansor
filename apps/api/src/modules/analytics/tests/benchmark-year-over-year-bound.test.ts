import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  unit: { findMany: vi.fn() },
  student: { groupBy: vi.fn(), findMany: vi.fn() },
  attendance: { groupBy: vi.fn() },
  invoice: { groupBy: vi.fn() },
  tahfidzRecord: { groupBy: vi.fn() },
  grade: { groupBy: vi.fn() },
}));

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }));

import { getYearOverYearComparison } from '../benchmark.service';

const UNIT = { id: 'unit-1', name: 'SMP IT', type: 'SMP' };

/** The `where` of the current-year and previous-year call, in call order. */
const bounds = (fn: { mock: { calls: unknown[][] } }) =>
  fn.mock.calls.map(
    (call) => (call[0] as { where: Record<string, { gte: Date; lte: Date }> }).where
  );

describe('year-over-year comparison bounds the whole WIB calendar year', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.unit.findMany.mockResolvedValue([UNIT]);
    prismaMock.student.groupBy.mockResolvedValue([]);
    prismaMock.student.findMany.mockResolvedValue([]);
    prismaMock.attendance.groupBy.mockResolvedValue([]);
    prismaMock.invoice.groupBy.mockResolvedValue([]);
    prismaMock.tahfidzRecord.groupBy.mockResolvedValue([]);
    prismaMock.grade.groupBy.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('includes the whole of 31 December WIB in the previous-year timestamp windows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T02:00:00.000Z')); // 30 Nov 2026 09:00 WIB

    await getYearOverYearComparison(UNIT.id);

    // 2026-01-01 00:00 WIB → now; previous year 2025-01-01 00:00 WIB → 2025-12-31 23:59:59.999 WIB.
    const expected = {
      currentStart: '2025-12-31T17:00:00.000Z',
      previousStart: '2024-12-31T17:00:00.000Z',
      previousEnd: '2025-12-31T16:59:59.999Z',
    };

    const invoice = bounds(prismaMock.invoice.groupBy);
    expect(invoice).toHaveLength(2);
    expect(invoice[0].createdAt.gte.toISOString()).toBe(expected.currentStart);
    expect(invoice[0].createdAt.lte.toISOString()).toBe('2026-11-30T02:00:00.000Z');
    expect(invoice[1].createdAt.gte.toISOString()).toBe(expected.previousStart);
    expect(invoice[1].createdAt.lte.toISOString()).toBe(expected.previousEnd);

    const tahfidz = bounds(prismaMock.tahfidzRecord.groupBy);
    expect(tahfidz[1].recordedAt.gte.toISOString()).toBe(expected.previousStart);
    expect(tahfidz[1].recordedAt.lte.toISOString()).toBe(expected.previousEnd);

    const grade = bounds(prismaMock.grade.groupBy);
    expect(grade[1].createdAt.gte.toISOString()).toBe(expected.previousStart);
    expect(grade[1].createdAt.lte.toISOString()).toBe(expected.previousEnd);

    // A payment, tahfidz record and grade entered on 31 Dec 2025 WIB are counted.
    const onNewYearsEve = new Date('2025-12-31T09:15:00.000Z'); // 16:15 WIB
    const { gte, lte } = invoice[1].createdAt;
    expect(onNewYearsEve >= gte && onNewYearsEve <= lte).toBe(true);
  });

  it('keeps the @db.Date attendance window covering 1 January and 31 December', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T02:00:00.000Z'));

    await getYearOverYearComparison(UNIT.id);

    const attendance = bounds(prismaMock.attendance.groupBy);
    const { gte, lte } = attendance[1].date;
    // Attendance.date stores a calendar day at UTC midnight, which stays inside
    // the WIB-day window on both edges.
    expect(new Date('2025-01-01T00:00:00.000Z') >= gte).toBe(true);
    expect(new Date('2025-12-31T00:00:00.000Z') <= lte).toBe(true);
  });

  it('uses the WIB year during the first hours of 1 January, not the UTC year', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T17:30:00.000Z')); // 1 Jan 2027 00:30 WIB

    await getYearOverYearComparison(UNIT.id);

    const invoice = bounds(prismaMock.invoice.groupBy);
    expect(invoice[0].createdAt.gte.toISOString()).toBe('2026-12-31T17:00:00.000Z');
    expect(invoice[1].createdAt.gte.toISOString()).toBe('2025-12-31T17:00:00.000Z');
    expect(invoice[1].createdAt.lte.toISOString()).toBe('2026-12-31T16:59:59.999Z');
  });
});
