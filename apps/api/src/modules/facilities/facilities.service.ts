import { prisma } from '@/lib/prisma';
import { Errors } from '@/middleware/error';
import { Prisma, BuildingCondition } from '@prisma/client';
import {
  ListLandsQuery,
  CreateLandInput,
  UpdateLandInput,
  ListBuildingsQuery,
  CreateBuildingInput,
  UpdateBuildingInput,
  CreateRoomTypeInput,
  UpdateRoomTypeInput,
  ListRoomsQuery,
  CreateRoomInput,
  UpdateRoomInput,
  SummaryQuery,
} from './facilities.schema';

// ==================== LAND SERVICE ====================

export async function listLands(query: ListLandsQuery) {
  const { page, limit, unitId, ownership, search } = query;

  const whereClause: Prisma.LandWhereInput = {};

  if (unitId) whereClause.unitId = unitId;
  if (ownership) whereClause.ownership = ownership;
  if (search) {
    whereClause.OR = [
      { code: { contains: search, mode: 'insensitive' } },
      { address: { contains: search, mode: 'insensitive' } },
    ];
  }

  const [lands, total] = await Promise.all([
    prisma.land.findMany({
      where: whereClause,
      include: {
        unit: { select: { id: true, name: true } },
        _count: { select: { buildings: true } },
      },
      orderBy: { code: 'asc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.land.count({ where: whereClause }),
  ]);

  return {
    data: lands,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getLandById(id: string) {
  return prisma.land.findUnique({
    where: { id },
    include: {
      unit: { select: { id: true, name: true } },
      buildings: {
        select: {
          id: true,
          code: true,
          name: true,
          buildingArea: true,
          condition: true,
        },
      },
    },
  });
}

export async function createLand(data: CreateLandInput) {
  return prisma.land.create({
    data: {
      unitId: data.unitId,
      code: data.code,
      address: data.address,
      area: data.area,
      ownership: data.ownership,
      certificateNo: data.certificateNo,
      certificateDate: data.certificateDate,
      acquisitionDate: data.acquisitionDate,
      acquisitionValue: data.acquisitionValue,
      notes: data.notes,
    },
    include: {
      unit: { select: { name: true } },
    },
  });
}

export async function updateLand(id: string, data: UpdateLandInput) {
  return prisma.land.update({
    where: { id },
    data: {
      code: data.code,
      address: data.address,
      area: data.area,
      ownership: data.ownership,
      certificateNo: data.certificateNo,
      certificateDate: data.certificateDate,
      acquisitionDate: data.acquisitionDate,
      acquisitionValue: data.acquisitionValue,
      notes: data.notes,
    },
  });
}

export async function deleteLand(id: string) {
  const land = await prisma.land.findUnique({
    where: { id },
    select: { _count: { select: { buildings: true } } },
  });
  const buildingCount = land?._count.buildings ?? 0;
  if (buildingCount > 0) {
    throw Errors.conflict(
      `Tidak dapat menghapus tanah yang memiliki ${buildingCount} bangunan. Hapus bangunan terlebih dahulu.`
    );
  }

  return prisma.land.delete({ where: { id } });
}

// ==================== BUILDING SERVICE ====================

export async function listBuildings(query: ListBuildingsQuery) {
  const { page, limit, unitId, landId, condition, search } = query;

  const whereClause: Prisma.BuildingWhereInput = {};

  if (unitId) whereClause.unitId = unitId;
  if (landId) whereClause.landId = landId;
  if (condition) whereClause.condition = condition;
  if (search) {
    whereClause.OR = [
      { code: { contains: search, mode: 'insensitive' } },
      { name: { contains: search, mode: 'insensitive' } },
    ];
  }

  const [buildings, total] = await Promise.all([
    prisma.building.findMany({
      where: whereClause,
      include: {
        unit: { select: { id: true, name: true } },
        land: { select: { id: true, code: true, address: true } },
        _count: { select: { rooms: true } },
      },
      orderBy: { code: 'asc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.building.count({ where: whereClause }),
  ]);

  return {
    data: buildings,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getBuildingById(id: string) {
  return prisma.building.findUnique({
    where: { id },
    include: {
      unit: { select: { id: true, name: true } },
      land: { select: { id: true, code: true, address: true } },
      rooms: {
        select: {
          id: true,
          code: true,
          name: true,
          floor: true,
          area: true,
          capacity: true,
          condition: true,
          isActive: true,
          roomType: { select: { name: true } },
        },
      },
    },
  });
}

export async function createBuilding(data: CreateBuildingInput) {
  // Kode tanah unik per unit, jadi dua unit dapat memakai kode yang sama dan
  // pemilih tanah tidak dapat membedakannya. Gedung harus berdiri di bidang
  // tanah unitnya sendiri, bukan di bidang unit lain yang kodenya kebetulan
  // sama.
  if (!data.landId) {
    throw Errors.validation('Tanah wajib dipilih.');
  }
  const land = await prisma.land.findUnique({
    where: { id: data.landId },
    select: { unitId: true, code: true },
  });
  if (!land) {
    throw Errors.notFound('Tanah');
  }
  if (land.unitId !== data.unitId) {
    throw Errors.validation(
      `Tanah ${land.code} milik unit lain. Pilih tanah dari unit gedung ini.`
    );
  }

  return prisma.building.create({
    data: {
      unitId: data.unitId,
      landId: data.landId,
      code: data.code,
      name: data.name,
      floors: data.floors,
      buildingArea: data.buildingArea,
      yearBuilt: data.yearBuilt,
      condition: data.condition,
      lastRenovation: data.lastRenovation,
      notes: data.notes,
    },
    include: {
      unit: { select: { name: true } },
      land: { select: { code: true } },
    },
  });
}

export async function updateBuilding(id: string, data: UpdateBuildingInput) {
  if (data.landId) {
    const [building, land] = await Promise.all([
      prisma.building.findUnique({ where: { id }, select: { unitId: true } }),
      prisma.land.findUnique({ where: { id: data.landId }, select: { unitId: true, code: true } }),
    ]);
    if (!building) throw Errors.notFound('Gedung');
    if (!land) throw Errors.notFound('Tanah');
    if (land.unitId !== building.unitId) {
      throw Errors.validation(
        `Tanah ${land.code} milik unit lain. Pilih tanah dari unit gedung ini.`
      );
    }
  }

  return prisma.building.update({
    where: { id },
    data: {
      landId: data.landId,
      code: data.code,
      name: data.name,
      floors: data.floors,
      buildingArea: data.buildingArea,
      yearBuilt: data.yearBuilt,
      condition: data.condition,
      lastRenovation: data.lastRenovation,
      notes: data.notes,
    },
  });
}

export async function deleteBuilding(id: string) {
  // Check if building has rooms
  const roomCount = await prisma.facilityRoom.count({ where: { buildingId: id } });
  if (roomCount > 0) {
    throw new Error(
      'Tidak dapat menghapus gedung yang memiliki ruangan. Hapus ruangan terlebih dahulu.'
    );
  }

  return prisma.building.delete({ where: { id } });
}

// ==================== ROOM TYPE SERVICE ====================

export async function listRoomTypes() {
  return prisma.roomType.findMany({
    include: {
      _count: { select: { rooms: true } },
    },
    orderBy: { code: 'asc' },
  });
}

export async function getRoomTypeById(id: string) {
  return prisma.roomType.findUnique({
    where: { id },
    include: {
      _count: { select: { rooms: true } },
    },
  });
}

export async function createRoomType(data: CreateRoomTypeInput) {
  return prisma.roomType.create({
    data: {
      code: data.code,
      name: data.name,
      description: data.description,
    },
  });
}

export async function updateRoomType(id: string, data: UpdateRoomTypeInput) {
  return prisma.roomType.update({
    where: { id },
    data: {
      code: data.code,
      name: data.name,
      description: data.description,
    },
  });
}

export async function deleteRoomType(id: string) {
  // Check if room type is used
  const roomCount = await prisma.facilityRoom.count({ where: { roomTypeId: id } });
  if (roomCount > 0) {
    throw new Error('Tidak dapat menghapus tipe ruangan yang masih digunakan.');
  }

  return prisma.roomType.delete({ where: { id } });
}

// ==================== FACILITY ROOM SERVICE ====================

export async function listRooms(query: ListRoomsQuery) {
  const { page, limit, unitId, buildingId, roomTypeId, condition, isActive, search } = query;

  const whereClause: Prisma.FacilityRoomWhereInput = {};

  if (unitId) whereClause.unitId = unitId;
  if (buildingId) whereClause.buildingId = buildingId;
  if (roomTypeId) whereClause.roomTypeId = roomTypeId;
  if (condition) whereClause.condition = condition;
  if (isActive !== undefined) whereClause.isActive = isActive;
  if (search) {
    whereClause.OR = [
      { code: { contains: search, mode: 'insensitive' } },
      { name: { contains: search, mode: 'insensitive' } },
    ];
  }

  const [rooms, total] = await Promise.all([
    prisma.facilityRoom.findMany({
      where: whereClause,
      include: {
        unit: { select: { id: true, name: true } },
        building: { select: { id: true, code: true, name: true } },
        roomType: { select: { id: true, code: true, name: true } },
      },
      orderBy: { code: 'asc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.facilityRoom.count({ where: whereClause }),
  ]);

  return {
    data: rooms,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function getRoomById(id: string) {
  return prisma.facilityRoom.findUnique({
    where: { id },
    include: {
      unit: { select: { id: true, name: true } },
      building: { select: { id: true, code: true, name: true } },
      roomType: { select: { id: true, code: true, name: true } },
    },
  });
}

/**
 * Luas ruangan yang tersimpan: isian eksplisit bila ada, selain itu hasil
 * panjang × lebar. Dialog hanya meminta dimensi, jadi tanpa ini kolom Luas
 * tetap kosong untuk ruangan yang jelas berukuran.
 *
 * `undefined` berarti "jangan sentuh kolom itu" — penting untuk PATCH, yang
 * boleh tidak mengirim dimensi sama sekali.
 */
function areaFromDimensions(
  length?: number | null,
  width?: number | null,
  area?: number | null
): number | undefined {
  if (area != null && area > 0) return area;
  if (length != null && width != null && length > 0 && width > 0) {
    return Math.round(length * width * 100) / 100;
  }
  return undefined;
}

/**
 * Dimensi ruangan dari badan permintaan, sudah dipastikan berupa angka.
 *
 * Badan permintaan JSON dapat tiba sebagai array atau teks, dan keduanya punya
 * `.length` — membacanya begitu saja lalu menyimpannya sebagai panjang ruangan
 * adalah type confusion (CodeQL). Karena itu bentuknya dipastikan objek lebih
 * dulu, lalu tiap dimensi diperiksa sebagai angka; tanpa pemeriksaan itu
 * `Math.round(length * width)` dapat menjadi NaN.
 */
function roomDimensions(data: unknown) {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    throw Errors.badRequest('Badan permintaan harus berupa objek');
  }
  const body = data as { length?: unknown; width?: unknown; area?: unknown };
  const number = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  return {
    length: number(body.length),
    width: number(body.width),
    area: number(body.area),
  };
}

export async function createRoom(data: CreateRoomInput) {
  const { length, width, area } = roomDimensions(data);

  return prisma.facilityRoom.create({
    data: {
      unitId: data.unitId,
      buildingId: data.buildingId,
      roomTypeId: data.roomTypeId,
      code: data.code,
      name: data.name,
      floor: data.floor,
      length,
      width,
      area: areaFromDimensions(length, width, area) ?? null,
      capacity: data.capacity,
      condition: data.condition,
      facilities: data.facilities ?? Prisma.JsonNull,
      isActive: data.isActive,
    },
    include: {
      unit: { select: { name: true } },
      building: { select: { name: true } },
      roomType: { select: { name: true } },
    },
  });
}

export async function updateRoom(id: string, data: UpdateRoomInput) {
  const { length, width, area } = roomDimensions(data);
  // `roomDimensions` reports a non-number as `undefined`, which Prisma reads as
  // "leave the column alone". A caller that clears a dimension sends `null`, so
  // it must stay `null` here or the API answers 200 and keeps the old size.
  const clearedDimension = data.length === null || data.width === null;

  return prisma.facilityRoom.update({
    where: { id },
    data: {
      buildingId: data.buildingId,
      roomTypeId: data.roomTypeId,
      code: data.code,
      name: data.name,
      floor: data.floor,
      length: data.length === null ? null : length,
      width: data.width === null ? null : width,
      // An explicit area wins, even when a dimension is cleared in the same
      // request; clearing a dimension only clears the area it would have
      // derived, never one the caller sent.
      area:
        data.area === null
          ? null
          : (areaFromDimensions(length, width, area) ?? (clearedDimension ? null : undefined)),
      capacity: data.capacity,
      condition: data.condition,
      facilities: data.facilities === null ? Prisma.JsonNull : data.facilities,
      isActive: data.isActive,
    },
  });
}

/**
 * Hapus ruangan yang tidak lagi dirujuk.
 *
 * Penghapusan berjalan di dalam transaksi yang mengunci baris ruangan lebih
 * dulu. Baris baru yang merujuk ruangan ini — keluhan atau aset — meminta kunci
 * `KEY SHARE` pada baris yang sama, sehingga tidak ada rujukan yang bisa masuk
 * di antara hitungan dan penghapusan. Tanpa kunci itu, keluhan yang tersimpan
 * setelah hitungan kehilangan lokasinya tanpa pemberitahuan (`SetNull`).
 *
 * Rujukan aktif dan riwayat dipisahkan: aset yang sudah dihapus tetap menyimpan
 * ruangan ini sebagai lokasi historisnya, dan penghapusan ruangan akan
 * mengosongkan riwayat itu. Karena itu ruangan yang hanya dirujuk riwayat
 * ditolak dengan arahan untuk menonaktifkannya, bukan dihapus diam-diam.
 */
export async function deleteRoom(id: string) {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "facility_rooms" WHERE id = ${id} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw Errors.notFound('Ruangan');
    }

    const [activeAssets, archivedAssets, complaintCount] = await Promise.all([
      tx.asset.count({ where: { roomId: id, deletedAt: null } }),
      tx.asset.count({ where: { roomId: id, deletedAt: { not: null } } }),
      tx.complaint.count({ where: { roomId: id } }),
    ]);

    if (activeAssets > 0 || complaintCount > 0) {
      throw Errors.conflict(
        `Tidak dapat menghapus ruangan yang masih dirujuk oleh ${activeAssets} aset dan ${complaintCount} keluhan. Pindahkan atau hapus rujukan tersebut terlebih dahulu.`
      );
    }

    if (archivedAssets > 0) {
      throw Errors.conflict(
        `Ruangan ini masih menjadi lokasi riwayat ${archivedAssets} aset yang sudah dihapus, dan menghapusnya akan mengosongkan riwayat itu. Nonaktifkan ruangan ini untuk mengarsipkannya.`
      );
    }

    return tx.facilityRoom.delete({ where: { id } });
  });
}

// ==================== SUMMARY SERVICE ====================

export async function getFacilitiesSummary(query: SummaryQuery) {
  const { unitId } = query;

  const whereClause: Prisma.LandWhereInput = {};
  if (unitId) whereClause.unitId = unitId;

  const [lands, buildings, rooms, roomsByType, roomsByCondition] = await Promise.all([
    prisma.land.aggregate({
      where: whereClause,
      _count: true,
      _sum: { area: true },
    }),
    prisma.building.aggregate({
      where: whereClause as Prisma.BuildingWhereInput,
      _count: true,
      _sum: { buildingArea: true },
    }),
    prisma.facilityRoom.aggregate({
      where: whereClause as Prisma.FacilityRoomWhereInput,
      _count: true,
      _sum: { area: true, capacity: true },
    }),
    prisma.facilityRoom.groupBy({
      by: ['roomTypeId'],
      where: whereClause as Prisma.FacilityRoomWhereInput,
      _count: true,
    }),
    prisma.facilityRoom.groupBy({
      by: ['condition'],
      where: whereClause as Prisma.FacilityRoomWhereInput,
      _count: true,
    }),
  ]);

  // Get room type names
  const roomTypeIds = roomsByType.map((r) => r.roomTypeId);
  const roomTypes = await prisma.roomType.findMany({
    where: { id: { in: roomTypeIds } },
    select: { id: true, name: true },
  });
  const roomTypeMap = new Map(roomTypes.map((rt) => [rt.id, rt.name]));

  return {
    lands: {
      count: lands._count,
      totalArea: lands._sum.area || 0,
    },
    buildings: {
      count: buildings._count,
      totalArea: buildings._sum.buildingArea || 0,
    },
    rooms: {
      count: rooms._count,
      totalArea: rooms._sum.area || 0,
      totalCapacity: rooms._sum.capacity || 0,
    },
    roomsByType: roomsByType.map((r) => ({
      type: roomTypeMap.get(r.roomTypeId) || 'Unknown',
      count: r._count,
    })),
    roomsByCondition: roomsByCondition.map((r) => ({
      condition: r.condition,
      count: r._count,
    })),
  };
}
