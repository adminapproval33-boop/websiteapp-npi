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
