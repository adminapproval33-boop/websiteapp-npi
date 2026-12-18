/** Parser %GR (Master Data Cooispi, upload Referensi Order/PO) -- dipindah ke
 * sini (2026-12-03) dari dashboard.routes.ts supaya BISA dipakai lib/tankBooking.ts
 * & premixAftermix.routes.ts juga TANPA bikin circular import (dashboard.routes.ts
 * sendiri sudah import dari lib/tankBooking.ts). dashboard.routes.ts, approval.routes.ts,
 * & orderDelayAlertScheduler.ts tetap import `parsePctGR` dari sini (re-export
 * di dashboard.routes.ts) -- SATU definisi, jangan duplikat. */
export function parsePctGR(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const n = Number(raw.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/** Ambang %GR SAP utk Order dianggap "sudah selesai" / tanki dianggap kosong
 * (2026-12-18, instruksi eksplisit user -- kesepakatan grup WhatsApp "Tank
 * Booking System - PBI": GR>80% tanki langsung dianggap kosong, krn sisa 20%
 * aktualnya cuma proses packing tanpa label yg dicatat manual via GR Manual
 * terpisah di sistem -- REVISI dari ambang lama >95%). SATU definisi dipakai
 * semua tempat yg mengecek "Order ini sudah selesai secara SAP": lib/tankBooking.ts,
 * dashboard.routes.ts (buildTankStatusMap/getProductionOrderRows, KECUALI
 * buildMesinStatusMap -- kesepakatan ini SPESIFIK soal tanki, bukan mesin
 * Milling, jadi ambang mesin TETAP >95%, hardcoded terpisah di sana),
 * premixAftermix.routes.ts, orderDelayAlertScheduler.ts -- JANGAN diubah
 * salah satu tanpa yg lain. Frontend (ProductionOrderDashboardPage.tsx,
 * PremixAftermixPage.tsx) TIDAK bisa import ini lintas package server/web,
 * jadi nilainya DIDUPLIKASI manual di sana -- tetap WAJIB disamakan kalau
 * ambang ini berubah lagi. */
export const DONE_PCT_GR_THRESHOLD = 80;
