import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ACTORS,
  SANTRI_ALUMNI,
  SANTRI_SMA,
  SANTRI_SMP,
  SMA,
  SMP,
  findStudentLike,
} from '../../../../tests/mocks/santri-fixture';
import { relationsLoaded, unsafeRelations } from '../../../../tests/mocks/safe-relations';

/**
 * Which santri's muhadatsah an account reaches, and which unit a new one
 * belongs to — the same rule as muhadhoroh (see its tests).
 */

const prismaMock = vi.hoisted(() => ({
  student: { findFirst: vi.fn(), findMany: vi.fn() },
  muhadatsah: {
    findMany: vi.fn(),
    update: vi.fn(),
    findUnique: vi.fn(),
    count: vi.fn(),
    create: vi.fn(),
    groupBy: vi.fn(),
    aggregate: vi.fn(),
  },
}));
vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }));

import { STUDENT_STATUS } from '@cipansor/shared';
import { muhadatsahService } from '../muhadatsah.service';

const input = (studentId: string, extra: Record<string, unknown> = {}) => ({
  studentId,
  scheduledAt: '2026-10-10T08:00:00.000Z',
  language: 'Arabic',
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.student.findFirst.mockImplementation(findStudentLike);
  prismaMock.student.findMany.mockResolvedValue([]);
  prismaMock.muhadatsah.create.mockImplementation(async (args: { data: object }) => args.data);
  prismaMock.muhadatsah.findMany.mockResolvedValue([]);
});

describe('a new muhadatsah', () => {
  it("a musyrif pairs an SMA Qur'an santri, and it belongs to the santri's unit", async () => {
    const record = await muhadatsahService.create(
      input(SANTRI_SMA.id, { partnerId: SANTRI_SMP.id }),
      ACTORS.musyrif
    );
    expect(record).toMatchObject({ unitId: SMA, partnerId: SANTRI_SMP.id });
  });

  it("a school's teacher cannot pair their santri with another school's", async () => {
    await expect(
      muhadatsahService.create(input(SANTRI_SMP.id, { partnerId: SANTRI_SMA.id }), ACTORS.guruSmp)
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(prismaMock.muhadatsah.create).not.toHaveBeenCalled();
  });

  it("the unit the form names must be the santri's", async () => {
    await expect(
      muhadatsahService.create(input(SANTRI_SMA.id, { unitId: SMP }), ACTORS.musyrif)
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('reading muhadatsah', () => {
  it('partners are offered from the santri the reader reaches', async () => {
    await muhadatsahService.matchPartners(ACTORS.musyrif, undefined, 'Arabic');
    expect(prismaMock.student.findMany.mock.calls[0][0].where.AND).toEqual([
      {},
      {},
      // Graduation only flips the status, so the list must ask for ACTIVE.
      { status: STUDENT_STATUS.ACTIVE },
    ]);

    vi.clearAllMocks();
    prismaMock.muhadatsah.findMany.mockResolvedValue([]);
    prismaMock.student.findMany.mockResolvedValue([]);
    await muhadatsahService.matchPartners(ACTORS.guruSmp, SMA, 'Arabic');
    expect(prismaMock.student.findMany.mock.calls[0][0].where.AND).toEqual([
      { unitId: SMP },
      { unitId: SMA },
      { status: STUDENT_STATUS.ACTIVE },
    ]);
  });

  it('a santri sees their own, not the whole unit', async () => {
    prismaMock.muhadatsah.count.mockResolvedValue(0);
    await muhadatsahService.list({ page: 1, limit: 10 }, ACTORS.santriSmp);
    expect(prismaMock.muhadatsah.findMany.mock.calls[0][0].where).toEqual({
      student: { userId: ACTORS.santriSmp.sub },
    });
  });
});

// The "already scheduled this week" filter is the WIB Monday–Sunday week (K2,
// #918): the old code read the server clock (UTC on the container) and started
// the week on Sunday, so a muhadatsah booked in the Sunday 00:00–06:59 WIB
// stretch was filed into the wrong week and the santri was suggested again.
describe('the week window matchPartners filters on', () => {
  const WINDOW = {
    gte: new Date('2026-03-01T17:00:00.000Z'), // Mon 2026-03-02 00:00 WIB
    lt: new Date('2026-03-08T17:00:00.000Z'), // Mon 2026-03-09 00:00 WIB
  };

  it('is the WIB Monday–Sunday week on a Sunday 00:00–06:59 WIB instant', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-07T20:00:00Z')); // Sun 2026-03-08 03:00 WIB

    await muhadatsahService.matchPartners(ACTORS.musyrif, undefined, 'Arabic');

    expect(prismaMock.muhadatsah.findMany.mock.calls[0][0].where.scheduledAt).toEqual(WINDOW);
    vi.useRealTimers();
  });

  it('is the same for any instant within the same WIB week', async () => {
    // Monday 00:00 WIB, Wednesday 12:00 WIB, Sunday 23:59 WIB — one window.
    for (const instant of [
      '2026-03-01T17:00:00Z',
      '2026-03-04T05:00:00Z',
      '2026-03-08T16:59:00Z',
    ]) {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(instant));
      prismaMock.muhadatsah.findMany.mockClear();

      await muhadatsahService.matchPartners(ACTORS.musyrif, undefined, 'Arabic');

      expect(prismaMock.muhadatsah.findMany.mock.calls[0][0].where.scheduledAt).toEqual(WINDOW);
      vi.useRealTimers();
    }
  });

  it('ends exclusively at the next WIB Monday midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-04T05:00:00Z')); // Wed 2026-03-04 12:00 WIB

    await muhadatsahService.matchPartners(ACTORS.musyrif, undefined, 'Arabic');

    const window = prismaMock.muhadatsah.findMany.mock.calls[0][0].where.scheduledAt;
    // `lt`, not `lte`: an instant at exactly the next Monday 00:00 WIB is out.
    expect(window).not.toHaveProperty('lte');
    expect(window.lt).toEqual(new Date('2026-03-08T17:00:00.000Z'));
    vi.useRealTimers();
  });
});

describe('what a muhadatsah answer carries about people', () => {
  it('the santri, partner and evaluator by name only — no NIK, No. KK, address or bank account', async () => {
    const m = prismaMock.muhadatsah;
    await muhadatsahService.list({ page: 1, limit: 10 } as never, ACTORS.musyrif);
    await muhadatsahService.getById('missing', ACTORS.musyrif).catch(() => undefined);
    await muhadatsahService.create(
      input(SANTRI_SMA.id, { partnerId: SANTRI_SMP.id }),
      ACTORS.musyrif
    );
    await muhadatsahService.getUpcoming(ACTORS.musyrif);
    await muhadatsahService.getStudentHistory(ACTORS.musyrif, SANTRI_SMP.id);

    const calls = [...m.findMany.mock.calls, ...m.findUnique.mock.calls, ...m.create.mock.calls];
    expect(relationsLoaded(calls)).toBeGreaterThanOrEqual(5);
    expect(unsafeRelations(calls)).toEqual([]);
  });
});

describe('a partner has to be an active santri', () => {
  it('refuses an alumnus handed over by a "Cari Partner" link', async () => {
    await expect(
      muhadatsahService.create(
        input(SANTRI_SMA.id, { partnerId: SANTRI_ALUMNI.id }),
        ACTORS.musyrif
      )
    ).rejects.toMatchObject({ statusCode: 400, message: 'Partner bukan santri aktif' });
    expect(prismaMock.muhadatsah.create).not.toHaveBeenCalled();
  });

  it('refuses the same santri twice', async () => {
    await expect(
      muhadatsahService.create(input(SANTRI_SMA.id, { partnerId: SANTRI_SMA.id }), ACTORS.musyrif)
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('reads the partner candidate under the same rules as the list', async () => {
    // An alumnus is not a candidate, even for the pesantren's staff.
    await expect(
      muhadatsahService.getPartnerCandidate(SANTRI_ALUMNI.id, ACTORS.musyrif)
    ).rejects.toMatchObject({ statusCode: 404 });

    // Nor is a santri outside the reader's scope.
    await expect(
      muhadatsahService.getPartnerCandidate(SANTRI_SMA.id, ACTORS.guruSmp)
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it('answers a candidate with a unit and a name, not the student profile', async () => {
    prismaMock.student.findFirst.mockResolvedValueOnce({
      id: SANTRI_SMA.id,
      nis: '2026001',
      unitId: SMA,
      status: STUDENT_STATUS.ACTIVE,
      user: { name: 'Santri SMA' },
      enrollments: [{ class: { name: 'X-1', level: 'SMA' } }],
    } as never);

    const candidate = await muhadatsahService.getPartnerCandidate(SANTRI_SMA.id, ACTORS.musyrif);

    expect(candidate).toEqual({
      id: SANTRI_SMA.id,
      nis: '2026001',
      name: 'Santri SMA',
      unitId: SMA,
      class: { name: 'X-1', level: 'SMA' },
    });
    // The fields the student profile carries but the schedule must not.
    expect(candidate).not.toHaveProperty('email');
    expect(candidate).not.toHaveProperty('wallet');
  });
});

describe('evaluating a session', () => {
  const record = (overrides: Record<string, unknown> = {}) => ({
    id: 'm-1',
    studentId: SANTRI_SMA.id,
    status: 'SCHEDULED',
    fluencyScore: null,
    grammarScore: null,
    vocabularyScore: null,
    pronunciationScore: null,
    ...overrides,
  });

  const rubric = (fluency: number) => ({
    fluencyScore: fluency,
    grammarScore: fluency,
    vocabularyScore: fluency,
    pronunciationScore: fluency,
  });

  beforeEach(() => {
    prismaMock.muhadatsah.update.mockImplementation(async (args: { data: object }) => args.data);
    (prismaMock as unknown as { teacher: { findFirst: () => Promise<unknown> } }).teacher = {
      findFirst: async () => ({ id: 't-1' }),
    };
    prismaMock.muhadatsah.findUnique.mockImplementation(async () => ({
      ...record(),
      student: {
        id: SANTRI_SMA.id,
        nis: '2026001',
        user: { name: 'A', email: 'a@x' },
        enrollments: [],
      },
      partner: null,
      evaluator: null,
      unit: { id: SMA, name: 'SMA' },
    }));
  });

  it('stores the grade the shared table gives — 75 is B, as the preview said', async () => {
    const saved = await muhadatsahService.evaluate('m-1', rubric(75), ACTORS.musyrif);

    expect(saved).toMatchObject({ totalScore: 75, grade: 'B', status: 'COMPLETED' });
  });

  it('lets "Edit Penilaian" correct a completed session and recomputes total and grade', async () => {
    prismaMock.muhadatsah.findUnique.mockImplementation(async () => ({
      ...record({ status: 'COMPLETED', totalScore: 80, grade: 'B' }),
      student: {
        id: SANTRI_SMA.id,
        nis: '2026001',
        user: { name: 'A', email: 'a@x' },
        enrollments: [],
      },
      partner: null,
      evaluator: null,
      unit: { id: SMA, name: 'SMA' },
    }));

    const saved = await muhadatsahService.evaluate('m-1', rubric(85), ACTORS.musyrif);

    expect(saved).toMatchObject({ totalScore: 85, grade: 'B' });
    // A correction below a band moves the grade with the score.
    const lowered = await muhadatsahService.evaluate('m-1', rubric(60), ACTORS.musyrif);
    expect(lowered).toMatchObject({ totalScore: 60, grade: 'C' });
  });

  it('keeps the stored grade when the correction only touches the note', async () => {
    // Scored under the old thresholds: 75 stored as C. Fixing the note must not
    // re-grade it to B, which is what the new table would say.
    prismaMock.muhadatsah.findUnique.mockImplementation(async () => ({
      ...record({
        status: 'COMPLETED',
        totalScore: 75,
        grade: 'C',
        ...rubric(75),
      }),
      student: {
        id: SANTRI_SMA.id,
        nis: '2026001',
        user: { name: 'A', email: 'a@x' },
        enrollments: [],
      },
      partner: null,
      evaluator: null,
      unit: { id: SMA, name: 'SMA' },
    }));

    const saved = await muhadatsahService.evaluate(
      'm-1',
      { ...rubric(75), feedback: 'Catatan diperbaiki' },
      ACTORS.musyrif
    );

    expect(saved).toMatchObject({ totalScore: 75, grade: 'C' });
  });

  it('keeps the first evaluator and scoring time when a correction is saved', async () => {
    // An admin without a teacher profile correcting the note used to blank the
    // evaluator and stamp the correction as the scoring time.
    prismaMock.muhadatsah.findUnique.mockImplementation(async () => ({
      ...record({
        status: 'COMPLETED',
        totalScore: 80,
        grade: 'B',
        evaluatorId: 't-old',
        evaluatedAt: new Date('2026-12-01T02:00:00.000Z'),
        ...rubric(80),
      }),
      student: {
        id: SANTRI_SMA.id,
        nis: '2026001',
        user: { name: 'A', email: 'a@x' },
        enrollments: [],
      },
      partner: null,
      evaluator: null,
      unit: { id: SMA, name: 'SMA' },
    }));
    (prismaMock as unknown as { teacher: { findFirst: () => Promise<unknown> } }).teacher = {
      findFirst: async () => null,
    };

    const saved = (await muhadatsahService.evaluate(
      'm-1',
      rubric(85),
      ACTORS.musyrif
    )) as unknown as { evaluatorId?: string; evaluatedAt?: Date };

    expect(saved.evaluatorId).toBeUndefined();
    expect(saved.evaluatedAt).toBeUndefined();
  });

  it('still refuses to score a cancelled session', async () => {
    prismaMock.muhadatsah.findUnique.mockImplementation(async () => ({
      ...record({ status: 'CANCELLED' }),
      student: {
        id: SANTRI_SMA.id,
        nis: '2026001',
        user: { name: 'A', email: 'a@x' },
        enrollments: [],
      },
      partner: null,
      evaluator: null,
      unit: { id: SMA, name: 'SMA' },
    }));

    await expect(
      muhadatsahService.evaluate('m-1', rubric(80), ACTORS.musyrif)
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(prismaMock.muhadatsah.update).not.toHaveBeenCalled();
  });
});
