import { test, expect } from "./fixtures/auth.fixture";
import {
  apiLogin,
  apiRequest,
  loginAs,
  SEED_USERS,
  type AuthSession,
} from "./helpers/auth-api";
import { isProductionApi } from "./helpers/api-env";

/**
 * Fasilitas — the three "Tambah" dialogs save (#1205).
 *
 * The land form sent `name`/`nop` and no `code`, the building form sent
 * `length`/`width` and no `buildingArea`, and the room form sent neither
 * `unitId` nor `condition`; the API answered 400 for all three. This drives the
 * real dialogs against the real API and reads each row back, so a field the
 * form stops sending (or one the API stops accepting) fails here.
 *
 * Writes, so it skips itself against a production API.
 */

test.describe.configure({ mode: "serial" });

const STAMP = Date.now().toString(36).toUpperCase();
const LAND_CODE = `TNH-${STAMP}`;
const BUILDING_CODE = `GD-${STAMP}`;
const BUILDING_NAME = `Gedung Uji ${STAMP}`;
const ROOM_CODE = `RG-${STAMP}`;
const ROOM_NAME = `Ruang Uji ${STAMP}`;

interface LandRow {
  id: string;
  code: string;
}
interface BuildingRow {
  id: string;
  code: string;
}
interface RoomRow {
  id: string;
  code: string;
  /** Prisma serialises the Decimal column as a string. */
  area: number | string | null;
}

test.describe("Fasilitas — tambah tanah, gedung, dan ruang", () => {
  let admin: AuthSession;
  let roomTypeId = "";
  let roomTypeName = "";
  let createdRoomTypeId = "";
  let landId = "";
  let buildingId = "";
  let roomId = "";
  /** Lands created only to fill the picker's first page (#1232). */
  const pagedLandIds: string[] = [];

  test.beforeAll(async () => {
    test.skip(
      await isProductionApi(),
      "menulis data fasilitas; tidak dijalankan di produksi",
    );
    admin = await apiLogin(SEED_USERS.superAdmin);

    const types = await apiRequest<{
      data: { id: string; code: string; name: string }[];
    }>(admin, "GET", "/facilities/room-types");
    const existing =
      types.data.find((type) => type.code === "KELAS") ?? types.data[0];
    if (existing) {
      roomTypeId = existing.id;
      roomTypeName = existing.name;
    } else {
      const created = await apiRequest<{ data: { id: string; name: string } }>(
        admin,
        "POST",
        "/facilities/room-types",
        { code: `E2E${STAMP}`.slice(0, 20), name: `Tipe Uji ${STAMP}` },
      );
      roomTypeId = created.data.id;
      roomTypeName = created.data.name;
      createdRoomTypeId = created.data.id;
    }
  });

  test.afterAll(async () => {
    if (!admin) return;
    const quietly = (p: Promise<unknown>) => p.catch(() => undefined);
    if (roomId)
      await quietly(apiRequest(admin, "DELETE", `/facilities/rooms/${roomId}`));
    if (buildingId)
      await quietly(
        apiRequest(admin, "DELETE", `/facilities/buildings/${buildingId}`),
      );
    if (landId)
      await quietly(apiRequest(admin, "DELETE", `/facilities/lands/${landId}`));
    for (const id of pagedLandIds)
      await quietly(apiRequest(admin, "DELETE", `/facilities/lands/${id}`));
    if (createdRoomTypeId)
      await quietly(
        apiRequest(
          admin,
          "DELETE",
          `/facilities/room-types/${createdRoomTypeId}`,
        ),
      );
  });

  test("menambah tanah, gedung, dan ruang lewat dialog", async ({ page }) => {
    await loginAs(page, "superAdmin");
    await page.goto("/facilities");
    await expect(
      page.getByRole("heading", { name: "Manajemen Fasilitas" }),
    ).toBeVisible({ timeout: 15000 });

    // ---- Tanah -----------------------------------------------------------
    await page.getByRole("tab", { name: "Tanah" }).click();
    await page.getByRole("button", { name: "Tambah Tanah" }).click();
    let dialog = page.getByRole("dialog");
    await dialog.getByLabel("Kode Tanah").fill(LAND_CODE);
    await dialog.getByRole("combobox").nth(0).click();
    await page.getByRole("option").first().click();
    await dialog.getByLabel("Luas (m²)").fill("120");
    await dialog.getByLabel("Alamat").fill("Jl. Uji Fasilitas No. 1");
    await dialog.getByRole("button", { name: "Simpan" }).click();
    await expect(page.getByText("Tanah berhasil ditambahkan")).toBeVisible();

    // The list is ordered by code and paged; search for the new row instead
    // of assuming it lands on page 1.
    const search = page.getByPlaceholder("Cari...");
    await search.fill(LAND_CODE);
    await expect(page.getByText(LAND_CODE)).toBeVisible({ timeout: 15000 });

    const lands = await apiRequest<{ data: LandRow[] }>(
      admin,
      "GET",
      `/facilities/lands?search=${encodeURIComponent(LAND_CODE)}&limit=100`,
    );
    landId = lands.data.find((land) => land.code === LAND_CODE)!.id;

    // ---- Gedung ----------------------------------------------------------
    await page.getByRole("tab", { name: "Gedung" }).click();
    await page.getByRole("button", { name: "Tambah Gedung" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Nama Gedung").fill(BUILDING_NAME);
    await dialog.getByLabel("Kode Gedung").fill(BUILDING_CODE);
    await dialog.getByRole("combobox").nth(0).click();
    await page.getByRole("option").first().click();
    await dialog.getByRole("combobox").nth(1).click();
    // The option names the address as well as the code: the code is unique per
    // unit, so two units can show the same one.
    const landOption = page.getByRole("option", { name: LAND_CODE });
    await expect(landOption).toContainText("Jl. Uji Fasilitas No. 1");
    await landOption.click();
    await dialog.getByLabel("Luas Bangunan (m²)").fill("240");
    await dialog.getByRole("button", { name: "Simpan" }).click();
    await expect(page.getByText("Gedung berhasil ditambahkan")).toBeVisible();

    await search.fill(BUILDING_NAME);
    await expect(page.getByText(BUILDING_NAME)).toBeVisible({
      timeout: 15000,
    });

    const buildings = await apiRequest<{ data: BuildingRow[] }>(
      admin,
      "GET",
      `/facilities/buildings?search=${encodeURIComponent(BUILDING_CODE)}&limit=100`,
    );
    buildingId = buildings.data.find(
      (building) => building.code === BUILDING_CODE,
    )!.id;

    // ---- Ruang -----------------------------------------------------------
    await page.getByRole("tab", { name: "Ruang", exact: true }).click();
    await page.getByRole("button", { name: "Tambah Ruang" }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByLabel("Nama Ruang").fill(ROOM_NAME);
    await dialog.getByLabel("Kode Ruang").fill(ROOM_CODE);
    await dialog.getByRole("combobox").nth(0).click();
    await page.getByRole("option", { name: BUILDING_NAME }).click();
    await dialog.getByRole("combobox").nth(1).click();
    await page.getByRole("option", { name: roomTypeName }).click();
    await dialog.getByLabel("Panjang (m)").fill("8");
    await dialog.getByLabel("Lebar (m)").fill("6");
    await expect(dialog.getByText("Luas tersimpan: 48 m²")).toBeVisible();
    await dialog.getByRole("button", { name: "Simpan" }).click();
    await expect(page.getByText("Ruang berhasil ditambahkan")).toBeVisible();

    await search.fill(ROOM_NAME);
    await expect(page.getByText(ROOM_NAME)).toBeVisible({ timeout: 15000 });

    const rooms = await apiRequest<{ data: RoomRow[] }>(
      admin,
      "GET",
      `/facilities/rooms?search=${encodeURIComponent(ROOM_CODE)}&limit=100`,
    );
    const room = rooms.data.find((r) => r.code === ROOM_CODE)!;
    roomId = room.id;
    // The dialog asked only for dimensions; the stored area is their product.
    expect(Number(room.area)).toBe(48);
    expect(roomTypeId).toBeTruthy();
  });

  test("bidang tanah di luar halaman pertama tetap bisa dipilih", async ({
    page,
  }) => {
    // The picker used to show only the first 20 lands of the unit, so a unit
    // with 21 fields had one that could never be chosen (#1232). The dialog now
    // searches the unit's lands on the server; this proves the 21st is reachable.
    const units = await apiRequest<{ data: { id: string; name: string }[] }>(
      admin,
      "GET",
      "/units?limit=100",
    );
    const unit = units.data[0];
    const codes = Array.from(
      { length: 21 },
      (_, index) => `E2E-TNH-${STAMP}-${String(index + 1).padStart(2, "0")}`,
    );
    for (const code of codes) {
      const created = await apiRequest<{ data: { id: string } }>(
        admin,
        "POST",
        "/facilities/lands",
        {
          unitId: unit.id,
          code,
          address: `Jl. Halaman Kedua ${code}`,
          area: 100,
          ownership: "MILIK_SENDIRI",
        },
      );
      pagedLandIds.push(created.data.id);
    }

    await loginAs(page, "superAdmin");
    await page.goto("/facilities");
    await page.getByRole("tab", { name: "Gedung" }).click();
    await page.getByRole("button", { name: "Tambah Gedung" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox").nth(0).click();
    await page.getByRole("option", { name: unit.name }).first().click();

    const lastCode = codes[codes.length - 1];
    await dialog.getByRole("combobox").nth(1).click();
    await expect(page.getByRole("option", { name: lastCode })).toHaveCount(0);
    // Close the picker first: while a Radix popover is open the dialog behind
    // it is `aria-hidden`, so its search box cannot be found until it closes.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("option", { name: lastCode })).toHaveCount(0);

    await dialog.getByLabel("Cari tanah").fill(lastCode);
    await dialog.getByRole("combobox").nth(1).click();
    const option = page.getByRole("option", { name: lastCode });
    await expect(option).toBeVisible({ timeout: 15000 });
    await option.click();
    await expect(dialog.getByRole("combobox").nth(1)).toContainText(lastCode);
  });
});
