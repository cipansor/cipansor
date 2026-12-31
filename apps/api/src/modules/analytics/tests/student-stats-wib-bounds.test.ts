import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  student: { groupBy: vi.fn(), count: vi.fn() },
  unit: { findMany: vi.fn() },
  $queryRaw: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }));

import { getStudentStats } from '../analytics.service';

// The container runs UTC; WIB is UTC+7. The instants below sit inside the
// 00:00–06:59 WIB stretch where the UTC calendar day/month is still the
// previous one, so a bound built from the server clock lands on the wrong month.
describe('analytics student stats bound "bulan ini" and "tahun ini" in WIB', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.student.groupBy.mockResolvedValue([]);
    prismaMock.student.count.mockResolvedValue(0);
    prismaMock.unit.findMany.mockResolvedValue([]);
    prismaMock.$queryRaw.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const studentCountWhere = (key: 'createdAt' | 'updatedAt') =>
    prismaMock.student.count.mock.calls.find((call) => call[0]?.where?.[key]?.gte)?.[0].where;

  it('starts "bulan ini" on the 1st of the WIB month at 00:30 WIB', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-31T17:30:00.000Z')); // 1 Nov 2026 00:30 WIB

    await getStudentStats();

    expect(studentCountWhere('createdAt')?.createdAt.gte.toISOString()).toBe(
      '2026-10-31T17:00:00.000Z'
    );
  });

  it('keeps "bulan ini" on the 1st of the WIB month at 15:30 WIB on the 2nd', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-02T08:30:00.000Z')); // 2 Nov 2026 15:30 WIB

    await getStudentStats();

    expect(studentCountWhere('createdAt')?.createdAt.gte.toISOString()).toBe(
      '2026-10-31T17:00:00.000Z'
    );
  });

  it('starts "tahun ini" on 1 Jan of the WIB year, not the UTC year', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-31T18:00:00.000Z')); // 1 Jan 2027 01:00 WIB

    await getStudentStats();

    expect(studentCountWhere('updatedAt')?.updatedAt.gte.toISOString()).toBe(
      '2026-12-31T17:00:00.000Z'
    );
    expect(studentCountWhere('createdAt')?.createdAt.gte.toISOString()).toBe(
      '2026-12-31T17:00:00.000Z'
    );
  });
});
