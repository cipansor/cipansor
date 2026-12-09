import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';

vi.mock('@/lib/prisma', () => ({
  prisma: {
    class: { findFirst: vi.fn(), findMany: vi.fn() },
    teacher: { findFirst: vi.fn() },
    attendance: { groupBy: vi.fn() },
    grade: { findMany: vi.fn(), groupBy: vi.fn() },
    violation: { findMany: vi.fn(), count: vi.fn(), groupBy: vi.fn() },
    reward: { findMany: vi.fn(), groupBy: vi.fn() },
    tahfidzRecord: { findMany: vi.fn(), groupBy: vi.fn() },
    student: { findMany: vi.fn() },
  },
}));

import { prisma } from '@/lib/prisma';
import { homeroomService } from '../homeroom.service';

/**
 * The homeroom windows are the WIB calendar's, not the server clock's (#1198).
 * The container runs UTC, so between 00:00 and 06:59 WIB on the 1st the clock
 * is still on the previous month: the class dashboard summarised the month
 * that had just ended, and the performance overview's 30/90-day windows and
 * weekday count shifted by a day.
 */

const mocked = prisma as unknown as {
  class: { findFirst: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  attendance: { groupBy: ReturnType<typeof vi.fn> };
  grade: { findMany: ReturnType<typeof vi.fn>; groupBy: ReturnType<typeof vi.fn> };
  violation: {
    findMany: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    groupBy: ReturnType<typeof vi.fn>;
  };
  reward: { findMany: ReturnType<typeof vi.fn>; groupBy: ReturnType<typeof vi.fn> };
  tahfidzRecord: { findMany: ReturnType<typeof vi.fn>; groupBy: ReturnType<typeof vi.fn> };
  student: { findMany: ReturnType<typeof vi.fn> };
};

const superAdmin = { sub: 'u-admin', role: 'SUPER_ADMIN', roleCode: 'SUPER_ADMIN', unitId: null };

const ACCESS_ROW = {
  id: 'class-1',
  unitId: 'unit-1',
  homeroomTeacherId: null,
  academicYear: {
    startDate: new Date('2026-07-01T00:00:00.000Z'),
    endDate: new Date('2027-06-30T00:00:00.000Z'),
  },
};

const CLASS_DATA = {
  id: 'class-1',
  name: 'VII A',
  level: 'VII',
  academicYearId: 'year-1',
  unit: { id: 'unit-1', name: 'SMP IT' },
  academicYear: { id: 'year-1', name: '2026/2027' },
  homeroomTeacher: { id: 't-1', user: { name: 'Ust. Fulan' } },
  enrollments: [
    {
      studentId: 's-1',
      student: { id: 's-1', nis: 'N-1', gender: 'MALE', photoUrl: null, user: { name: 'A' } },
    },
  ],
};

const prevTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'UTC'; // the production container
});
afterAll(() => {
  if (prevTz === undefined) delete process.env.TZ;
  else process.env.TZ = prevTz;
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();

  mocked.class.findFirst.mockResolvedValueOnce(ACCESS_ROW).mockResolvedValueOnce(CLASS_DATA);
  mocked.attendance.groupBy.mockResolvedValue([]);
  mocked.grade.findMany.mockResolvedValue([]);
  mocked.violation.findMany.mockResolvedValue([]);
  mocked.violation.count.mockResolvedValue(0);
  mocked.reward.findMany.mockResolvedValue([]);
  mocked.tahfidzRecord.findMany.mockResolvedValue([]);
  mocked.student.findMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

/** The `date` filter the class dashboard sent to `attendance.groupBy`. */
async function dashboardAttendanceFilter(iso: string) {
  vi.setSystemTime(new Date(iso));
  await homeroomService.getClassDashboard('class-1', superAdmin);
  const call = mocked.attendance.groupBy.mock.calls[0][0] as {
    where: { date: { gte: Date; lt: Date } };
  };
  return call.where.date;
}

describe('HomeroomService.getClassDashboard attendance month', () => {
  it('uses December at 06:30 WIB on 1 December, not the UTC month of November', async () => {
    // 2026-11-30T23:30Z is 2026-12-01 06:30 WIB — the UTC clock still says November.
    expect(await dashboardAttendanceFilter('2026-11-30T23:30:00.000Z')).toEqual({
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('stays December once the UTC clock reaches the 1st (07:00 WIB)', async () => {
    expect(await dashboardAttendanceFilter('2026-12-01T00:00:00.000Z')).toEqual({
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('stays December until the last instant of 31 December WIB', async () => {
    // 2026-12-31T16:59Z is 2026-12-31 23:59 WIB.
    expect(await dashboardAttendanceFilter('2026-12-31T16:59:00.000Z')).toEqual({
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lt: new Date('2027-01-01T00:00:00.000Z'),
    });
  });

  it('is November at 23:59 WIB on 30 November', async () => {
    expect(await dashboardAttendanceFilter('2026-11-30T16:59:00.000Z')).toEqual({
      gte: new Date('2026-11-01T00:00:00.000Z'),
      lt: new Date('2026-12-01T00:00:00.000Z'),
    });
  });
});

describe('HomeroomService.getPerformanceOverview windows', () => {
  const performanceClass = {
    id: 'class-1',
    name: 'VII A',
    unit: { name: 'SMP IT' },
    homeroomTeacher: { id: 't-1', user: { name: 'Ust. Fulan' } },
    enrollments: [{ studentId: 's-1' }],
  };

  beforeEach(() => {
    mocked.class.findMany.mockResolvedValue([performanceClass]);
    mocked.grade.groupBy.mockResolvedValue([]);
    mocked.tahfidzRecord.groupBy.mockResolvedValue([]);
    mocked.violation.groupBy.mockResolvedValue([]);
    mocked.reward.groupBy.mockResolvedValue([]);
  });

  it('derives the 30/90-day bounds and weekday count from the WIB calendar', async () => {
    // 2026-11-30T23:30Z is 2026-12-01 06:30 WIB: today is 1 December, not 30 November.
    vi.setSystemTime(new Date('2026-11-30T23:30:00.000Z'));
    mocked.attendance.groupBy
      .mockResolvedValueOnce([])
      // Second call: by [classId, date] — 11 recorded days.
      .mockResolvedValueOnce(
        Array.from({ length: 11 }, (_, i) => ({
          classId: 'class-1',
          date: new Date(Date.UTC(2026, 10, 20 + i)),
          _count: { id: 1 },
        }))
      );

    const result = await homeroomService.getPerformanceOverview(superAdmin);

    const attendanceWhere = mocked.attendance.groupBy.mock.calls[0][0].where;
    // `Attendance.date` is date-only (midnight UTC) — the stored 2 November.
    expect(attendanceWhere.date).toEqual({ gte: new Date('2026-11-02T00:00:00.000Z') });

    // Timestamp columns start at 00:00 WIB on the first day of the window.
    expect(mocked.grade.groupBy.mock.calls[0][0].where.gradedAt).toEqual({
      gte: new Date('2026-09-02T17:00:00.000Z'),
    });
    expect(mocked.tahfidzRecord.groupBy.mock.calls[0][0].where.recordedAt).toEqual({
      gte: new Date('2026-11-01T17:00:00.000Z'),
    });
    expect(mocked.violation.groupBy.mock.calls[0][0].where.occurredAt).toEqual({
      gte: new Date('2026-11-01T17:00:00.000Z'),
    });
    expect(mocked.reward.groupBy.mock.calls[0][0].where.givenAt).toEqual({
      gte: new Date('2026-11-01T17:00:00.000Z'),
    });

    // 2 Nov – 1 Dec 2026 has 22 weekdays; the UTC loop counted 21 and reported
    // 52.4% for 11 recorded days instead of 50%.
    expect(result.items[0].metrics.recordingDiscipline).toBe(50);
  });
});
