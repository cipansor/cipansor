import { LEGACY_ROLE_EXPANSION } from "@cipansor/shared";
import { getActiveRoleCode, type RbacUser } from "@/lib/rbac";

/**
 * Apa yang boleh dilakukan akun ini di layar Muhadatsah.
 *
 * Sumbernya `authorize()` di
 * `apps/api/src/modules/muhadatsah/muhadatsah.routes.ts`: menghapus hanya
 * Super Admin dan admin unit; menjadwalkan, menilai, dan membatalkan juga guru.
 * Tombol yang tampil adalah tombol yang tidak akan dijawab 403.
 *
 * Dibaca dari `RoleCode` penugasan aktif, bukan dari bucket `UserRole` lama:
 * `authorize()` memperluas `UserRole.X` menjadi daftar RoleCode
 * (`LEGACY_ROLE_EXPANSION`) dan membandingkannya dengan roleCode di token.
 * Bucket lama menjawab berbeda — `getEffectiveRole` dapat jatuh ke kolom peran
 * lama dan menggolongkan setiap kode yang tidak dikenal sebagai staf, sehingga
 * gerbang ini dan API tidak lagi menjawab hal yang sama.
 */
const WRITE_ROLE_CODES = new Set([
  ...LEGACY_ROLE_EXPANSION.SUPER_ADMIN,
  ...LEGACY_ROLE_EXPANSION.UNIT_ADMIN,
  ...LEGACY_ROLE_EXPANSION.TEACHER,
]);

const DELETE_ROLE_CODES = new Set([
  ...LEGACY_ROLE_EXPANSION.SUPER_ADMIN,
  ...LEGACY_ROLE_EXPANSION.UNIT_ADMIN,
]);

export function muhadatsahAccessOf(user: RbacUser | null | undefined) {
  const roleCode = getActiveRoleCode(user);
  return {
    canWrite: !!roleCode && WRITE_ROLE_CODES.has(roleCode),
    canDelete: !!roleCode && DELETE_ROLE_CODES.has(roleCode),
  };
}
