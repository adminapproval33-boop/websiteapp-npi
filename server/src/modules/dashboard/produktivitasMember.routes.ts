import { Router } from "express";
import { prisma } from "../../lib/prisma";
import { asyncRoute, HttpError } from "../../middleware/errorHandler";
import { requireAuth, requireMenuView, AuthedRequest } from "../../middleware/auth";
import { parseQtyNumber } from "../../lib/qty";
import { parseSapDate } from "./dashboard.routes";

/**
 * Dashboard Produktivitas Member (2026-12-01, instruksi eksplisit user) --
 * KPI per member/operator, TERPISAH dari Dashboard Produktivitas yg sudah ada
 * (itu agregat per IU Plant, bukan per orang). Router baru sendiri (bukan
 * ditambah ke dashboard.routes.ts yg sudah >3500 baris) supaya mudah dirawat
 * terpisah, tapi tetap di-mount di prefix /api/dashboard yg sama.
 *
 * KEPUTUSAN SCOPE (dikonfirmasi eksplisit oleh user sebelum kode ini ditulis):
 * 1. 3 KPI yg SAMA SEKALI tidak ada datanya di sistem (Reject/Rework rate,
 *    Utilisasi jam kerja, Downtime per-member+penyebab) SENGAJA TIDAK
 *    dihitung di v1 ini -- field terkait selalu null/0 + flag
 *    `dataNotAvailable` di response, BUKAN angka karangan. Begitu juga
 *    filter Shift (tidak ada field shift di DB sama sekali) & "Line Produksi"
 *    sbg entitas resmi (dipakai `codeTanki`/`codeMesin`/`plant` sbg proxy).
 * 2. Field `members` (Json bebas di semua tabel log produksi) dipakai APA
 *    ADANYA -- baris lama yg isinya cuma nama string TANPA nik (lihat
 *    `parseMembers` di bawah) otomatis dikeluarkan dari agregasi per-member
 *    (dihitung terpisah sbg `unidentifiedTouches` per tahap), supaya tidak
 *    salah atribusi ke orang yg salah.
 */
export const produktivitasMemberRouter = Router();
produktivitasMemberRouter.use(requireAuth);

// ===================== Helper: rentang tanggal (WIB) =====================
// Duplikat sengaja dari wibDayStartInstant/wibDayEndInstant di
// dashboard.routes.ts (tidak di-export dari sana) -- modul ini butuh resolusi
// tanggal yg SAMA persis (WIB, inklusif akhir hari) spy "Output Hari Ini"
// konsisten dgn Dashboard Produktivitas yg sudah ada, tapi sengaja tidak
// mengubah file besar itu cuma utk export 1 fungsi kecil ini.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function wibDayStartInstant(dateStr: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - WIB_OFFSET_MS);
}

function wibDayEndInstant(dateStr: string): Date | null {
  const start = wibDayStartInstant(dateStr);
  if (!start) return null;
  return new Date(start.getTime() + 24 * 60 * 60 * 1000 - 1);
}

/** Default rentang tanggal kalau `from`/`to` tidak dikirim -- bulan berjalan
 * (WIB), SAMA konvensi dgn default "month" di Dashboard Produktivitas yg
 * sudah ada, supaya user yg terbiasa dgn dashboard itu tidak kaget beda
 * default. */
function defaultMonthRange(now: Date): { from: Date; to: Date } {
  const wib = new Date(now.getTime() + WIB_OFFSET_MS);
  const from = new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), 1) - WIB_OFFSET_MS);
  return { from, to: now };
}

function resolveRange(req: AuthedRequest): { from: Date; to: Date; fromStr: string | null; toStr: string | null } {
  const fromStr = req.query.from ? String(req.query.from) : "";
  const toStr = req.query.to ? String(req.query.to) : "";
  if (!fromStr && !toStr) {
    const { from, to } = defaultMonthRange(new Date());
    return { from, to, fromStr: null, toStr: null };
  }
  const from = fromStr ? wibDayStartInstant(fromStr) : null;
  const to = toStr ? wibDayEndInstant(toStr) : new Date();
  if (!from && !to) throw new HttpError(400, "Format tanggal tidak valid (harus YYYY-MM-DD).");
  return { from: from ?? new Date(0), to: to ?? new Date(), fromStr: fromStr || null, toStr: toStr || null };
}

// ===================== Helper: parse `members` (Json bebas) =====================

interface ParsedMember {
  name: string;
  nik: string | null;
  /** Qty/Pcs individual -- HANYA pernah diisi di PackingLog.members (lihat
   * MemberInput.qtyPcs di lib/employeeNik.ts). Tahap lain selalu undefined. */
  qtyPcs: number | null;
}

/** Baca `members` Json apa adanya -- menerima 2 bentuk yg SAMA-SAMA pernah
 * dipakai sepanjang histori sistem ini (lihat komentar model di
 * schema.prisma): array string polos `["Budi","Sari"]` (TANPA nik, data
 * lama) ATAU array object `{"name":"Budi","nik":"001","qtyPcs":"120"}`
 * (format sekarang, lewat sanitizeMembers -- nik di sini SUDAH divalidasi ada
 * di Master Employee saat disimpan, jadi aman di-join langsung di sini TANPA
 * query ulang ke Master Employee utk validasi). Baris tanpa nik (baik krn
 * bentuk lama, maupun object yg nik-nya memang kosong) dikembalikan dgn
 * `nik: null` -- PEMANGGIL yg bertanggung jawab mengeluarkannya dari
 * agregasi per-member (lihat komentar scope di atas file ini).
 */
function parseMembers(raw: unknown): ParsedMember[] {
  if (!Array.isArray(raw)) return [];
  const out: ParsedMember[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const name = item.trim();
      if (name) out.push({ name, nik: null, qtyPcs: null });
      continue;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name) continue;
      const nikRaw = typeof obj.nik === "string" ? obj.nik.trim() : "";
      const qtyPcsRaw = typeof obj.qtyPcs === "string" ? obj.qtyPcs.trim() : "";
      out.push({
        name,
        nik: nikRaw || null,
        qtyPcs: qtyPcsRaw ? parseQtyNumber(qtyPcsRaw) : null,
      });
    }
  }
  return out;
}

// ===================== Agregasi utama =====================

type StageKey = "PREMIX" | "MILLING" | "AFTERMIX" | "COLOUR_MATCHING" | "BONGKARAN" | "PACKING";
const ALL_STAGES: StageKey[] = ["PREMIX", "MILLING", "AFTERMIX", "COLOUR_MATCHING", "BONGKARAN", "PACKING"];
const STAGE_LABELS: Record<StageKey, string> = {
  PREMIX: "Premix",
  MILLING: "Milling",
  AFTERMIX: "Aftermix",
  COLOUR_MATCHING: "Colour Matching",
  BONGKARAN: "Bongkaran",
  PACKING: "Packing",
};

/** Tahap yg diikutkan ke KPI "Output Aktual vs Target" -- Milling (qtyAct)
 * & Packing (qtyPcs per member, dibanding MasterOrder.orderQtyPcs) PUNYA
 * angka qty aktual yg BENAR-BENAR terpisah dari qty rencana. Colour Matching,
 * Aftermix, & Premix TIDAK (cuma py `orderQty`/`qtyPerMan`, keduanya angka
 * RENCANA, tidak py qty aktual sendiri) -- TAPI diikutkan di sini juga atas
 * INSTRUKSI EKSPLISIT user (2026-12-02): "khusus proses Colour Matching,
 * Output Actual ambil dari kolom Order Qty saja", "untuk Aftermix pakai
 * kolom Qty/Man (Liter) saja" (contoh nyata: Order 1010163156, 3 orang,
 * masing2 66,67 kg), & "untuk Premix samakan saja dengan Aftermix, dari
 * kolom Qty/Man (Liter)". Konsekuensi yg sudah disampaikan & disetujui
 * user: krn Target & Aktual-nya sama2 dari angka rencana yg sama, %
 * Pencapaian Colour Matching/Aftermix/Premix akan SELALU 100% begitu
 * Finish terisi (tidak pernah mendeteksi kekurangan qty) -- beda sifatnya
 * dari Milling/Packing yg aktualnya independen dari rencana. Bongkaran
 * TETAP TIDAK diikutkan (user tidak minta; "selesai" di situ cuma berarti
 * Finish terisi). Tahap yg tidak di sini TETAP diikutkan ke KPI "Jumlah WO
 * Selesai", "Cycle Time", & "On-Time", krn start/finish-nya memang nyata
 * ada datanya. */
const STAGES_WITH_OUTPUT_QTY: ReadonlySet<StageKey> = new Set(["PREMIX", "MILLING", "AFTERMIX", "COLOUR_MATCHING", "PACKING"]);

/** Tahap yg `actualQtyTotal`/`targetQty`-nya SUDAH angka per-orang (bukan 1
 * baris utuh yg masih perlu dibagi headcount) -- Premix & Aftermix pakai
 * `qtyPerMan` (1 tabel yg sama, PremixAftermixLog), lihat touch builder
 * masing2 di atas. */
const STAGES_WITH_PER_PERSON_QTY: ReadonlySet<StageKey> = new Set(["PREMIX", "AFTERMIX"]);

/** Qty aktual atribusi ke 1 member (sebelum dijumlah ke akumulator) --
 * Packing (qtyPcs individual) & Premix/Aftermix (`qtyPerMan`) nyimpen angka
 * yg SUDAH per-orang, jadi TIDAK dibagi headcount lagi disini (beda dari
 * Milling/Colour Matching yg actualQtyTotal MASIH angka 1 baris utuh, baru
 * dibagi rata di sini). */
function memberOutputQty(t: StageTouch, m: ParsedMember, headcount: number): number {
  if (t.actualQtyTotal === null) return 0;
  if (t.stage === "PACKING" && m.qtyPcs !== null) return m.qtyPcs;
  if (STAGES_WITH_PER_PERSON_QTY.has(t.stage)) return t.actualQtyTotal;
  return t.actualQtyTotal / headcount;
}

/** Target per member -- SAMA aturannya dgn memberOutputQty. */
function memberTargetQty(t: StageTouch, headcount: number): number {
  if (t.targetQty === null) return 0;
  if (STAGES_WITH_PER_PERSON_QTY.has(t.stage)) return t.targetQty;
  return t.targetQty / headcount;
}

interface StageTouch {
  stage: StageKey;
  order: string;
  batch: string | null;
  plant: string | null;
  start: Date | null;
  finish: Date | null;
  /** Target rencana (qty), null kalau tahap ini tdk py konsep target terpisah dari aktual. */
  targetQty: number | null;
  /** Qty aktual TOTAL baris ini (belum dibagi per member), null kalau tahap ini tdk py qty aktual. */
  actualQtyTotal: number | null;
  members: ParsedMember[];
  /** Jadwal resmi (PwoSchedule, cuma ada utk Premix/Aftermix) utk cek on-time. */
  scheduledDate: Date | null;
  /** Fallback "rencana selesai" dari Master Order (SAP) -- dipakai tahap yg
   * tidak punya PwoSchedule. Approksimasi di level Order, BUKAN per-tahap. */
  masterBasicFinish: Date | null;
}

interface Filters {
  from: Date;
  to: Date;
  departemen: string | null;
  plant: string | null;
  section: StageKey | null;
  nik: string | null;
}

async function fetchStageTouches(f: Filters): Promise<StageTouch[]> {
  const finishWhere = { finish: { not: null as Date | null, gte: f.from, lte: f.to } };
  const plantFilter = f.plant ? { OR: [{ plant: f.plant }, { iuPlant: f.plant }] } : {};
  const wantStage = (s: StageKey) => !f.section || f.section === s;

  const [premixRows, aftermixRows, millingRows, colourRows, bongkaranRows, packingRows] = await Promise.all([
    wantStage("PREMIX")
      ? prisma.premixAftermixLog.findMany({
          where: { section: "PREMIX", ...finishWhere, ...plantFilter },
          select: { order: true, batch: true, plant: true, iuPlant: true, start: true, finish: true, orderQty: true, qtyPerMan: true, members: true },
        })
      : Promise.resolve([]),
    wantStage("AFTERMIX")
      ? prisma.premixAftermixLog.findMany({
          where: { section: "AFTERMIX", ...finishWhere, ...plantFilter },
          select: { order: true, batch: true, plant: true, iuPlant: true, start: true, finish: true, orderQty: true, qtyPerMan: true, members: true },
        })
      : Promise.resolve([]),
    wantStage("MILLING")
      ? prisma.millingLog.findMany({
          where: { ...finishWhere, ...plantFilter },
          select: { order: true, batch: true, plant: true, iuPlant: true, start: true, finish: true, orderQty: true, qtyAct: true, members: true },
        })
      : Promise.resolve([]),
    wantStage("COLOUR_MATCHING")
      ? prisma.colourMatchingLog.findMany({
          where: { ...finishWhere, ...plantFilter },
          select: { order: true, batch: true, plant: true, iuPlant: true, start: true, finish: true, orderQty: true, members: true },
        })
      : Promise.resolve([]),
    wantStage("BONGKARAN")
      ? prisma.bongkaranLog.findMany({
          // BongkaranLog TIDAK py kolom `finish` (lihat komentar model di
          // schema.prisma) -- "Finish"-nya tahap ini adalah `sendToPqe`
          // (milestone SATU-SATUNYA, sama definisi dgn bongkaranProcessLabel
          // di dashboard.routes.ts), jadi filter rentang tanggal HARUS pakai
          // field itu, bukan `finishWhere` generik yg dipakai tahap lain.
          where: { sendToPqe: { not: null, gte: f.from, lte: f.to }, plant: f.plant ?? undefined },
          select: { order: true, batch: true, plant: true, sendToPqe: true, formReceived: true, orderQty: true, members: true },
        })
      : Promise.resolve([]),
    wantStage("PACKING")
      ? prisma.packingLog.findMany({
          where: { ...finishWhere, ...plantFilter },
          select: { order: true, batch: true, plant: true, iuPlant: true, start: true, finish: true, orderQty: true, qtyPcs: true, members: true },
        })
      : Promise.resolve([]),
  ]);

  const orders = Array.from(
    new Set(
      [...premixRows, ...aftermixRows, ...millingRows, ...colourRows, ...bongkaranRows, ...packingRows].map((r) => r.order)
    )
  );

  const [masterRows, pwoRows] = await Promise.all([
    orders.length
      ? prisma.masterOrder.findMany({ where: { order: { in: orders } }, select: { order: true, basicFinishDate: true, orderQtyPcs: true } })
      : Promise.resolve([]),
    orders.length
      ? prisma.pwoSchedule.findMany({ where: { order: { in: orders }, section: { in: ["PREMIX", "AFTERMIX"] } }, select: { order: true, section: true, scheduledDate: true } })
      : Promise.resolve([]),
  ]);
  const masterByOrder = new Map(masterRows.map((m) => [m.order, m]));
  const pwoByOrderSection = new Map(pwoRows.map((p) => [`${p.order}|${p.section}`, p.scheduledDate]));

  const touches: StageTouch[] = [];
  for (const r of premixRows) {
    touches.push({
      stage: "PREMIX",
      order: r.order,
      batch: r.batch,
      plant: r.iuPlant ?? r.plant,
      start: r.start,
      finish: r.finish,
      // Instruksi eksplisit user (2026-12-02): "untuk Premix samakan saja
      // dengan Aftermix, dari kolom Qty/Man (Liter)" -- field & semantiknya
      // SAMA PERSIS dgn Aftermix (1 tabel yg sama, cuma beda `section`),
      // lihat komentar lengkap di STAGES_WITH_OUTPUT_QTY/memberOutputQty.
      targetQty: parseQtyNumber(r.qtyPerMan),
      actualQtyTotal: parseQtyNumber(r.qtyPerMan),
      members: parseMembers(r.members),
      scheduledDate: pwoByOrderSection.get(`${r.order}|PREMIX`) ?? null,
      masterBasicFinish: parseSapDate(masterByOrder.get(r.order)?.basicFinishDate),
    });
  }
  for (const r of aftermixRows) {
    touches.push({
      stage: "AFTERMIX",
      order: r.order,
      batch: r.batch,
      plant: r.iuPlant ?? r.plant,
      start: r.start,
      finish: r.finish,
      // Instruksi eksplisit user (2026-12-02, contoh nyata Order 1010163156
      // -- dikerjakan 3 orang, masing2 66,67 kg): "Aftermix pakai kolom
      // Qty/Man (Liter) saja". `qtyPerMan` di PremixAftermixLog SUDAH
      // berarti qty PER ORANG (bukan total baris) -- beda dari tahap lain
      // yg targetQty/actualQtyTotal-nya masih perlu dibagi headcount lagi,
      // lihat cabang `stage === "AFTERMIX"` di memberOutputQty/memberTargetQty
      // di bawah yg SENGAJA tidak membagi ulang.
      targetQty: parseQtyNumber(r.qtyPerMan),
      actualQtyTotal: parseQtyNumber(r.qtyPerMan),
      members: parseMembers(r.members),
      scheduledDate: pwoByOrderSection.get(`${r.order}|AFTERMIX`) ?? null,
      masterBasicFinish: parseSapDate(masterByOrder.get(r.order)?.basicFinishDate),
    });
  }
  for (const r of millingRows) {
    touches.push({
      stage: "MILLING",
      order: r.order,
      batch: r.batch,
      plant: r.iuPlant ?? r.plant,
      start: r.start,
      finish: r.finish,
      targetQty: parseQtyNumber(r.orderQty),
      actualQtyTotal: parseQtyNumber(r.qtyAct),
      members: parseMembers(r.members),
      scheduledDate: null,
      masterBasicFinish: parseSapDate(masterByOrder.get(r.order)?.basicFinishDate),
    });
  }
  for (const r of colourRows) {
    touches.push({
      stage: "COLOUR_MATCHING",
      order: r.order,
      batch: r.batch,
      plant: r.iuPlant ?? r.plant,
      start: r.start,
      finish: r.finish,
      // Instruksi eksplisit user (2026-12-02): "khusus proses Colour
      // Matching, Output Actual ambil dari kolom Order Qty saja" -- target
      // DAN aktual sama2 dari `orderQty` krn tidak ada field qty aktual
      // terpisah di tahap ini (lihat komentar STAGES_WITH_OUTPUT_QTY).
      targetQty: parseQtyNumber(r.orderQty),
      actualQtyTotal: parseQtyNumber(r.orderQty),
      members: parseMembers(r.members),
      scheduledDate: null,
      masterBasicFinish: parseSapDate(masterByOrder.get(r.order)?.basicFinishDate),
    });
  }
  for (const r of bongkaranRows) {
    // Bongkaran tidak py Start/IU Plant (lihat komentar model BongkaranLog) --
    // "Finish" dianggap sendToPqe (milestone SATU-SATUNYA tahap ini selesai,
    // sama definisi dgn bongkaranProcessLabel di dashboard.routes.ts).
    touches.push({
      stage: "BONGKARAN",
      order: r.order,
      batch: r.batch,
      plant: r.plant,
      start: r.formReceived,
      finish: r.sendToPqe,
      targetQty: null,
      actualQtyTotal: null,
      members: parseMembers(r.members),
      scheduledDate: null,
      masterBasicFinish: parseSapDate(masterByOrder.get(r.order)?.basicFinishDate),
    });
  }
  for (const r of packingRows) {
    touches.push({
      stage: "PACKING",
      order: r.order,
      batch: r.batch,
      plant: r.iuPlant ?? r.plant,
      start: r.start,
      finish: r.finish,
      targetQty: parseQtyNumber(masterByOrder.get(r.order)?.orderQtyPcs ?? null),
      actualQtyTotal: parseQtyNumber(r.qtyPcs),
      members: parseMembers(r.members),
      scheduledDate: null,
      masterBasicFinish: parseSapDate(masterByOrder.get(r.order)?.basicFinishDate),
    });
  }

  return touches;
}

interface MemberAccumulator {
  nik: string;
  names: Set<string>;
  outputActual: number;
  outputTarget: number;
  woCompletedCount: number;
  onTimeCount: number;
  onTimeEligibleCount: number;
  cycleTimeHoursSum: number;
  cycleTimeSampleCount: number;
  stagesTouched: Set<StageKey>;
}

function ensureAcc(map: Map<string, MemberAccumulator>, nik: string): MemberAccumulator {
  let acc = map.get(nik);
  if (!acc) {
    acc = {
      nik,
      names: new Set(),
      outputActual: 0,
      outputTarget: 0,
      woCompletedCount: 0,
      onTimeCount: 0,
      onTimeEligibleCount: 0,
      cycleTimeHoursSum: 0,
      cycleTimeSampleCount: 0,
      stagesTouched: new Set(),
    };
    map.set(nik, acc);
  }
  return acc;
}

/** Bandingkan Finish vs jadwal (PwoSchedule kalau ada, else Master Order
 * basicFinishDate) -- tanggal-saja (bukan jam), on-time = Finish <= rencana.
 * `null` = tidak bisa dibandingkan sama sekali (tidak py jadwal resmi
 * maupun fallback), DIKELUARKAN dari penyebut on-time rate (bukan dihitung
 * telat secara default). */
function isOnTime(t: StageTouch): boolean | null {
  const plan = t.scheduledDate ?? t.masterBasicFinish;
  if (!plan || !t.finish) return null;
  const planDateOnly = new Date(Date.UTC(plan.getUTCFullYear(), plan.getUTCMonth(), plan.getUTCDate()));
  const finishDateOnly = new Date(Date.UTC(t.finish.getUTCFullYear(), t.finish.getUTCMonth(), t.finish.getUTCDate()));
  return finishDateOnly.getTime() <= planDateOnly.getTime();
}

export interface MemberKpiRow {
  nik: string;
  fullName: string;
  departemen: string | null;
  jobPosition: string | null;
  outputActual: number;
  outputTarget: number;
  pctAchievement: number | null;
  woCompletedCount: number;
  onTimeRate: number | null;
  onTimeEligibleCount: number;
  avgCycleTimeHours: number | null;
  cycleTimeSampleCount: number;
  stagesTouched: string[];
  // 3 KPI yg datanya tidak tersedia -- SELALU null, flag eksplisit spy
  // frontend tidak salah render "0%" (lihat komentar scope di atas file ini).
  rejectRate: null;
  utilizationRate: null;
  downtimeHours: null;
  dataNotAvailable: ["rejectRate", "utilizationRate", "downtimeHours"];
}

async function buildMemberKpiRows(f: Filters): Promise<{ rows: MemberKpiRow[]; unidentifiedTouchCount: number; totalTouchCount: number }> {
  const touches = await fetchStageTouches(f);

  const acc = new Map<string, MemberAccumulator>();
  let unidentifiedTouchCount = 0;

  for (const t of touches) {
    const identified = t.members.filter((m) => m.nik);
    if (t.members.length > 0 && identified.length === 0) unidentifiedTouchCount += 1;
    if (f.nik) {
      // Drill-down/self-only: cuma proses baris yg benar2 melibatkan nik ini.
      if (!identified.some((m) => m.nik === f.nik)) continue;
    }
    const headcount = identified.length || 1;
    const onTime = isOnTime(t);
    const cycleHours = t.start && t.finish ? (t.finish.getTime() - t.start.getTime()) / 3600000 : null;

    for (const m of identified) {
      if (f.nik && m.nik !== f.nik) continue;
      const a = ensureAcc(acc, m.nik!);
      a.names.add(m.name);
      a.stagesTouched.add(t.stage);
      a.woCompletedCount += 1;
      if (STAGES_WITH_OUTPUT_QTY.has(t.stage) && t.actualQtyTotal !== null) {
        a.outputActual += memberOutputQty(t, m, headcount);
        if (t.targetQty !== null) a.outputTarget += memberTargetQty(t, headcount);
      }
      if (onTime !== null) {
        a.onTimeEligibleCount += 1;
        if (onTime) a.onTimeCount += 1;
      }
      if (cycleHours !== null && cycleHours >= 0) {
        a.cycleTimeHoursSum += cycleHours;
        a.cycleTimeSampleCount += 1;
      }
    }
  }

  const niks = Array.from(acc.keys());
  const employees = niks.length
    ? await prisma.masterEmployee.findMany({ where: { employeeId: { in: niks } }, select: { employeeId: true, fullName: true, departemen: true, jobPosition: true } })
    : [];
  const empByNik = new Map(employees.map((e) => [e.employeeId, e]));

  let rows: MemberKpiRow[] = niks.map((nik) => {
    const a = acc.get(nik)!;
    const emp = empByNik.get(nik);
    const round2 = (n: number) => Math.round(n * 100) / 100;
    return {
      nik,
      fullName: emp?.fullName ?? Array.from(a.names)[0] ?? nik,
      departemen: emp?.departemen ?? null,
      jobPosition: emp?.jobPosition ?? null,
      outputActual: round2(a.outputActual),
      outputTarget: round2(a.outputTarget),
      pctAchievement: a.outputTarget > 0 ? round2((a.outputActual / a.outputTarget) * 100) : null,
      woCompletedCount: a.woCompletedCount,
      onTimeRate: a.onTimeEligibleCount > 0 ? round2((a.onTimeCount / a.onTimeEligibleCount) * 100) : null,
      onTimeEligibleCount: a.onTimeEligibleCount,
      avgCycleTimeHours: a.cycleTimeSampleCount > 0 ? round2(a.cycleTimeHoursSum / a.cycleTimeSampleCount) : null,
      cycleTimeSampleCount: a.cycleTimeSampleCount,
      stagesTouched: Array.from(a.stagesTouched).map((s) => STAGE_LABELS[s]),
      rejectRate: null,
      utilizationRate: null,
      downtimeHours: null,
      dataNotAvailable: ["rejectRate", "utilizationRate", "downtimeHours"],
    };
  });

  // Filter departemen DISINI (bukan di query DB) krn departemen ada di Master
  // Employee, baru ketahuan setelah join nik -- jumlah member jauh lebih
  // kecil drpd baris log, jadi filter di sini tetap murah.
  if (f.departemen) {
    const want = f.departemen.trim().toLowerCase();
    rows = rows.filter((r) => (r.departemen ?? "").trim().toLowerCase() === want);
  }

  rows.sort((a, b) => b.outputActual - a.outputActual);
  return { rows, unidentifiedTouchCount, totalTouchCount: touches.length };
}

/** Member biasa (access VIEW/INPUT) cuma boleh lihat data dirinya sendiri --
 * TIDAK ada konsep "role SPV" eksplisit di data (jobPosition cuma teks
 * bebas dari file HR, tidak bisa dipakai gerbang akses yg aman). Satu-satunya
 * level yg boleh lihat SEMUA member & pilih member lain lewat filter adalah
 * FULL_ACCESS, SAMA PERSIS pola requireFullAccess di middleware/auth.ts --
 * dipaksa di SINI (server-side), bukan cuma disembunyikan di UI, supaya
 * tidak bisa dilewati lewat panggilan API langsung. */
function enforceSelfScope(req: AuthedRequest, requestedNik: string | null): string | null {
  if (req.auth!.access === "FULL_ACCESS") return requestedNik;
  return req.auth!.nik;
}

produktivitasMemberRouter.get(
  "/produktivitas-member",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const { from, to, fromStr, toStr } = resolveRange(req);
    const section = req.query.section ? String(req.query.section) : "";
    const filters: Filters = {
      from,
      to,
      departemen: req.query.departemen ? String(req.query.departemen) : null,
      plant: req.query.plant ? String(req.query.plant) : null,
      section: ALL_STAGES.includes(section as StageKey) ? (section as StageKey) : null,
      nik: enforceSelfScope(req, req.query.nik ? String(req.query.nik) : null),
    };
    const { rows, unidentifiedTouchCount, totalTouchCount } = await buildMemberKpiRows(filters);
    res.json({
      success: true,
      data: {
        from: fromStr,
        to: toStr,
        rows,
        unidentifiedTouchCount,
        totalTouchCount,
        isSelfOnly: req.auth!.access !== "FULL_ACCESS",
      },
    });
  })
);

produktivitasMemberRouter.get(
  "/produktivitas-member/:nik/detail",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const targetNik = enforceSelfScope(req, req.params.nik);
    if (targetNik !== req.params.nik && req.auth!.access !== "FULL_ACCESS") {
      throw new HttpError(403, "Akses ditolak. Anda hanya bisa melihat data produktivitas Anda sendiri.");
    }
    const { from, to, fromStr, toStr } = resolveRange(req);
    const touches = await fetchStageTouches({ from, to, departemen: null, plant: null, section: null, nik: targetNik });
    const rows = touches
      .filter((t) => t.members.some((m) => m.nik === targetNik))
      .map((t) => {
        const onTime = isOnTime(t);
        const cycleHours = t.start && t.finish ? (t.finish.getTime() - t.start.getTime()) / 3600000 : null;
        return {
          stage: STAGE_LABELS[t.stage],
          order: t.order,
          batch: t.batch,
          plant: t.plant,
          start: t.start,
          finish: t.finish,
          cycleTimeHours: cycleHours !== null ? Math.round(cycleHours * 100) / 100 : null,
          onTime,
          targetQty: t.targetQty,
          actualQtyTotal: t.actualQtyTotal,
        };
      })
      .sort((a, b) => (b.finish?.getTime() ?? 0) - (a.finish?.getTime() ?? 0));
    res.json({ success: true, data: { from: fromStr, to: toStr, nik: targetNik, rows } });
  })
);

type TrendGranularity = "day" | "week" | "month";
const pad2 = (n: number) => String(n).padStart(2, "0");
function trendBucketKey(d: Date, granularity: TrendGranularity): string {
  const wib = new Date(d.getTime() + WIB_OFFSET_MS);
  if (granularity === "month") return `${wib.getUTCFullYear()}-${pad2(wib.getUTCMonth() + 1)}-01`;
  if (granularity === "week") {
    const dow = wib.getUTCDay();
    const diffToMonday = dow === 0 ? 6 : dow - 1;
    const monday = new Date(Date.UTC(wib.getUTCFullYear(), wib.getUTCMonth(), wib.getUTCDate() - diffToMonday));
    return `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}`;
  }
  return `${wib.getUTCFullYear()}-${pad2(wib.getUTCMonth() + 1)}-${pad2(wib.getUTCDate())}`;
}

/** Tren harian/mingguan/bulanan per member -- dipakai grafik garis & heatmap
 * sekaligus (1 query, dikelompokkan beda cara di frontend) supaya tidak
 * fetch data 2x. Dibatasi ke member yg DIMINTA eksplisit (`niks`) -- kalau
 * kosong & user bukan FULL_ACCESS, otomatis dipersempit ke diri sendiri;
 * kalau kosong & FULL_ACCESS, ambil Top 10 dari ranking output (hindari
 * "load semua data ke frontend" kalau user lupa pilih member). */
produktivitasMemberRouter.get(
  "/produktivitas-member/trend",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const { from, to, fromStr, toStr } = resolveRange(req);
    const granularityRaw = String(req.query.granularity ?? "day");
    const granularity: TrendGranularity = (["day", "week", "month"] as const).includes(granularityRaw as TrendGranularity)
      ? (granularityRaw as TrendGranularity)
      : "day";

    let niks = String(req.query.niks ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (req.auth!.access !== "FULL_ACCESS") {
      niks = [req.auth!.nik];
    } else if (niks.length === 0) {
      const top = await buildMemberKpiRows({ from, to, departemen: null, plant: null, section: null, nik: null });
      niks = top.rows.slice(0, 10).map((r) => r.nik);
    }

    const touches = await fetchStageTouches({ from, to, departemen: null, plant: null, section: null, nik: null });
    // bucketKey -> nik -> qty aktual
    const buckets = new Map<string, Map<string, number>>();
    for (const t of touches) {
      if (!t.finish || !STAGES_WITH_OUTPUT_QTY.has(t.stage) || t.actualQtyTotal === null) continue;
      const identified = t.members.filter((m) => m.nik && niks.includes(m.nik));
      if (identified.length === 0) continue;
      const headcount = t.members.filter((m) => m.nik).length || 1;
      const key = trendBucketKey(t.finish, granularity);
      const bucket = buckets.get(key) ?? new Map<string, number>();
      for (const m of identified) {
        bucket.set(m.nik!, (bucket.get(m.nik!) ?? 0) + memberOutputQty(t, m, headcount));
      }
      buckets.set(key, bucket);
    }

    const sortedKeys = Array.from(buckets.keys()).sort();
    const series = sortedKeys.map((key) => {
      const bucket = buckets.get(key)!;
      const perNik: Record<string, number> = {};
      for (const nik of niks) perNik[nik] = Math.round((bucket.get(nik) ?? 0) * 100) / 100;
      return { bucketKey: key, values: perNik };
    });

    res.json({ success: true, data: { from: fromStr, to: toStr, granularity, niks, series } });
  })
);
