import { Router, Response } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import { asyncRoute, HttpError } from "../../middleware/errorHandler";
import { requireAuth, requireWrite, requireMenuView, AuthedRequest } from "../../middleware/auth";
import { createUploader, uploadToBlob } from "../../lib/uploadStorage";
import * as stageGate from "../../lib/stageGate";
import { MENU_LABELS, getMenuLevel } from "../../lib/menuAccess";
import { sanitizeNik, sanitizeMembers } from "../../lib/employeeNik";
import { isValidTankCode } from "../../lib/tankCode";
import { notFutureDate } from "../../lib/dateValidation";
import { parseQtyNumber } from "../../lib/qty";
import { parsePctGR, DONE_PCT_GR_THRESHOLD } from "../../lib/pctGr";

export const premixAftermixRouter = Router();
premixAftermixRouter.use(requireAuth);

const sectionEnum = z.enum(["PREMIX", "AFTERMIX"]);

/** Booking ("Booking Premix"/"Booking Aftermix" dari pop-up Info Proses,
 * lihat lib/tankBooking.ts) utk 1 section, DEDUPE ke baris PALING BARU per
 * Order -- dipakai KEDUA antrian (premix-pwo-queue & aftermix-pwo-queue di
 * bawah) supaya Order yg SUDAH dibooking tapi belum eligible scr syarat biasa
 * (mis. Aftermix blm py "Milling - DN") tetap kelihatan di sini, BUKAN cuma
 * di Kalender (2026-09-29, instruksi eksplisit user: "2 menu itu harus bisa
 * saling terkoneksi"). Booking dgn Rencana Mulai TERISI otomatis sudah
 * dijadwalkan ke Kalender saat disimpan (lihat POST /tank-manual-input/
 * booking) -- frontend sendiri yg menyembunyikan kartu ini dari strip drag
 * KALAU Order-nya sudah kedapatan di /pwo-schedule (lihat `scheduledOrders`
 * di PremixAftermixPage.tsx), jadi di sini TIDAK perlu cek PwoSchedule sama
 * sekali, cukup selalu sertakan booking apa adanya. */
async function fetchSectionBookings(section: "PREMIX" | "AFTERMIX") {
  const prefix = section === "PREMIX" ? "Booking Premix" : "Booking Aftermix";
  const rows = await prisma.tankManualInput.findMany({
    where: { remark: { startsWith: prefix } },
    orderBy: { timestamp: "desc" },
  });
  const latestByOrder = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    if (!latestByOrder.has(r.order)) latestByOrder.set(r.order, r);
  }
  return latestByOrder;
}

// Transform ke `null` (bukan `undefined`) supaya kalau field ini DIKOSONGKAN
// saat Edit, Prisma benar-benar meng-null-kannya di database -- Prisma
// `update()` menganggap `undefined` sebagai "jangan ubah field ini", jadi
// kalau di-transform ke undefined nilai lama malah tetap nyangkut.
const optionalDate = z
  .union([z.literal(""), z.null(), z.undefined(), z.coerce.date()])
  .transform((v) => (v ? v : null));

/** SAMA seperti optionalDate, tapi wajib terisi (bukan boleh dikosongkan) --
 * dipakai utk Form Received, yg direvisi 2026-07-28 sesuai penegasan
 * eksplisit user: "kolom lain KECUALI Start/Finish/Member/Qty-Man wajib
 * terisi" dibaca sbg wajib BASELINE (berlaku di setiap Save), BUKAN cuma
 * trigger tahap begitu Form Received itu sendiri diisi. */
const requiredDate = z
  .union([z.literal(""), z.null(), z.undefined(), z.coerce.date()])
  .transform((v) => (v ? v : null))
  .refine((v): v is Date => v !== null, { message: "Form Received wajib diisi." });

const saveSchema = z
  .object({
    section: sectionEnum,
    order: z.string().trim().min(1, "Order wajib diisi."),
    materialNumber: z.string().trim().min(1, "Material Number wajib diisi."),
    materialDescription: z.string().trim().min(1, "Material Description wajib diisi."),
    batch: z.string().trim().min(1, "Batch wajib diisi."),
    orderQty: z.string().trim().min(1, "Order Qty wajib diisi."),
    plant: z.string().trim().min(1, "Plant wajib diisi."),
    iuPlant: z.string().trim().min(1, "IU Plant wajib diisi."),
    spvProduksi: z.string().trim().min(1, "Nama SPV Produksi wajib diisi."),
    spvProduksiNik: z.string().trim().optional().nullable(),
    members: z
      .array(z.object({ name: z.string().trim().min(1), nik: z.string().trim().optional().nullable() }))
      .optional(),
    qtyPerMan: z.string().optional(),
    start: notFutureDate(optionalDate, "Start"),
    leader: z.string().trim().min(1, "Leader wajib diisi."),
    leaderNik: z.string().trim().optional().nullable(),
    finish: notFutureDate(optionalDate, "Finish"),
    codeTanki: z.string().trim().min(1, "Code Tanki wajib diisi."),
    formReceived: notFutureDate(requiredDate, "Form Received"),
    remark: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    // PREMIX & AFTERMIX -- SAMA PERSIS. Form Received/Leader/Material Number/
    // dst sudah wajib TANPA SYARAT lewat skema di atas (direvisi 2026-07-28,
    // lihat requiredDate). Sisa tahap granular cuma 1: Start terisi -> Member
    // & Qty/Man (Liter) jadi wajib (KECUALI Finish); Finish terisi -> Start
    // jadi wajib -- gak logis selesai sebelum mulai.
    const hasStart = data.start != null;
    const hasFinish = data.finish != null;
    const hasMembers = (data.members?.length ?? 0) > 0;
    const hasQtyPerMan = Boolean(data.qtyPerMan && data.qtyPerMan.trim());

    if (hasStart) {
      if (!hasMembers) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["members"], message: "Member wajib diisi kalau Start sudah diisi." });
      if (!hasQtyPerMan) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["qtyPerMan"], message: "Qty/Man (Liter) wajib diisi kalau Start sudah diisi." });
    }
    if (hasFinish && !hasStart) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["finish"], message: "Finish hanya boleh diisi kalau Start sudah diisi." });
    }
  });

/// Data terakhir untuk Order ini DI MODUL/SECTION YANG SAMA (bukan lintas
/// modul seperti /master-data/order-context) -- dipakai supaya begitu Order
/// yang sama diketik lagi di modul yang sama, semua kolom yang sudah pernah
/// diisi (SPV Produksi, Leader, Member, Start, Finish, dst) langsung muncul.
premixAftermixRouter.get(
  "/latest-by-order/:order",
  asyncRoute(async (req: AuthedRequest, res) => {
    const order = String(req.params.order).trim();
    const section = sectionEnum.safeParse(req.query.section);
    if (section.success && !checkSectionMenuView(req, res, section.data)) return;
    const latest = await prisma.premixAftermixLog.findFirst({
      where: { order, ...(section.success ? { section: section.data } : {}) },
      orderBy: { timestamp: "desc" },
    });
    res.json({ success: true, data: latest });
  })
);

/**
 * "PWO Schedule & Queue" khusus PREMIX -- BEDA dari antrian Milling/Aftermix/
 * Colour Matching (sumbernya History tahap SEBELUMNYA), Premix adalah tahap
 * PERTAMA jadi tidak py tahap sebelumnya -- sumbernya langsung Master Data
 * Cooispi (Referensi Order/PO SAP-COOISPI), sesuai instruksi eksplisit user
 * (2026-07-29, ditegaskan ulang 2026-07-30). Order masuk antrian ini kalau:
 * 1) Ada di Master Data Cooispi, DAN
 * 2) Material Number-nya PERNAH py histori Premix (lintas Order manapun) --
 *    kalau Material Number itu memang tidak pernah lewat Premix, dianggap
 *    produk itu prosesnya TANPA Premix (bukan bug, bukan "ketinggalan"),
 *    jadi TIDAK masuk antrian, DAN
 * 3) Start-nya BELUM terisi (bukan "belum py baris Premix sama sekali") --
 *    Order yg SUDAH py baris PremixLog tapi baru Form Received (Start belum
 *    diisi) TETAP di antrian ini, DIPERBAIKI 2026-07-30 sesuai instruksi
 *    eksplisit user supaya konsisten dgn pola Milling/Aftermix/Colour
 *    Matching (sebelumnya salah exclude begitu ADA baris Premix apa pun), DAN
 * 4) BELUM masuk tahap manapun setelah Premix (Milling, Aftermix, Colour
 *    Matching, Approval, Packing) -- kalau sudah, berarti Premix-nya sudah
 *    pasti "terlewati" entah kenapa tidak tercatat, jadi tidak relevan lagi
 *    ditampilkan sbg "menunggu Premix".
 * MasterOrder TIDAK py kolom timestamp "kapan Order ini pertama muncul" yg
 * bisa diandalkan (updatedAt ikut ke-refresh tiap kali file di-upload ulang,
 * termasuk utk Order lama) -- diurutkan `id` ASC (urutan insert) sbg proxy
 * FIFO, bukan tanggal.
 */
premixAftermixRouter.get(
  "/premix-pwo-queue",
  requireMenuView("premix"),
  asyncRoute(async (_req, res) => {
    const [masterOrders, premixLogs, millingOrders, aftermixOrders, colourMatchingOrders, approvalOrders, packingOrders] = await Promise.all([
      prisma.masterOrder.findMany({
        select: { id: true, order: true, materialNumber: true, materialDescription: true, batch: true, orderQty: true, plant: true },
        orderBy: { id: "asc" },
      }),
      prisma.premixAftermixLog.findMany({ where: { section: "PREMIX" }, orderBy: { timestamp: "desc" } }),
      prisma.millingLog.findMany({ select: { order: true } }),
      prisma.premixAftermixLog.findMany({ where: { section: "AFTERMIX" }, select: { order: true } }),
      prisma.colourMatchingLog.findMany({ select: { order: true } }),
      prisma.approvalSchedule.findMany({ select: { order: true } }),
      prisma.packingLog.findMany({ select: { order: true } }),
    ]);

    const premixMaterialSet = new Set(
      premixLogs.filter((r): r is typeof r & { materialNumber: string } => r.materialNumber != null).map((r) => r.materialNumber)
    );

    // Dedupe ke baris Premix PALING TERAKHIR per Order, lalu ambil yg
    // Start-nya SUDAH terisi -- syarat #3 di atas (beda dari sebelumnya yg
    // langsung exclude begitu ADA baris apa pun). Baris Form-Received-only
    // (belum ada di set ini) tetap dipakai jg utk menyuguhkan formReceived-nya
    // sendiri di kolom queue, bukan cuma referensi Master Data polos.
    const latestPremixByOrder = new Map<string, (typeof premixLogs)[number]>();
    for (const r of premixLogs) {
      if (!latestPremixByOrder.has(r.order)) latestPremixByOrder.set(r.order, r);
    }
    const startedPremixOrderSet = new Set(
      Array.from(latestPremixByOrder.values())
        .filter((r) => r.start != null)
        .map((r) => r.order)
    );

    const pastPremixOrderSet = new Set([
      ...millingOrders.map((r) => r.order),
      ...aftermixOrders.map((r) => r.order),
      ...colourMatchingOrders.map((r) => r.order),
      ...approvalOrders.map((r) => r.order),
      ...packingOrders.map((r) => r.order),
    ]);

    const data = masterOrders
      .filter(
        (r) =>
          r.materialNumber != null &&
          premixMaterialSet.has(r.materialNumber) &&
          !startedPremixOrderSet.has(r.order) &&
          !pastPremixOrderSet.has(r.order)
      )
      .map((r) => ({
        order: r.order,
        materialNumber: r.materialNumber,
        materialDescription: r.materialDescription,
        batch: r.batch,
        orderQty: r.orderQty,
        plant: r.plant,
        // Kalau sudah ada baris Premix Form-Received-only utk Order ini,
        // tampilkan tanggalnya -- lebih informatif drpd cuma referensi
        // Master Data polos.
        formReceived: latestPremixByOrder.get(r.order)?.formReceived ?? null,
      }));

    // Order yg sudah dibooking (Booking Premix) tapi belum masuk `data` di
    // atas (mis. belum ada di Master Data Cooispi, atau Material-nya belum
    // py histori Premix) -- tetap disertakan spy antrian & booking terkoneksi.
    const alreadyIncluded = new Set(data.map((r) => r.order));
    const premixBookings = await fetchSectionBookings("PREMIX");
    const bookingOrders = Array.from(premixBookings.keys()).filter((o) => !alreadyIncluded.has(o));
    const bookingMasterOrders = bookingOrders.length
      ? await prisma.masterOrder.findMany({
          where: { order: { in: bookingOrders } },
          select: { order: true, materialNumber: true, materialDescription: true, batch: true, orderQty: true, plant: true },
        })
      : [];
    const bookingMasterByOrder = new Map(bookingMasterOrders.map((m) => [m.order, m]));
    const bookingRows = bookingOrders
      .filter((o) => !startedPremixOrderSet.has(o) && !pastPremixOrderSet.has(o))
      .map((order) => {
        const b = premixBookings.get(order)!;
        const master = bookingMasterByOrder.get(order);
        return {
          order,
          materialNumber: master?.materialNumber ?? b.materialNumber ?? null,
          materialDescription: master?.materialDescription ?? b.materialDescription ?? null,
          batch: master?.batch ?? b.batch ?? null,
          orderQty: master?.orderQty ?? b.orderQty ?? null,
          plant: master?.plant ?? null,
          formReceived: null,
        };
      });

    res.json({ success: true, data: [...data, ...bookingRows] });
  })
);

/**
 * 1 baris MillingLog "selesai" -- syarat lengkap (Finish, Start, Form
 * Received, Leader, Code Tanki 1, Code Mesin, Member, Qty Act, Fineness,
 * Visco, Suhu semua terisi) -- SAMA PERSIS dgn millingProcessLabel di
 * dashboard.routes.ts. Dulu namanya `isMillingDone` dan dipakai langsung ke
 * baris PALING TERAKHIR per Order -- DIREVISI 2026-08-23 (dukung "tanki
 * turunan", lihat komentar isMillingDoneForOrder di bawah) jadi cuma predikat
 * PER-BARIS, keputusan "Order ini sudah Milling - DN atau belum" sekarang di
 * isMillingDoneForOrder (agregat SEMUA baris tanki utk Order itu).
 */
function isMillingRowComplete(r: {
  formReceived: Date | null;
  start: Date | null;
  finish: Date | null;
  leader: string | null;
  codeTanki1: string | null;
  codeMesin: string | null;
  members: unknown;
  qtyAct: string | null;
  fineness: unknown;
  visco: unknown;
  suhu: unknown;
}): boolean {
  const hasLeader = Boolean(r.leader && r.leader.trim());
  const hasCodeTanki1 = Boolean(r.codeTanki1 && r.codeTanki1.trim());
  const hasCodeMesin = Boolean(r.codeMesin && r.codeMesin.trim());
  const hasMembers = Array.isArray(r.members) && r.members.length > 0;
  const hasQtyAct = Boolean(r.qtyAct && r.qtyAct.trim());
  const hasReadings = (v: unknown) => Array.isArray(v) && v.some((x) => typeof x === "string" && x.trim().length > 0);
  return Boolean(
    r.finish &&
      r.start &&
      r.formReceived &&
      hasLeader &&
      hasCodeTanki1 &&
      hasCodeMesin &&
      hasMembers &&
      hasQtyAct &&
      hasReadings(r.fineness) &&
      hasReadings(r.visco) &&
      hasReadings(r.suhu)
  );
}

/**
 * "Milling - DN" per Order (2026-08-23, dukung "tanki turunan" -- 1 Order
 * boleh dipecah ke beberapa baris MillingLog/tanki, diinput satu per satu di
 * sesi terpisah, lihat komentar sama & lebih lengkap di
 * stageGate.isMillingDone). SAMA definisinya dgn stageGate.isMillingDone
 * (SUM Qty Act dari semua baris tanki yg "selesai" >= Order Qty ACUAN), TAPI
 * fungsi ini SENGAJA terpisah (bukan reuse stageGate.isMillingDone) krn
 * syarat "baris selesai"-nya lebih ketat di sini (isMillingRowComplete --
 * ikut mensyaratkan Leader/Code Tanki 1/Code Mesin/Member/Fineness/Visco/Suhu,
 * bukan cuma formReceived+start+finish) sesuai kebutuhan gerbang antrian
 * Aftermix yg lebih strict drpd gerbang Milling->Aftermix biasa.
 *
 * Order Qty ACUAN (DIREVISI 2026-08-26, instruksi eksplisit user -- lihat
 * komentar lebih lengkap di stageGate.isMillingDone): Order Qty baris
 * PALING BARU (rowsForOrder[0], pemanggil sudah orderBy timestamp desc) jadi
 * acuan kalau admin mengedit-nya di form Input Milling, fallback ke Master
 * Data cuma kalau baris itu kosong.
 */
function isMillingDoneForOrder(
  rowsForOrder: (Parameters<typeof isMillingRowComplete>[0] & { orderQty: string | null })[],
  masterOrderQty: string | null | undefined
): boolean {
  const finishedRows = rowsForOrder.filter(isMillingRowComplete);
  if (finishedRows.length === 0) return false;
  const targetQty = parseQtyNumber(rowsForOrder[0].orderQty ?? masterOrderQty);
  if (targetQty <= 0) return true;
  const sumQtyAct = finishedRows.reduce((sum, r) => sum + parseQtyNumber(r.qtyAct), 0);
  return sumQtyAct >= targetQty;
}

/**
 * "PWO Schedule & Queue" khusus AFTERMIX -- daftar PWO (Order) yang sudah
 * "Milling - DN" dan SEDANG MENUNGGU dikerjakan Aftermix, DIREVISI TOTAL
 * 2026-07-29 sesuai instruksi eksplisit user (dari versi 2026-07-26), pola
 * SAMA PERSIS dgn revisi /colour-matching/pwo-queue:
 * 1) Order Milling - DN SEKARANG juga wajib Material Number-nya PERNAH py
 *    histori Aftermix (lintas Order/Batch manapun) -- Material yg memang
 *    tidak pernah lewat Aftermix tidak lagi otomatis nyangkut di antrian ini.
 * 2) Order yg SUDAH py baris Aftermix (premixAftermixLog section AFTERMIX)
 *    tapi Start-nya BELUM terisi (baru Form Received) TETAP di antrian ini --
 *    SEBELUMNYA begitu ADA baris Aftermix sama sekali langsung dikeluarkan;
 *    sekarang baru dikeluarkan begitu Start-nya terisi.
 * Order yg sudah masuk tahap SETELAH Aftermix (Colour Matching, Approval,
 * Packing) tetap dikeluarkan dari antrian spt sebelumnya. Diurutkan Finish
 * Milling paling awal duluan (FIFO).
 */
premixAftermixRouter.get(
  "/aftermix-pwo-queue",
  requireMenuView("aftermix"),
  asyncRoute(async (_req, res) => {
    const [millingLogs, aftermixLogs, colourMatchingOrders, approvalOrders, packingOrders] = await Promise.all([
      prisma.millingLog.findMany({ orderBy: { timestamp: "desc" } }),
      prisma.premixAftermixLog.findMany({ where: { section: "AFTERMIX" }, orderBy: { timestamp: "desc" } }),
      prisma.colourMatchingLog.findMany({ select: { order: true } }),
      prisma.approvalSchedule.findMany({ select: { order: true } }),
      prisma.packingLog.findMany({ select: { order: true } }),
    ]);

    // Material Number yg PERNAH py histori Aftermix (lintas Order manapun) --
    // syarat #1 di atas.
    const aftermixMaterialSet = new Set(
      aftermixLogs.filter((r): r is typeof r & { materialNumber: string } => r.materialNumber != null).map((r) => r.materialNumber)
    );

    // Dedupe ke baris Aftermix PALING TERAKHIR per Order, lalu ambil yg
    // Start-nya SUDAH terisi -- syarat #2 di atas (beda dari sebelumnya yg
    // langsung exclude begitu ADA baris apa pun).
    const latestAftermixByOrder = new Map<string, (typeof aftermixLogs)[number]>();
    for (const r of aftermixLogs) {
      if (!latestAftermixByOrder.has(r.order)) latestAftermixByOrder.set(r.order, r);
    }
    const startedAftermixOrderSet = new Set(
      Array.from(latestAftermixByOrder.values())
        .filter((r) => r.start != null)
        .map((r) => r.order)
    );

    // Order yg sudah masuk tahap manapun SETELAH Aftermix -- dianggap sudah
    // "lewat" dari antrian menunggu Aftermix.
    const pastAftermixOrderSet = new Set([
      ...colourMatchingOrders.map((r) => r.order),
      ...approvalOrders.map((r) => r.order),
      ...packingOrders.map((r) => r.order),
    ]);

    // Dedupe ke status PALING TERAKHIR per Order (baris pertama yg ditemui,
    // krn millingLogs sudah diurutkan timestamp desc) -- dipakai utk field
    // DISPLAY (Code Tanki/Code Mesin/dst di tabel antrian, ringkasan tanki
    // TERAKHIR yg diinput utk Order itu). TIDAK LAGI dipakai utk keputusan
    // "Milling - DN"-nya sendiri (lihat groupedByOrder + isMillingDoneForOrder
    // di bawah, 2026-08-23, dukung "tanki turunan" -- 1 Order boleh py
    // beberapa baris MillingLog/tanki, jadi latest-row-only akan salah
    // menganggap Order belum Milling - DN begitu tanki BARU mulai diinput
    // walau tanki-tanki sebelumnya sudah tuntas).
    const latestByOrder = new Map<string, (typeof millingLogs)[number]>();
    const rowsByOrder = new Map<string, typeof millingLogs>();
    for (const r of millingLogs) {
      if (!latestByOrder.has(r.order)) latestByOrder.set(r.order, r);
      const arr = rowsByOrder.get(r.order);
      if (arr) arr.push(r);
      else rowsByOrder.set(r.order, [r]);
    }

    const masterOrders = await prisma.masterOrder.findMany({
      where: { order: { in: Array.from(rowsByOrder.keys()) } },
      select: { order: true, materialNumber: true, materialDescription: true, batch: true, orderQty: true, plant: true },
    });
    const masterByOrder = new Map(masterOrders.map((m) => [m.order, m]));

    const queueRows = Array.from(rowsByOrder.entries())
      .filter(([order, rows]) => {
        const latest = latestByOrder.get(order)!;
        return (
          isMillingDoneForOrder(rows, masterByOrder.get(order)?.orderQty) &&
          latest.materialNumber != null &&
          aftermixMaterialSet.has(latest.materialNumber) &&
          !startedAftermixOrderSet.has(order) &&
          !pastAftermixOrderSet.has(order)
        );
      })
      .map(([order, rows]) => {
        // Momen Milling BENAR2 tuntas utk Order ini = Finish PALING AKHIR di
        // antara baris2 tanki yg "selesai" (bisa jadi bukan finish milik
        // baris `latest` kalau ada tanki baru yg BELUM selesai ditambahkan
        // setelah target Qty tercapai) -- dipakai utk urutan FIFO di bawah,
        // BUKAN r.finish latest yg bisa saja null.
        const finishedRows = rows.filter(isMillingRowComplete);
        const doneAt = finishedRows.reduce((max, r) => (r.finish!.getTime() > max.getTime() ? r.finish! : max), finishedRows[0].finish!);
        return { order, doneAt };
      });
    queueRows.sort((a, b) => a.doneAt.getTime() - b.doneAt.getTime());

    const data = queueRows.map(({ order }) => {
      const r = latestByOrder.get(order)!;
      const master = masterByOrder.get(r.order);
      return {
        order: r.order,
        materialNumber: master?.materialNumber ?? r.materialNumber,
        materialDescription: master?.materialDescription ?? r.materialDescription,
        batch: master?.batch ?? r.batch,
        orderQty: master?.orderQty ?? r.orderQty,
        plant: master?.plant ?? r.plant,
        iuPlant: r.iuPlant,
        codeTanki1: r.codeTanki1,
        codeTanki2: r.codeTanki2,
        codeMesin: r.codeMesin,
        spvProduksi: r.spvProduksi,
        leader: r.leader,
        members: r.members,
        qtyAct: r.qtyAct,
        formReceived: r.formReceived,
        start: r.start,
        finish: r.finish,
        remark: r.remark,
      };
    });

    // Order yg sudah dibooking (Booking Aftermix) tapi belum masuk `data` di
    // atas (mis. belum "Milling - DN") -- tetap disertakan spy antrian &
    // booking terkoneksi (2026-09-29, instruksi eksplisit user).
    const alreadyIncluded = new Set(data.map((r) => r.order));
    const aftermixBookings = await fetchSectionBookings("AFTERMIX");
    const bookingOrders = Array.from(aftermixBookings.keys()).filter((o) => !alreadyIncluded.has(o));
    const bookingMasterOrders = bookingOrders.length
      ? await prisma.masterOrder.findMany({
          where: { order: { in: bookingOrders } },
          select: { order: true, materialNumber: true, materialDescription: true, batch: true, orderQty: true, plant: true },
        })
      : [];
    const bookingMasterByOrder = new Map(bookingMasterOrders.map((m) => [m.order, m]));
    const bookingRows = bookingOrders
      .filter((o) => !startedAftermixOrderSet.has(o) && !pastAftermixOrderSet.has(o))
      .map((order) => {
        const b = aftermixBookings.get(order)!;
        const master = bookingMasterByOrder.get(order);
        return {
          order,
          materialNumber: master?.materialNumber ?? b.materialNumber ?? null,
          materialDescription: master?.materialDescription ?? b.materialDescription ?? null,
          batch: master?.batch ?? b.batch ?? null,
          orderQty: master?.orderQty ?? b.orderQty ?? null,
          plant: master?.plant ?? null,
          iuPlant: null,
          codeTanki1: b.codeTanki,
          codeTanki2: null,
          codeMesin: null,
          spvProduksi: null,
          leader: null,
          members: null,
          qtyAct: null,
          formReceived: null,
          start: null,
          finish: null,
          remark: b.remark,
        };
      });

    res.json({ success: true, data: [...data, ...bookingRows] });
  })
);

premixAftermixRouter.get(
  "/history",
  asyncRoute(async (req: AuthedRequest, res) => {
    const section = sectionEnum.safeParse(req.query.section);
    if (section.success && !checkSectionMenuView(req, res, section.data)) return;
    const rows = await prisma.premixAftermixLog.findMany({
      where: section.success ? { section: section.data } : undefined,
      orderBy: { timestamp: "desc" },
      include: { attachments: true },
    });
    res.json({ success: true, data: rows });
  })
);

/** Section ("PREMIX"/"AFTERMIX") -> key View/Input/Hide (2026-08-03,
 * instruksi eksplisit user) -- router ini dipakai BERSAMA utk 2 menu
 * berbeda, jadi key-nya tergantung `section` di body/query, bukan statis spt
 * modul lain (tidak bisa pakai requireMenuView/requireMenuInput sbg
 * middleware biasa KECUALI di route yg section-nya sudah pasti dari path,
 * lihat /premix-pwo-queue & /aftermix-pwo-queue di atas). */
function sectionMenuKey(section: "PREMIX" | "AFTERMIX") {
  return section === "PREMIX" ? ("premix" as const) : ("aftermix" as const);
}

/** Gerbang GET (History/latest-by-order) -- blokir HANYA kalau level-nya "HIDE". */
function checkSectionMenuView(req: AuthedRequest, res: Response, section: "PREMIX" | "AFTERMIX"): boolean {
  const menuKey = sectionMenuKey(section);
  if (getMenuLevel(req.auth!, menuKey) === "HIDE") {
    res.status(403).json({ success: false, message: `Akses ditolak. Akun Anda tidak memiliki akses ke menu ${MENU_LABELS[menuKey]}.` });
    return false;
  }
  return true;
}

/** Gerbang POST/PUT/attachments -- blokir kalau level-nya "VIEW" ATAU "HIDE". */
function checkSectionMenuInput(req: AuthedRequest, res: Response, section: "PREMIX" | "AFTERMIX"): boolean {
  const menuKey = sectionMenuKey(section);
  if (getMenuLevel(req.auth!, menuKey) !== "INPUT") {
    res.status(403).json({
      success: false,
      message: `Akses ditolak. Akun Anda dibatasi utk menu ${MENU_LABELS[menuKey]} (cuma bisa lihat, tidak bisa input).`,
    });
    return false;
  }
  return true;
}

premixAftermixRouter.post(
  "/",
  requireWrite,
  asyncRoute(async (req: AuthedRequest, res) => {
    const parsed = saveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.errors[0]?.message ?? "Data tidak valid." });
      return;
    }
    if (!checkSectionMenuInput(req, res, parsed.data.section)) return;
    if (parsed.data.codeTanki && !(await isValidTankCode(parsed.data.codeTanki))) {
      res.status(400).json({ success: false, message: "Code Tanki tidak ditemukan di Master Data Tanki. Pilih dari daftar." });
      return;
    }
    // Material ini benar2 memakai tahap ini? (2026-08-06, instruksi eksplisit
    // user -- gerbang BARU, terpisah dari gerbang prasyarat di bawah. Lihat
    // komentar checkStageApplicableGate di lib/stageGate.ts.) Baris BARU saja
    // (PUT/Edit tetap bebas).
    const stageKey = parsed.data.section === "PREMIX" ? "premix" : "aftermix";
    const applicable = await stageGate.checkStageApplicableGate(stageKey, parsed.data.materialNumber, parsed.data.order);
    if (!applicable.ok) {
      res.status(400).json({ success: false, message: `Material ini tidak memakai proses ${applicable.stageLabel}.` });
      return;
    }
    // Urutan tahap baku (2026-07-31, instruksi eksplisit bos user): Aftermix
    // baru boleh diinput kalau prasyaratnya (Milling, atau Premix kalau
    // Milling di-skip utk Material ini menurut MaterialFlow) sudah "-DN".
    // Premix (tahap pertama, section berbeda) TIDAK dicek apa-apa. Baris
    // BARU saja (PUT/Edit tetap bebas).
    if (parsed.data.section === "AFTERMIX") {
      const gate = await stageGate.checkAftermixGate(parsed.data.order, parsed.data.materialNumber);
      if (!gate.ok) {
        res.status(400).json({
          success: false,
          message: `Order ${parsed.data.order} belum menyelesaikan ${gate.missingStage} (${gate.missingStage} - DN) -- tidak bisa diinput ke Aftermix dulu.`,
        });
        return;
      }
    }
    const [spvProduksiNik, leaderNik, members] = await Promise.all([
      sanitizeNik(parsed.data.spvProduksiNik),
      sanitizeNik(parsed.data.leaderNik),
      sanitizeMembers(parsed.data.members),
    ]);
    const created = await prisma.premixAftermixLog.create({
      data: {
        ...parsed.data,
        spvProduksiNik,
        leaderNik,
        members: members as unknown as Prisma.InputJsonValue,
        inputBy: req.auth!.nik,
      },
    });
    res.status(201).json({ success: true, message: "Data berhasil disimpan.", data: created });
  })
);

// Sengaja requireWrite (bukan requireFullAccess) -- Input Premix/Aftermix
// otomatis masuk mode Edit (replace) begitu Order yang sama diketik ulang,
// jadi user ber-akses INPUT (bukan cuma Full Access) tetap harus bisa Save.
// Full Access tetap satu-satunya yg boleh Hapus (lihat route DELETE di bawah).
premixAftermixRouter.put(
  "/:id",
  requireWrite,
  asyncRoute(async (req: AuthedRequest, res) => {
    const parsed = saveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.errors[0]?.message ?? "Data tidak valid." });
      return;
    }
    if (!checkSectionMenuInput(req, res, parsed.data.section)) return;
    if (parsed.data.codeTanki && !(await isValidTankCode(parsed.data.codeTanki))) {
      res.status(400).json({ success: false, message: "Code Tanki tidak ditemukan di Master Data Tanki. Pilih dari daftar." });
      return;
    }
    const id = Number(req.params.id);
    const existing = await prisma.premixAftermixLog.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "Data tidak ditemukan.");

    const [spvProduksiNik, leaderNik, members] = await Promise.all([
      sanitizeNik(parsed.data.spvProduksiNik),
      sanitizeNik(parsed.data.leaderNik),
      sanitizeMembers(parsed.data.members),
    ]);
    const updated = await prisma.premixAftermixLog.update({
      where: { id },
      data: { ...parsed.data, spvProduksiNik, leaderNik, members: members as unknown as Prisma.InputJsonValue },
    });
    res.json({ success: true, message: "Data berhasil diperbarui.", data: updated });
  })
);

premixAftermixRouter.delete(
  "/:id",
  asyncRoute(async (req: AuthedRequest, res) => {
    const id = Number(req.params.id);
    const existing = await prisma.premixAftermixLog.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "Data tidak ditemukan.");
    if (!checkSectionMenuInput(req, res, existing.section)) return;
    await prisma.premixAftermixLog.delete({ where: { id } });
    res.json({ success: true, message: "Data berhasil dihapus." });
  })
);

const upload = createUploader();

premixAftermixRouter.post(
  "/:id/attachments",
  requireWrite,
  upload.single("file"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const logId = Number(req.params.id);
    const log = await prisma.premixAftermixLog.findUnique({ where: { id: logId } });
    if (!log) throw new HttpError(404, "Data Premix/Aftermix tidak ditemukan.");
    if (!checkSectionMenuInput(req, res, log.section)) return;
    if (!req.file) throw new HttpError(400, "File wajib diunggah.");

    const attachment = await prisma.premixAftermixAttachment.create({
      data: {
        logId: log.id,
        section: log.section,
        order: log.order,
        fileName: req.file.originalname,
        filePath: await uploadToBlob("premix-aftermix", req.file),
        fileType: req.file.mimetype,
        uploadedBy: req.auth!.nik,
      },
    });
    res.status(201).json({ success: true, message: "File berhasil diunggah.", data: attachment });
  })
);

// ===================== PWO Schedule (kalender mingguan) =====================
// 2026-08-04, instruksi eksplisit user: tab "PWO Schedule & Queue" bisa
// menjadwalkan Order antrian ke kalender mingguan. VERSI AWAL klik -> pilih
// tanggal/jam; 2026-08-05 DISEDERHANAKAN (instruksi eksplisit user: "menu jam
// tidak perlu, cukup list & nomor urutan") jadi drag-drop Queue -> hari
// (scheduledDate, tanpa jam) + urutan prioritas dalam hari itu (sequence).
// Murni metadata jadwal (model PwoSchedule), terpisah dari
// PremixAftermixLog -- lihat komentar di schema.prisma.

const scheduleSchema = z.object({
  order: z.string().trim().min(1, "Order wajib diisi."),
  section: sectionEnum,
  materialNumber: z.string().optional(),
  materialDescription: z.string().optional(),
  batch: z.string().optional(),
  scheduledDate: z.coerce.date(),
});

/** Order yg SUDAH dianggap "selesai" di `section` ybs, lewat salah satu dari
 * 2 syarat independen -- dicek TANPA peduli Code Tanki-nya sama atau beda dgn
 * yg direncanakan di Booking (2026-11-10, instruksi eksplisit user -- laporan
 * nyata: Order direncanakan di Tanki 01, ternyata running di Tanki 02, kartu
 * Kalender-nya tetap "nyangkut" selamanya krn sebelumnya tidak ada yg
 * mengecek status proses asli Order-nya sama sekali, cuma soal sudah
 * dibooking/dijadwalkan atau belum):
 * 1) Input proses ASLI (bukan cuma Booking/jadwal) -- dedupe ke baris PALING
 *    BARU per Order lalu cek Start-nya (SAMA PERSIS definisi
 *    `startedAftermixOrderSet` di /aftermix-pwo-queue & syarat #3
 *    /premix-pwo-queue di atas, JANGAN diubah salah satu tanpa yg lain).
 * 2) %GR Order ini (Master Data Referensi Order/PO, upload Cooispi) SUDAH
 *    >95% -- SAP sudah anggap Order ini nyaris tuntas (SAMA ambang "Done" yg
 *    dipakai dashboard.routes.ts), WALAU tidak pernah ada input MES sama
 *    sekali utk Order ini (2026-12-03, instruksi eksplisit user -- laporan
 *    nyata Order 1020054281: tidak py input MES sama sekali, booking tanki-
 *    nya nyangkut selamanya walau Cooispi diupload ulang & GR-nya sudah
 *    tuntas di SAP, krn syarat #1 di atas saja tidak pernah terpenuhi).
 * Dipakai `GET /pwo-schedule` (sembunyikan kartu yg Order-nya sudah selesai)
 * & `cleanupCompletedSchedules` (hapus permanen baris PwoSchedule + booking
 * tanki terkait yg sudah tidak relevan lagi). */
async function getOrdersWithRealInput(section: "PREMIX" | "AFTERMIX", orders: string[]): Promise<Set<string>> {
  if (orders.length === 0) return new Set();
  const [logs, masterOrders] = await Promise.all([
    prisma.premixAftermixLog.findMany({
      where: { section, order: { in: orders } },
      orderBy: { timestamp: "desc" },
      select: { order: true, start: true },
    }),
    prisma.masterOrder.findMany({ where: { order: { in: orders } }, select: { order: true, pctGR: true } }),
  ]);
  const latestStartedByOrder = new Map<string, boolean>();
  for (const r of logs) {
    if (!latestStartedByOrder.has(r.order)) latestStartedByOrder.set(r.order, r.start != null);
  }
  const done = new Set(Array.from(latestStartedByOrder.entries()).filter(([, started]) => started).map(([order]) => order));
  for (const m of masterOrders) {
    const pctGRValue = parsePctGR(m.pctGR);
    if (pctGRValue !== null && pctGRValue > DONE_PCT_GR_THRESHOLD) done.add(m.order);
  }
  return done;
}

premixAftermixRouter.get(
  "/pwo-schedule",
  asyncRoute(async (req: AuthedRequest, res) => {
    const section = req.query.section === "AFTERMIX" ? "AFTERMIX" : "PREMIX";
    if (!checkSectionMenuView(req, res, section)) return;
    const allRows = await prisma.pwoSchedule.findMany({
      where: { section },
      orderBy: [{ scheduledDate: "asc" }, { sequence: "asc" }],
    });

    // Sembunyikan kartu Order yg SUDAH diproses beneran (real input, Code
    // Tanki apapun) -- lihat komentar `getOrdersWithRealInput` di atas.
    // Live/langsung (dihitung tiap request, BUKAN nunggu job berkala) --
    // begitu Start tersimpan, kartu langsung hilang dari Kalender saat itu
    // juga, tidak perlu refresh berkali-kali atau nunggu beberapa menit.
    const startedOrders = await getOrdersWithRealInput(section, Array.from(new Set(allRows.map((r) => r.order))));
    const rows = allRows.filter((r) => !startedOrders.has(r.order));

    // "Today-ATP" (2026-08-05, instruksi eksplisit user) -- live lookup ke
    // Master Data Referensi Order/PO (SAP-COOISPI), BUKAN disimpan di
    // PwoSchedule sendiri, supaya re-upload Master Data otomatis update
    // nilainya di sini juga tanpa langkah tambahan (pola yg sama spt %GR
    // dkk di dashboard.routes.ts -- lihat komentar UPDATE 2026-08-01 di
    // project_cooispi_master_data_workflow).
    const orders = Array.from(new Set(rows.map((r) => r.order)));
    const masterOrders = await prisma.masterOrder.findMany({
      where: { order: { in: orders } },
      select: { order: true, todayAtp: true },
    });
    const todayAtpByOrder = new Map(masterOrders.map((m) => [m.order, m.todayAtp]));

    // Code Tanki booking -- SAMA PERSIS pola "live join" todayAtp di atas,
    // bukan disimpan di PwoSchedule sendiri (2026-10-20, instruksi eksplisit
    // user: tampilkan tanki yg dibooking di kartu Kalender).
    const bookings = await fetchSectionBookings(section);

    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        todayAtp: todayAtpByOrder.get(r.order) ?? null,
        codeTanki: bookings.get(r.order)?.codeTanki ?? null,
        // Badge "Cooispi ✅/⚠" di kartu (2026-11-03, instruksi eksplisit user:
        // deteksi dini Order yg diketik manual tapi typo/belum kedapatan di
        // Master Data COOISPI, lihat "+Input Manual Schedule") -- `.has()`
        // (BUKAN cek todayAtp !== null) supaya tetap true walau kolom
        // Today-ATP Order itu sendiri kebetulan kosong di Master Data.
        foundInCooispi: todayAtpByOrder.has(r.order),
      })),
    });
  })
);

/** Hapus permanen baris PwoSchedule yg Order-nya SUDAH diproses/selesai
 * beneran (2026-11-10, instruksi eksplisit user) -- housekeeping, SAMA pola
 * dgn `cleanupReleasedBookings` di lib/tankBooking.ts: `GET /pwo-schedule` di
 * atas SUDAH menyembunyikannya scr live/langsung (tidak perlu nunggu ini),
 * fungsi INI cuma membersihkan baris fisiknya dari database supaya tidak
 * numpuk selamanya. Dipanggil berkala oleh bookingCleanupScheduler.ts.
 *
 * Ikut hapus booking tanki aktif Order-order ini juga di section yg sama
 * (2026-12-03, instruksi eksplisit user -- laporan nyata Order 1020054281:
 * SEBELUMNYA fungsi ini cuma menghapus kartu PwoSchedule, booking tanki
 * aslinya (TankManualInput) dibiarkan nyangkut selamanya -- BEDA dgn tombol
 * ✕ manual di Kalender yg SUDAH diperbaiki (2026-11-24) utk menghapus
 * keduanya sekaligus. Sekarang housekeeping berkala ini disamakan: begitu
 * Order terdeteksi "selesai" (lihat `getOrdersWithRealInput`), KEDUA baris
 * (jadwal + booking) langsung dibersihkan bareng, bukan cuma salah satu). */
export async function cleanupCompletedSchedules(): Promise<number> {
  const allRows = await prisma.pwoSchedule.findMany({ select: { id: true, order: true, section: true } });
  if (allRows.length === 0) return 0;
  const bySection = new Map<"PREMIX" | "AFTERMIX", typeof allRows>();
  for (const r of allRows) {
    const list = bySection.get(r.section);
    if (list) list.push(r);
    else bySection.set(r.section, [r]);
  }
  const toDelete: string[] = [];
  const doneOrdersBySection = new Map<"PREMIX" | "AFTERMIX", Set<string>>();
  for (const [section, rows] of bySection) {
    const done = await getOrdersWithRealInput(section, Array.from(new Set(rows.map((r) => r.order))));
    doneOrdersBySection.set(section, done);
    for (const r of rows) if (done.has(r.order)) toDelete.push(r.id);
  }
  if (toDelete.length > 0) {
    await prisma.pwoSchedule.deleteMany({ where: { id: { in: toDelete } } });
  }
  for (const [section, orders] of doneOrdersBySection) {
    if (orders.size === 0) continue;
    const prefix = section === "PREMIX" ? "Booking Premix" : "Booking Aftermix";
    await prisma.tankManualInput.deleteMany({
      where: { order: { in: Array.from(orders) }, remark: { startsWith: prefix } },
    });
  }
  return toDelete.length;
}

/// Drag Order dari strip Queue -> hari di Kalender (baru ATAU pindah hari,
/// 2026-08-05) -- upsert by order+section (jadwal ulang Order yg sama
/// menimpa jadwal lamanya, bukan bikin duplikat). `sequence` SELALU
/// di-append otomatis ke urutan PALING BAWAH hari target (max sequence hari
/// itu + 1) -- klien tidak pernah kirim sequence eksplisit di sini, itu cuma
/// utk reorder DALAM 1 hari yg sama (lihat PUT /pwo-schedule/reorder di bawah).
premixAftermixRouter.post(
  "/pwo-schedule",
  requireWrite,
  asyncRoute(async (req: AuthedRequest, res) => {
    const parsed = scheduleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.errors[0]?.message ?? "Data tidak valid." });
      return;
    }
    if (!checkSectionMenuInput(req, res, parsed.data.section)) return;
    const { order, section, scheduledDate, ...rest } = parsed.data;
    const maxSeq = await prisma.pwoSchedule.aggregate({
      where: { section, scheduledDate },
      _max: { sequence: true },
    });
    const sequence = (maxSeq._max.sequence ?? -1) + 1;
    const saved = await prisma.pwoSchedule.upsert({
      where: { order_section: { order, section } },
      create: { order, section, scheduledDate, sequence, ...rest, createdBy: req.auth!.nik },
      update: { scheduledDate, sequence, ...rest },
    });

    // Kartu yg Order-nya py booking aktif -- ikut sinkronkan "Rencana Mulai"
    // booking ke hari baru ini (2026-10-20, bugfix instruksi eksplisit user:
    // drag-drop pindah hari TIDAK ikut update plannedStart booking, jadi
    // popup edit booking tetap nampilin tanggal LAMA walau kartu Kalender-nya
    // sudah pindah hari lewat drag). Arah sebaliknya dari
    // `syncPwoScheduleFromPlannedStart` di tankManualInput.routes.ts (field
    // Rencana Mulai mengubah PwoSchedule) -- kedua arah harus konsisten,
    // supaya drag-drop kartu ATAU edit Rencana Mulai sama-sama jadi satu
    // sumber kebenaran, bukan dua yg bisa saling menyimpang.
    const bookings = await fetchSectionBookings(section);
    const booking = bookings.get(order);
    if (booking) {
      await prisma.tankManualInput.update({ where: { id: booking.id }, data: { plannedStart: scheduledDate } });
    }

    res.json({ success: true, message: "Jadwal berhasil disimpan.", data: saved });
  })
);

const reorderSchema = z.object({
  section: sectionEnum,
  scheduledDate: z.coerce.date(),
  orderedIds: z.array(z.string()).min(1),
});

/// Reorder drag-drop DALAM 1 hari yg sama (2026-08-05, instruksi eksplisit
/// user: nomor urutan bisa diatur bebas) -- klien kirim urutan ID final utk
/// 1 hari sekaligus (hasil drag-reorder di layar), server set
/// sequence=index utk tiap ID via transaksi (bukan API sempit per-item,
/// supaya semua nomor urutan hari itu selalu konsisten 0..n-1 tanpa celah).
premixAftermixRouter.put(
  "/pwo-schedule/reorder",
  requireWrite,
  asyncRoute(async (req: AuthedRequest, res) => {
    const parsed = reorderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: parsed.error.errors[0]?.message ?? "Data tidak valid." });
      return;
    }
    if (!checkSectionMenuInput(req, res, parsed.data.section)) return;
    const { section, scheduledDate, orderedIds } = parsed.data;
    await prisma.$transaction(
      orderedIds.map((id, index) =>
        prisma.pwoSchedule.updateMany({ where: { id, section, scheduledDate }, data: { sequence: index } })
      )
    );
    res.json({ success: true, message: "Urutan berhasil disimpan." });
  })
);

premixAftermixRouter.delete(
  "/pwo-schedule/:id",
  requireWrite,
  asyncRoute(async (req: AuthedRequest, res) => {
    const existing = await prisma.pwoSchedule.findUnique({ where: { id: req.params.id } });
    if (!existing) throw new HttpError(404, "Jadwal tidak ditemukan.");
    if (!checkSectionMenuInput(req, res, existing.section)) return;
    await prisma.pwoSchedule.delete({ where: { id: req.params.id } });
    // Ikut hapus booking tanki aktif Order ini di section yg sama (2026-11-24,
    // instruksi eksplisit user -- laporan nyata Order 1030063234: tombol ✕
    // SEBELUMNYA cuma menghapus jadwal Kalender, booking tanki aslinya
    // (TankManualInput) tetap nyangkut -- Tank Monitoring tetap tampil
    // "Terisi"/"Booking" & Tim MRP jadi tidak bisa booking ulang tanki itu
    // utk Order lain. Sekarang tombol ✕ = batalkan total (jadwal + booking
    // sekaligus), sama efeknya dgn tombol "Batalkan" di Material Flow Panel.
    const prefix = existing.section === "PREMIX" ? "Booking Premix" : "Booking Aftermix";
    await prisma.tankManualInput.deleteMany({
      where: { order: existing.order, remark: { startsWith: prefix } },
    });
    res.json({ success: true, message: "Jadwal & booking tanki berhasil dihapus." });
  })
);
