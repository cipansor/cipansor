import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

/**
 * The contract between the Fasilitas dialogs and the API (#1205).
 *
 * The three "Tambah" dialogs used to send a payload the `create*Schema`
 * rejected: the land form sent `name`/`nop` and no `code`, the building form
 * sent `length`/`width` and no `buildingArea`, and the room form sent no
 * `unitId`/`condition`. These payloads are exactly what the fixed `handleAdd`
 * in `apps/web/src/app/facilities/page.tsx` sends, so a renamed field on
 * either side fails here.
 *
 * Deleting a room that assets or complaints still point at used to null their
 * `roomId` silently (`SetNull`); the guard must refuse with 409 and leave the
 * row alone. Deleting a land with buildings is refused by the service, not by
 * matching the message in the controller.
 */

const prismaMock = vi.hoisted(() => ({
  land: { create: vi.fn(), findUnique: vi.fn(), delete: vi.fn() },
  building: { create: vi.fn(), delete: vi.fn() },
  facilityRoom: { create: vi.fn(), update: vi.fn(), delete: vi.fn() },
  asset: { count: vi.fn() },
  complaint: { count: vi.fn() },
  $queryRaw: vi.fn(),
  $transaction: vi.fn((cb: (tx: unknown) => unknown) => cb(prismaMock)),
}));

// Only the database is mocked: the router, auth middleware, controller,
// service and Zod schemas are the real ones, so the request/response contract
// is exercised without needing a live PostgreSQL in the unit-test job.
vi.mock('@/lib/jwt', () => ({ verifyToken: vi.fn() }));
vi.mock('@/lib/redis', () => ({
  redis: { get: vi.fn(), set: vi.fn(), setex: vi.fn(), del: vi.fn() },
}));
vi.mock('@/lib/prisma', () => ({ prisma: prismaMock }));

import { verifyToken } from '@/lib/jwt';
import { errorHandler } from '@/middleware/error';
import facilitiesRoutes from '../facilities.routes';
import { createRoom } from '../facilities.service';

const app = express();
app.use(express.json());
app.use('/facilities', facilitiesRoutes);
app.use(errorHandler);

const UNIT_ID = '11111111-1111-4111-8111-111111111111';
const LAND_ID = '22222222-2222-4222-8222-222222222222';
const BUILDING_ID = '33333333-3333-4333-8333-333333333333';
const ROOM_TYPE_ID = '44444444-4444-4444-8444-444444444444';
const ROOM_ID = '55555555-5555-4555-8555-555555555555';

/** The exact payload the fixed land dialog sends. */
const LAND_PAYLOAD = {
  code: 'TNH-E2E-01',
  address: 'Jl. Uji No. 1',
  area: 120,
  ownership: 'MILIK_SENDIRI',
  unitId: UNIT_ID,
};

/** The exact payload the fixed building dialog sends. */
const BUILDING_PAYLOAD = {
  name: 'Gedung Uji',
  code: 'GD-E2E-01',
  landId: LAND_ID,
  unitId: UNIT_ID,
  floors: 2,
  yearBuilt: 2020,
  buildingArea: 240,
  condition: 'BAIK',
};

/** The exact payload the fixed room dialog sends. */
const ROOM_PAYLOAD = {
  name: 'Ruang Uji',
  code: 'RG-E2E-01',
  unitId: UNIT_ID,
  buildingId: BUILDING_ID,
  roomTypeId: ROOM_TYPE_ID,
  floor: 1,
  capacity: 30,
  length: 8,
  width: 6,
  condition: 'BAIK',
};

const auth = (req: request.Test) => req.set({ Authorization: 'Bearer test-token' });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(verifyToken).mockImplementation((() => ({
    type: 'access',
    sub: 'user-1',
    id: 'user-1',
    email: 'admin@example.com',
    roleId: 'role-1',
    roleCode: 'SUPER_ADMIN',
    unitId: UNIT_ID,
    permissions: [],
    role: 'SUPER_ADMIN',
  })) as unknown as typeof verifyToken);

  prismaMock.land.create.mockResolvedValue({ id: LAND_ID, ...LAND_PAYLOAD });
  prismaMock.building.create.mockResolvedValue({ id: BUILDING_ID, ...BUILDING_PAYLOAD });
  prismaMock.facilityRoom.create.mockResolvedValue({ id: ROOM_ID, ...ROOM_PAYLOAD });
  prismaMock.facilityRoom.update.mockResolvedValue({ id: ROOM_ID, ...ROOM_PAYLOAD });
  prismaMock.land.delete.mockResolvedValue({ id: LAND_ID });
  prismaMock.facilityRoom.delete.mockResolvedValue({ id: ROOM_ID });
  prismaMock.$queryRaw.mockResolvedValue([{ id: ROOM_ID }]);
  prismaMock.land.findUnique.mockResolvedValue({ unitId: UNIT_ID, code: 'TNH-E2E-01' });
  // Rujukan aktif (deletedAt: null) dan riwayat (deletedAt: { not: null })
  // dihitung terpisah, jadi jawabannya mengikuti `where`.
  prismaMock.asset.count.mockImplementation((({ where }: { where: { deletedAt?: unknown } }) =>
    Promise.resolve(where?.deletedAt === null ? 0 : 0)) as never);
  prismaMock.complaint.count.mockResolvedValue(0);
});

describe('POST /facilities — the dialog payloads are accepted', () => {
  it('creates a land from the form payload (201)', async () => {
    const res = await auth(request(app).post('/facilities/lands')).send(LAND_PAYLOAD);

    expect(res.status).toBe(201);
    expect(prismaMock.land.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: LAND_PAYLOAD.code,
          address: LAND_PAYLOAD.address,
          unitId: UNIT_ID,
        }),
      })
    );
  });

  it('creates a building with buildingArea from the form payload (201)', async () => {
    const res = await auth(request(app).post('/facilities/buildings')).send(BUILDING_PAYLOAD);

    expect(res.status).toBe(201);
    expect(prismaMock.building.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          code: BUILDING_PAYLOAD.code,
          buildingArea: BUILDING_PAYLOAD.buildingArea,
        }),
      })
    );
    const data = prismaMock.building.create.mock.calls[0][0].data as Record<string, unknown>;
    expect(data).not.toHaveProperty('length');
    expect(data).not.toHaveProperty('width');
  });

  it('creates a room with unitId and condition from the form payload (201)', async () => {
    const res = await auth(request(app).post('/facilities/rooms')).send(ROOM_PAYLOAD);

    expect(res.status).toBe(201);
    expect(prismaMock.facilityRoom.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          unitId: UNIT_ID,
          condition: 'BAIK',
        }),
      })
    );
  });

  /** The dialog asks for 8 m × 6 m and no area, and the list shows 48 m². */
  it('stores the area the dimensions imply when the dialog sends none', async () => {
    await auth(request(app).post('/facilities/rooms')).send(ROOM_PAYLOAD);

    const data = prismaMock.facilityRoom.create.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.area).toBe(48);
  });

  it('keeps an explicitly entered area instead of the product', async () => {
    await auth(request(app).post('/facilities/rooms')).send({ ...ROOM_PAYLOAD, area: 50 });

    const data = prismaMock.facilityRoom.create.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.area).toBe(50);
  });

  /**
   * `length` is also a property of arrays and strings, so a body that reaches
   * the service unvalidated can carry something that is not a number. The
   * product must not become NaN.
   */
  it('ignores a dimension that is not a number instead of storing NaN', async () => {
    await createRoom({
      ...ROOM_PAYLOAD,
      length: ['8'],
      width: { toString: () => '6' },
    } as never);

    const data = prismaMock.facilityRoom.create.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.length).toBeUndefined();
    expect(data.width).toBeUndefined();
    expect(data.area).toBeNull();
  });

  /**
   * Clearing a dimension sends `null`; Prisma treats `undefined` as "leave the
   * column alone", so passing the sanitised value through kept the old size
   * while the API answered 200.
   */
  it('clears the dimension the caller sends as null, and keeps the untouched one', async () => {
    await auth(request(app).put(`/facilities/rooms/${ROOM_ID}`)).send({ length: null });

    const data = prismaMock.facilityRoom.update.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.length).toBeNull();
    expect(data.width).toBeUndefined();
    expect(data.area).toBeNull();
  });

  it('keeps an explicit area when a dimension is cleared in the same request', async () => {
    await auth(request(app).put(`/facilities/rooms/${ROOM_ID}`)).send({ length: null, area: 48 });

    const data = prismaMock.facilityRoom.update.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.length).toBeNull();
    expect(data.area).toBe(48);
  });

  it('leaves both dimensions alone when the request omits them', async () => {
    await auth(request(app).put(`/facilities/rooms/${ROOM_ID}`)).send({ name: 'Ruang Uji' });

    const data = prismaMock.facilityRoom.update.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.length).toBeUndefined();
    expect(data.width).toBeUndefined();
    expect(data.area).toBeUndefined();
  });

  it('still rejects a payload that drops the required code (400)', async () => {
    const { code: _code, ...withoutCode } = LAND_PAYLOAD;
    const res = await auth(request(app).post('/facilities/lands')).send(withoutCode);

    expect(res.status).toBe(400);
    expect(prismaMock.land.create).not.toHaveBeenCalled();
  });
});

/** Live assets (`deletedAt: null`) versus archived ones (`{ not: null }`). */
const assetsReferencing = (active: number, archived: number) =>
  prismaMock.asset.count.mockImplementation((({ where }: { where: { deletedAt?: unknown } }) =>
    Promise.resolve(where?.deletedAt === null ? active : archived)) as never);

describe('DELETE /facilities/rooms/:id — refuse while referenced', () => {
  it('returns 409 naming the asset and complaint counts, and deletes nothing', async () => {
    assetsReferencing(2, 0);
    prismaMock.complaint.count.mockResolvedValue(1);

    const res = await auth(request(app).delete(`/facilities/rooms/${ROOM_ID}`));

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.message).toContain('2 aset');
    expect(res.body.error.message).toContain('1 keluhan');
    expect(prismaMock.facilityRoom.delete).not.toHaveBeenCalled();
  });

  it('deletes an unreferenced room (200)', async () => {
    const res = await auth(request(app).delete(`/facilities/rooms/${ROOM_ID}`));

    expect(res.status).toBe(200);
    expect(prismaMock.facilityRoom.delete).toHaveBeenCalledWith({ where: { id: ROOM_ID } });
  });

  /**
   * Aset yang sudah dihapus tidak muncul lagi di inventaris, tetapi `roomId`
   * -nya tetap tersimpan. Menghapus ruangan akan mengosongkan riwayat itu, jadi
   * rujukan semacam ini ditolak dengan arahan yang dapat dikerjakan.
   */
  it('refuses while only deleted assets hold the room as history, pointing at deactivation', async () => {
    assetsReferencing(0, 1);

    const res = await auth(request(app).delete(`/facilities/rooms/${ROOM_ID}`));

    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('1 aset yang sudah dihapus');
    expect(res.body.error.message).toContain('Nonaktifkan');
    expect(prismaMock.facilityRoom.delete).not.toHaveBeenCalled();
  });

  it('locks the room row before counting, so a new reference cannot slip in', async () => {
    await auth(request(app).delete(`/facilities/rooms/${ROOM_ID}`));

    const sql = vi
      .mocked(prismaMock.$queryRaw)
      .mock.calls.map((call) => (call[0] as unknown as string[]).join(''))
      .join(' ');
    expect(sql).toContain('FOR UPDATE');
  });

  it('returns 404 for a room that no longer exists (200-message is not trusted)', async () => {
    prismaMock.$queryRaw.mockResolvedValue([]);

    const res = await auth(request(app).delete(`/facilities/rooms/${ROOM_ID}`));

    expect(res.status).toBe(404);
    expect(prismaMock.facilityRoom.delete).not.toHaveBeenCalled();
  });
});

describe('DELETE /facilities/lands/:id — refuse while buildings exist', () => {
  it('returns 409 from the service count, not a controller message match', async () => {
    prismaMock.land.findUnique.mockResolvedValue({ _count: { buildings: 2 } });

    const res = await auth(request(app).delete(`/facilities/lands/${LAND_ID}`));

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.message).toContain('2 bangunan');
    expect(prismaMock.land.delete).not.toHaveBeenCalled();
  });

  it('deletes a land with no buildings (200)', async () => {
    prismaMock.land.findUnique.mockResolvedValue({ _count: { buildings: 0 } });

    const res = await auth(request(app).delete(`/facilities/lands/${LAND_ID}`));

    expect(res.status).toBe(200);
    expect(prismaMock.land.delete).toHaveBeenCalledWith({ where: { id: LAND_ID } });
  });
});

describe('POST /facilities/buildings — the land must belong to the building unit', () => {
  const OTHER_UNIT = '99999999-9999-4999-8999-999999999999';

  /**
   * Kode tanah unik per unit, bukan global: dua unit dapat sama-sama punya
   * `TNH-001`, dan pemilih yang hanya menampilkan kode membuat keduanya tidak
   * terbedakan. Pilihan keliru harus ditolak, bukan tersimpan.
   */
  it('rejects a land owned by another unit (400) and stores nothing', async () => {
    prismaMock.land.findUnique.mockResolvedValue({ unitId: OTHER_UNIT, code: 'TNH-001' });

    const res = await auth(request(app).post('/facilities/buildings')).send(BUILDING_PAYLOAD);

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('TNH-001');
    expect(prismaMock.building.create).not.toHaveBeenCalled();
  });

  it('accepts a land owned by the same unit (201)', async () => {
    const res = await auth(request(app).post('/facilities/buildings')).send(BUILDING_PAYLOAD);

    expect(res.status).toBe(201);
    expect(prismaMock.building.create).toHaveBeenCalled();
  });
});
