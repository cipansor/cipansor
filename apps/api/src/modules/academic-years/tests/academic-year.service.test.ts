import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '@/middleware/error';

const prismaMock = vi.hoisted(() => {
  const prismaMock = {
    academicYear: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    class: { count: vi.fn() },
    // The service may move activation into a transaction later; the mock
    // forwards the same object either way so the assertions below do not care
    // which client ran the call.
    $transaction: vi.fn(),
  };
  return prismaMock;
});

vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }));

import { academicYearService } from '../academic-year.service';

const ID = '11111111-1111-4111-8111-111111111111';

const YEAR = {
  id: ID,
  name: '2026/2027',
  startDate: new Date('2026-07-01'),
  endDate: new Date('2027-06-30'),
  isActive: false,
  deletedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$transaction.mockImplementation((callback: (tx: unknown) => unknown) =>
    callback(prismaMock)
  );
  prismaMock.academicYear.findFirst.mockResolvedValue(null);
  prismaMock.academicYear.updateMany.mockResolvedValue({ count: 0 });
  prismaMock.academicYear.create.mockImplementation(async ({ data }: { data: object }) => ({
    id: '22222222-2222-4222-8222-222222222222',
    ...data,
  }));
  prismaMock.academicYear.update.mockImplementation(
    async ({ where, data }: { where: { id: string }; data: object }) => ({
      id: where.id,
      ...data,
    })
  );
  prismaMock.class.count.mockResolvedValue(0);
});

describe('AcademicYearService.create', () => {
  it('deactivates the other years before creating an active year', async () => {
    const created = await academicYearService.create({
      name: '2027/2028',
      startDate: new Date('2027-07-01'),
      endDate: new Date('2028-06-30'),
      isActive: true,
    });

    expect(prismaMock.academicYear.updateMany).toHaveBeenCalledWith({
      where: { isActive: true },
      data: { isActive: false },
    });
    expect(prismaMock.academicYear.create).toHaveBeenCalledWith({
      data: {
        name: '2027/2028',
        startDate: new Date('2027-07-01'),
        endDate: new Date('2028-06-30'),
        isActive: true,
      },
    });
    expect(prismaMock.academicYear.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.academicYear.create.mock.invocationCallOrder[0]
    );
    expect(created).toMatchObject({ name: '2027/2028', isActive: true });
  });

  it('does not deactivate other years when the new year is not active', async () => {
    await academicYearService.create({
      name: '2027/2028',
      startDate: new Date('2027-07-01'),
      endDate: new Date('2028-06-30'),
      isActive: false,
    });

    expect(prismaMock.academicYear.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.academicYear.create).toHaveBeenCalledTimes(1);
  });
});

describe('AcademicYearService.update', () => {
  it('deactivates the other years before activating an inactive year', async () => {
    prismaMock.academicYear.findFirst.mockResolvedValue(YEAR);

    await academicYearService.update(ID, { isActive: true });

    expect(prismaMock.academicYear.updateMany).toHaveBeenCalledWith({
      where: { isActive: true, id: { not: ID } },
      data: { isActive: false },
    });
    expect(prismaMock.academicYear.update).toHaveBeenCalledWith({
      where: { id: ID },
      data: { isActive: true },
    });
    expect(prismaMock.academicYear.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.academicYear.update.mock.invocationCallOrder[0]
    );
  });

  it('does not deactivate other years when the year is already active', async () => {
    prismaMock.academicYear.findFirst.mockResolvedValue({ ...YEAR, isActive: true });

    await academicYearService.update(ID, { isActive: true });

    expect(prismaMock.academicYear.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.academicYear.update).toHaveBeenCalledWith({
      where: { id: ID },
      data: { isActive: true },
    });
  });
});

describe('AcademicYearService.delete', () => {
  it('refuses to delete the active year', async () => {
    prismaMock.academicYear.findFirst.mockResolvedValue({ ...YEAR, isActive: true });

    await expect(academicYearService.delete(ID)).rejects.toMatchObject({
      code: ErrorCode.BAD_REQUEST,
      message: 'Cannot delete active academic year',
    });

    expect(prismaMock.academicYear.update).not.toHaveBeenCalled();
  });

  it('refuses to delete a year that still has classes', async () => {
    prismaMock.academicYear.findFirst.mockResolvedValue(YEAR);
    prismaMock.class.count.mockResolvedValue(2);

    await expect(academicYearService.delete(ID)).rejects.toMatchObject({
      code: ErrorCode.BAD_REQUEST,
      message: 'Cannot delete academic year with existing classes',
    });

    expect(prismaMock.academicYear.update).not.toHaveBeenCalled();
  });

  it('soft deletes a year with no classes', async () => {
    prismaMock.academicYear.findFirst.mockResolvedValue(YEAR);

    const result = await academicYearService.delete(ID);

    expect(prismaMock.academicYear.update).toHaveBeenCalledWith({
      where: { id: ID },
      data: { deletedAt: expect.any(Date) },
    });
    expect(result).toEqual({ message: 'Academic year deleted successfully' });
  });
});

describe('AcademicYearService.findActive', () => {
  it('looks only at active, non-deleted years', async () => {
    prismaMock.academicYear.findFirst.mockResolvedValue({ ...YEAR, isActive: true });

    const active = await academicYearService.findActive();

    expect(prismaMock.academicYear.findFirst).toHaveBeenCalledWith({
      where: { isActive: true, deletedAt: null },
    });
    expect(active).toMatchObject({ id: ID, isActive: true });
  });

  it('reports when no year is active', async () => {
    await expect(academicYearService.findActive()).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      message: 'No active academic year not found',
    });
  });
});
