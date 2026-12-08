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

/** Filter "berdasarkan Output KG/Ltr atau per Order" di Dashboard
 * Produktivitas Member (2026-12-06, instruksi eksplisit user: berlaku ke
 * SEMUA panel di halaman ini -- tabel Ranking, Top 5 per Tahap, popup Output
 * per Tahap, & Grafik Tren). */
type Metric = "output" | "order";

function parseMetric(raw: unknown): Metric {
  return raw === "order" ? "order" : "output";
}

/** Kontribusi 1 touch utk member `m`, sesuai metric yg dipilih -- "output"
 * pakai `memberOutputQty` (formula per tahap spt biasa), "order" SELALU
 * `1 / headcount` (SAMA PERSIS formula kolom "Order" di tabel Ranking utama,
 * lihat `a.orderCount += 1 / headcount` di `buildMemberKpiRows`). */
function memberMetricQty(metric: Metric, t: StageTouch, m: ParsedMember, headcount: number): number {
  if (metric === "order") return 1 / headcount;
  return memberOutputQty(t, m, headcount);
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
  /** Kontribusi Order member ini (2026-12-04, instruksi eksplisit user: Order
   * yg dikerjakan RAME-RAME dibagi jumlah member yg ngerjain, SAMA pola dgn
   * Output Milling/Colour Matching) -- tiap baris proses yg melibatkan member
   * ini menyumbang `1 / headcount` baris itu, DIJUMLAH lintas semua baris/
   * tahap (bukan Set/dedupe lagi spt sebelumnya) -- jadi angkanya BISA
   * pecahan (mis. 1 Order dikerjakan 4 orang = masing2 dapat 0.25), & 1 Order
   * yg disentuh di BEBERAPA tahap/baris BISA menyumbang >1 kalau ditotal
   * (beda dari definisi lama "dihitung 1x saja"). */
  orderCount: number;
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
      orderCount: 0,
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

/** NIK yg PERNAH diinput di kolom SPV, Leader, atau "Input By", lintas SEMUA
 * tahap produksi yg dicakup dashboard ini (2026-12-08, instruksi eksplisit
 * user: marking "(S3)" utk SPV, "(ST1)" utk Leader, "(Adm)" utk Input By --
 * di tabel "Tabel List Output Member" & "Member Tanpa Aktivitas") -- SENGAJA
 * all-time (TIDAK ikut filter Dari/Sampai Tanggal manapun di halaman ini),
 * krn ini pertanyaan "pernah jadi SPV/Leader/Input By", bukan "PADA rentang
 * ini". Field SPV namanya beda2 per tabel (`spvProduksiNik` di
 * ProductionOrderManualInput/MillingLog/PremixAftermixLog, `spvNik` di
 * ColourMatchingLog/BongkaranLog/PackingLog) -- ColourMatchingLog malah py
 * DUA kolom SPV (`spvNik` & `spvColourMatchingNik`), keduanya dihitung sbg
 * SPV. `leaderNik` namanya konsisten di semua tabel. `inputBy` SELALU diisi
 * `req.auth.nik` user yg submit (lihat tiap route `inputBy: req.auth!.nik`),
 * jadi TIDAK ada filter `not: null` sama sekali -- fetch SEMUA baris, bukan
 * cuma yg py SPV/Leader (beda dari sebelum ini ditambahkan, krn baris tanpa
 * SPV/Leader tetap SELALU py Input By). */
async function fetchSpvLeaderInputByNiks(): Promise<{ spv: Set<string>; leader: Set<string>; inputBy: Set<string> }> {
  const spv = new Set<string>();
  const leader = new Set<string>();
  const inputBy = new Set<string>();
  const add = (set: Set<string>, v: string | null | undefined) => {
    const t = v?.trim();
    if (t) set.add(t);
  };

  const [prod, milling, premixAftermix, colour, bongkaran, packing] = await Promise.all([
    prisma.productionOrderManualInput.findMany({ select: { spvProduksiNik: true, leaderNik: true, inputBy: true } }),
    prisma.millingLog.findMany({ select: { spvProduksiNik: true, leaderNik: true, inputBy: true } }),
    prisma.premixAftermixLog.findMany({ select: { spvProduksiNik: true, leaderNik: true, inputBy: true } }),
    prisma.colourMatchingLog.findMany({ select: { spvNik: true, spvColourMatchingNik: true, leaderNik: true, inputBy: true } }),
    prisma.bongkaranLog.findMany({ select: { spvNik: true, leaderNik: true, inputBy: true } }),
    prisma.packingLog.findMany({ select: { spvNik: true, leaderNik: true, inputBy: true } }),
  ]);

  for (const r of prod) {
    add(spv, r.spvProduksiNik);
    add(leader, r.leaderNik);
    add(inputBy, r.inputBy);
  }
  for (const r of milling) {
    add(spv, r.spvProduksiNik);
    add(leader, r.leaderNik);
    add(inputBy, r.inputBy);
  }
  for (const r of premixAftermix) {
    add(spv, r.spvProduksiNik);
    add(leader, r.leaderNik);
    add(inputBy, r.inputBy);
  }
  for (const r of colour) {
    add(spv, r.spvNik);
    add(spv, r.spvColourMatchingNik);
    add(leader, r.leaderNik);
    add(inputBy, r.inputBy);
  }
  for (const r of bongkaran) {
    add(spv, r.spvNik);
    add(leader, r.leaderNik);
    add(inputBy, r.inputBy);
  }
  for (const r of packing) {
    add(spv, r.spvNik);
    add(leader, r.leaderNik);
    add(inputBy, r.inputBy);
  }

  return { spv, leader, inputBy };
}

export interface MemberKpiRow {
  nik: string;
  fullName: string;
  departemen: string | null;
  jobPosition: string | null;
  /** Pernah diinput di kolom SPV (tahap manapun, kapan pun) -- lihat
   * `fetchSpvLeaderInputByNiks`. Dasar badge "(S3)" di frontend. */
  isSpv: boolean;
  /** Pernah diinput di kolom Leader (tahap manapun, kapan pun) -- lihat
   * `fetchSpvLeaderInputByNiks`. Dasar badge "(ST1)" di frontend. */
  isLeader: boolean;
  /** Pernah jadi "Input By" (yg submit form, tahap manapun, kapan pun) --
   * lihat `fetchSpvLeaderInputByNiks`. Dasar badge "(Adm)" di frontend. */
  isInputBy: boolean;
  outputActual: number;
  outputTarget: number;
  pctAchievement: number | null;
  /** Kontribusi Order member ini, lintas SEMUA tahap (Premix, Milling,
   * Aftermix, Colour Matching, Bongkaran, Packing) dalam rentang tanggal yg
   * dipilih -- 2026-12-03 instruksi eksplisit user, ganti dari "WO/Batch
   * Selesai" (dulu ngitung baris, bukan Order). 2026-12-04, instruksi
   * eksplisit user lagi: Order yg dikerjakan rame-rame dibagi jumlah member
   * yg ngerjain (lihat komentar `MemberAccumulator.orderCount`) -- angkanya
   * BISA PECAHAN, mis. 1 Order dikerjakan 4 orang = masing2 dapat 0.25. */
  orderCount: number;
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
      a.orderCount += 1 / headcount;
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
  const [employees, { spv, leader, inputBy }] = await Promise.all([
    niks.length
      ? prisma.masterEmployee.findMany({ where: { employeeId: { in: niks } }, select: { employeeId: true, fullName: true, departemen: true, jobPosition: true } })
      : Promise.resolve([]),
    fetchSpvLeaderInputByNiks(),
  ]);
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
      isSpv: spv.has(nik),
      isLeader: leader.has(nik),
      isInputBy: inputBy.has(nik),
      outputActual: round2(a.outputActual),
      outputTarget: round2(a.outputTarget),
      pctAchievement: a.outputTarget > 0 ? round2((a.outputActual / a.outputTarget) * 100) : null,
      orderCount: round2(a.orderCount),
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

export interface InactiveMember {
  nik: string;
  fullName: string;
  departemen: string | null;
  jobPosition: string | null;
  isSpv: boolean;
  isLeader: boolean;
  isInputBy: boolean;
}

/** Karyawan di Master Data (Data Karyawan) yg TIDAK tercatat aktif sama
 * sekali (2026-12-06, instruksi eksplisit user: "compare data semua member
 * produksi yg ada di Master Data Karyawan dengan yg ada di Dashboard
 * Produktivitas Member") -- ikut filter Dari/Sampai Tanggal, Tahap/Line
 * Produksi, Departemen, & Plant yg SAMA PERSIS dgn tabel Ranking utama
 * (`buildMemberKpiRows`) utk tentuin siapa yg "aktif", SUPAYA "tanpa
 * aktivitas" di sini artinya konsisten dgn apa yg sedang ditampilkan di
 * tabel itu -- BUKAN filter/pengertian baru yg terpisah. Departemen
 * (SAJA, bukan Plant -- lihat komentar di bawah) jg dipakai utk
 * MENYARING daftar Master Data-nya sendiri, supaya "semua member produksi"
 * benar2 cuma yg Departemen-nya cocok, bukan seluruh karyawan perusahaan. */
async function buildInactiveMembers(f: Filters): Promise<InactiveMember[]> {
  const [{ rows }, { spv, leader, inputBy }] = await Promise.all([buildMemberKpiRows(f), fetchSpvLeaderInputByNiks()]);
  const activeNiks = new Set(rows.map((r) => r.nik));

  // Plant TIDAK dipakai utk menyaring Master Data di sini -- field `plant` di
  // MasterEmployee itu "plant penempatan" karyawan (data HR), BEDA artinya
  // dari filter "Plant / IU Plant" di halaman ini (yg soal DI MANA proses
  // itu dikerjakan, dari baris produksi) -- menyamakan keduanya bisa salah
  // kaprah (karyawan ybs mungkin terdaftar di plant lain tapi tetap boleh
  // kerja lintas plant). Plant tetap ikut andil TIDAK LANGSUNG krn dipakai
  // nentuin `activeNiks` di atas (lewat `buildMemberKpiRows`).
  const employees = await prisma.masterEmployee.findMany({
    where: f.departemen ? { departemen: { equals: f.departemen, mode: "insensitive" } } : undefined,
    select: { employeeId: true, fullName: true, departemen: true, jobPosition: true },
    orderBy: { fullName: "asc" },
  });

  return employees
    .filter((e) => !activeNiks.has(e.employeeId))
    .map((e) => ({
      nik: e.employeeId,
      fullName: e.fullName,
      departemen: e.departemen,
      jobPosition: e.jobPosition,
      isSpv: spv.has(e.employeeId),
      isLeader: leader.has(e.employeeId),
      isInputBy: inputBy.has(e.employeeId),
    }));
}

produktivitasMemberRouter.get(
  "/produktivitas-member/inactive",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    // Khusus Full Access -- daftar ini menyebut NIK/nama karyawan LAIN,
    // bukan cuma data diri sendiri (SAMA prinsip filter Departemen/Plant yg
    // jg khusus Full Access di halaman ini).
    if (req.auth!.access !== "FULL_ACCESS") {
      throw new HttpError(403, "Akses ditolak. Fitur ini khusus akun Full Access.");
    }
    const { from, to, fromStr, toStr } = resolveRange(req);
    const section = req.query.section ? String(req.query.section) : "";
    const filters: Filters = {
      from,
      to,
      departemen: req.query.departemen ? String(req.query.departemen) : null,
      plant: req.query.plant ? String(req.query.plant) : null,
      section: ALL_STAGES.includes(section as StageKey) ? (section as StageKey) : null,
      nik: null,
    };
    const employees = await buildInactiveMembers(filters);
    res.json({ success: true, data: { from: fromStr, to: toStr, departemen: filters.departemen, count: employees.length, employees } });
  })
);

// ===================== "Output Kerja Admin" (2026-12-08) =====================
// Sub-panel baru di tab "Tabel All Member & Ranking" (instruksi eksplisit
// user) -- BEDA dari tabel Ranking Member di atasnya (itu ngitung Output
// KG/Ltr/Order HASIL PRODUKSI), panel ini ngitung AKTIVITAS ADMINISTRATIF:
// berapa kali tiap NIK pernah jadi "Input By" (yg submit form) di 6
// tabel/sumber proses yg py kolom itu, lintas SEMUA tahap SEKALIGUS
// "Input Manual Produksi" (ProductionOrderManualInput, fitur terpisah dari
// 6 tahap utama). Filter tanggal pakai `timestamp` (kapan baris itu
// DISIMPAN), BUKAN `finish`/`start` tahap (beda dari tabel Ranking Member) --
// krn ini soal "kapan Admin itu kerja input data", bukan "kapan Order-nya
// selesai diproduksi".

const ADMIN_SOURCE_LABELS = {
  PREMIX: "Premix",
  AFTERMIX: "Aftermix",
  MILLING: "Milling",
  COLOUR_MATCHING: "Colour Matching",
  BONGKARAN: "Bongkaran",
  PACKING: "Packing",
  MANUAL_INPUT: "Input Manual Produksi",
} as const;
type AdminSourceKey = keyof typeof ADMIN_SOURCE_LABELS;

export interface AdminOutputRow {
  nik: string;
  fullName: string;
  departemen: string | null;
  totalEntries: number;
  byStage: { stage: string; label: string; count: number }[];
}

/** `iuPlant` cuma ada di 5 dari 6 sumber -- BongkaranLog TIDAK py kolom itu
 * (lihat model di schema.prisma), jadi filter Plant-nya HARUS beda sendiri
 * (cuma `plant`, tanpa OR `iuPlant`) spy tidak error query ke kolom yg tidak
 * ada. */
function adminPlantFilter(plant: string | null, hasIuPlant: boolean) {
  if (!plant) return {};
  return hasIuPlant ? { OR: [{ plant }, { iuPlant: plant }] } : { plant };
}

async function buildAdminOutput(f: { from: Date; to: Date; departemen: string | null; plant: string | null }): Promise<AdminOutputRow[]> {
  const tsWhere = { timestamp: { gte: f.from, lte: f.to } };

  const [prod, premix, aftermix, milling, colour, bongkaran, packing] = await Promise.all([
    prisma.productionOrderManualInput.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true } }),
    prisma.premixAftermixLog.findMany({ where: { section: "PREMIX", ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true } }),
    prisma.premixAftermixLog.findMany({ where: { section: "AFTERMIX", ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true } }),
    prisma.millingLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true } }),
    prisma.colourMatchingLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true } }),
    prisma.bongkaranLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, false) }, select: { inputBy: true } }),
    prisma.packingLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true } }),
  ]);

  const perNik = new Map<string, Map<AdminSourceKey, number>>();
  const bump = (source: AdminSourceKey, rows: { inputBy: string }[]) => {
    for (const r of rows) {
      const nik = r.inputBy?.trim();
      if (!nik) continue;
      const bucket = perNik.get(nik) ?? new Map<AdminSourceKey, number>();
      bucket.set(source, (bucket.get(source) ?? 0) + 1);
      perNik.set(nik, bucket);
    }
  };
  bump("MANUAL_INPUT", prod);
  bump("PREMIX", premix);
  bump("AFTERMIX", aftermix);
  bump("MILLING", milling);
  bump("COLOUR_MATCHING", colour);
  bump("BONGKARAN", bongkaran);
  bump("PACKING", packing);

  const niks = Array.from(perNik.keys());
  const employees = niks.length
    ? await prisma.masterEmployee.findMany({ where: { employeeId: { in: niks } }, select: { employeeId: true, fullName: true, departemen: true } })
    : [];
  const empByNik = new Map(employees.map((e) => [e.employeeId, e]));

  let rows: AdminOutputRow[] = niks.map((nik) => {
    const bucket = perNik.get(nik)!;
    const emp = empByNik.get(nik);
    const byStage = Array.from(bucket.entries())
      .map(([stage, count]) => ({ stage, label: ADMIN_SOURCE_LABELS[stage], count }))
      .sort((a, b) => b.count - a.count);
    const totalEntries = byStage.reduce((sum, s) => sum + s.count, 0);
    return {
      nik,
      fullName: emp?.fullName ?? nik,
      departemen: emp?.departemen ?? null,
      totalEntries,
      byStage,
    };
  });

  if (f.departemen) {
    const want = f.departemen.trim().toLowerCase();
    rows = rows.filter((r) => (r.departemen ?? "").trim().toLowerCase() === want);
  }

  rows.sort((a, b) => b.totalEntries - a.totalEntries);
  return rows;
}

produktivitasMemberRouter.get(
  "/produktivitas-member/admin-output",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    // Khusus Full Access -- SAMA PERSIS alasan "/inactive" di atas: daftar
    // ini menyebut NIK/nama ADMIN LAIN, bukan cuma data diri sendiri.
    if (req.auth!.access !== "FULL_ACCESS") {
      throw new HttpError(403, "Akses ditolak. Fitur ini khusus akun Full Access.");
    }
    const { from, to, fromStr, toStr } = resolveRange(req);
    const departemen = req.query.departemen ? String(req.query.departemen) : null;
    const plant = req.query.plant ? String(req.query.plant) : null;
    const rows = await buildAdminOutput({ from, to, departemen, plant });
    res.json({ success: true, data: { from: fromStr, to: toStr, rows } });
  })
);

export interface AdminMonthlySeries {
  nik: string;
  fullName: string;
  values: number[];
}

/** Tren bulanan "Output Kerja Admin" (2026-12-08, instruksi eksplisit user)
 * -- SAMA prinsip jendela waktu dgn `buildMonthlyByStage`: FIXED 12 bulan
 * terakhir (TIDAK ikut filter Dari/Sampai Tanggal di atas), tapi tetap ikut
 * filter Departemen/Plant. Dibatasi ke `topN` Admin dgn total entri
 * TERBANYAK pada jendela 12 bulan itu (BUKAN seluruh Admin yg pernah ada --
 * daftarnya bisa puluhan, 1 kartu per Admin akan bikin grid kebanyakan) --
 * SAMA pola pembatasan dgn "Top 5"/"Top 6" panel lain di halaman ini. */
async function buildAdminOutputMonthly(
  f: { departemen: string | null; plant: string | null },
  now: Date,
  topN = 6
): Promise<{ months: string[]; admins: AdminMonthlySeries[] }> {
  const wibNow = new Date(now.getTime() + WIB_OFFSET_MS);
  const monthStartUtc = (offsetFromCurrent: number) => Date.UTC(wibNow.getUTCFullYear(), wibNow.getUTCMonth() - offsetFromCurrent, 1);
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(monthStartUtc(i));
    months.push(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`);
  }
  const from = new Date(monthStartUtc(11) - WIB_OFFSET_MS);
  const to = now;
  const tsWhere = { timestamp: { gte: from, lte: to } };

  const [prod, premixAftermix, milling, colour, bongkaran, packing] = await Promise.all([
    prisma.productionOrderManualInput.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true, timestamp: true } }),
    prisma.premixAftermixLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true, timestamp: true } }),
    prisma.millingLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true, timestamp: true } }),
    prisma.colourMatchingLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true, timestamp: true } }),
    prisma.bongkaranLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, false) }, select: { inputBy: true, timestamp: true } }),
    prisma.packingLog.findMany({ where: { ...tsWhere, ...adminPlantFilter(f.plant, true) }, select: { inputBy: true, timestamp: true } }),
  ]);

  const perNik = new Map<string, Map<string, number>>();
  const bump = (rows: { inputBy: string; timestamp: Date }[]) => {
    for (const r of rows) {
      const nik = r.inputBy?.trim();
      if (!nik) continue;
      const monthKey = trendBucketKey(r.timestamp, "month").slice(0, 7);
      const bucket = perNik.get(nik) ?? new Map<string, number>();
      bucket.set(monthKey, (bucket.get(monthKey) ?? 0) + 1);
      perNik.set(nik, bucket);
    }
  };
  bump(prod);
  bump(premixAftermix);
  bump(milling);
  bump(colour);
  bump(bongkaran);
  bump(packing);

  const niks = Array.from(perNik.keys());
  const employees = niks.length
    ? await prisma.masterEmployee.findMany({ where: { employeeId: { in: niks } }, select: { employeeId: true, fullName: true, departemen: true } })
    : [];
  const empByNik = new Map(employees.map((e) => [e.employeeId, e]));
  const wantDept = f.departemen ? f.departemen.trim().toLowerCase() : null;

  const admins = niks
    .filter((nik) => !wantDept || (empByNik.get(nik)?.departemen ?? "").trim().toLowerCase() === wantDept)
    .map((nik) => {
      const bucket = perNik.get(nik)!;
      const values = months.map((mk) => bucket.get(mk) ?? 0);
      const total = values.reduce((a, b) => a + b, 0);
      return { nik, fullName: empByNik.get(nik)?.fullName ?? nik, values, total };
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, topN)
    .map(({ nik, fullName, values }) => ({ nik, fullName, values }));

  return { months, admins };
}

produktivitasMemberRouter.get(
  "/produktivitas-member/admin-output/monthly",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    if (req.auth!.access !== "FULL_ACCESS") {
      throw new HttpError(403, "Akses ditolak. Fitur ini khusus akun Full Access.");
    }
    const departemen = req.query.departemen ? String(req.query.departemen) : null;
    const plant = req.query.plant ? String(req.query.plant) : null;
    const { months, admins } = await buildAdminOutputMonthly({ departemen, plant }, new Date());
    res.json({ success: true, data: { months, admins } });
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

    const metric = parseMetric(req.query.metric);

    let niks = String(req.query.niks ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (req.auth!.access !== "FULL_ACCESS") {
      niks = [req.auth!.nik];
    } else if (niks.length === 0) {
      const top = await buildMemberKpiRows({ from, to, departemen: null, plant: null, section: null, nik: null });
      // Top 10 diambil sesuai metric yg aktif (2026-12-06, instruksi eksplisit
      // user) -- `buildMemberKpiRows` sendiri SELALU sort by outputActual
      // (dipakai jg di tempat lain), jadi di-sort ULANG di sini kalau metric
      // = "order", TANPA mengubah urutan default fungsi itu.
      const sorted =
        metric === "order" ? [...top.rows].sort((a, b) => b.orderCount - a.orderCount) : top.rows;
      niks = sorted.slice(0, 10).map((r) => r.nik);
    }

    const touches = await fetchStageTouches({ from, to, departemen: null, plant: null, section: null, nik: null });
    // bucketKey -> nik -> nilai metric
    const buckets = new Map<string, Map<string, number>>();
    for (const t of touches) {
      if (!t.finish) continue;
      if (metric === "output" && (!STAGES_WITH_OUTPUT_QTY.has(t.stage) || t.actualQtyTotal === null)) continue;
      const identified = t.members.filter((m) => m.nik && niks.includes(m.nik));
      if (identified.length === 0) continue;
      const headcount = t.members.filter((m) => m.nik).length || 1;
      const key = trendBucketKey(t.finish, granularity);
      const bucket = buckets.get(key) ?? new Map<string, number>();
      for (const m of identified) {
        bucket.set(m.nik!, (bucket.get(m.nik!) ?? 0) + memberMetricQty(metric, t, m, headcount));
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

    res.json({ success: true, data: { from: fromStr, to: toStr, granularity, metric, niks, series } });
  })
);

// ===================== Top 5 per Tahap (2026-12-03, instruksi eksplisit user) =====================

/** Tahap yg diikutkan ke panel "Top 5 Tertinggi per Tahap" -- SAMA 5 tahap yg
 * py Output Aktual di tabel Ranking utama (lihat STAGES_WITH_OUTPUT_QTY),
 * MINUS Bongkaran (tidak py qty aktual sama sekali). "Spray Man (Approval)"
 * ditambahkan TERPISAH di bawah (lihat `buildTopByStage`) -- BUKAN StageKey
 * biasa krn sumber datanya beda tabel (ApprovalSchedule, bukan salah satu
 * dari fetchStageTouches) & SENGAJA TIDAK ikut ke tabel Ranking utama
 * (dikonfirmasi eksplisit user: "Terpisah, hanya untuk panel Top 5 per
 * Tahap" -- member yg jadi Spray Man TIDAK ikut menambah Output KG/Ltr atau
 * Tahap Disentuh di tabel Ranking). */
const STAGES_FOR_TOP_RANKING: StageKey[] = ["PREMIX", "MILLING", "AFTERMIX", "COLOUR_MATCHING", "PACKING"];

export interface StageTopMember {
  nik: string;
  fullName: string;
  output: number;
}

export interface StageTopResult {
  stage: string;
  label: string;
  top: StageTopMember[];
  /** 5 member dgn Output TERENDAH di tahap ini (2026-12-03, instruksi
   * eksplisit user: "Top 5 Terendah per Tahap", tampilan & fitur sama dgn
   * `top`) -- HANYA di antara member yg tersentuh tahap ini (lihat komentar
   * lengkap di `buildStageResult`), diurutkan menaik (posisi #1 = PALING
   * rendah). */
  bottom: StageTopMember[];
  /** Total Output tahap ini, dijumlah dari SEMUA member yg tersentuh (bukan
   * cuma Top 5) -- dasar hitung `avgPerDay`, 2026-12-03 instruksi eksplisit
   * user. */
  totalOutput: number;
  /** Rata-rata Output tahap ini = totalOutput ÷ jumlah hari PADA RENTANG
   * TANGGAL YG DIFILTER user (2026-12-03, koreksi eksplisit user -- BUKAN
   * "per 1 hari kalender" yg berdiri sendiri, tapi rata-rata atas seluruh
   * rentang yg dipilih: misal user filter 60 hari, maka dibagi 60; filter 7
   * hari, dibagi 7 -- lihat `rangeDays` di response utk angka pembaginya).
   * SENGAJA ditampilkan TERPISAH dari bar Output per-member (yg masih angka
   * TOTAL selama rentang, BUKAN hasil bagi ini) krn satuannya beda
   * (dikonfirmasi eksplisit user: jangan digabung ke skala bar yg sama,
   * supaya tidak menyesatkan). */
  avgPerDay: number;
  /** Jumlah member yang tersentuh tahap ini (dasar hitung `avgPerMember`,
   * 2026-12-08 instruksi eksplisit user: tab baru "Ringkasan & Tren" butuh
   * grafik batang Total vs Rata-rata per Member per tahap). SAMA basis dgn
   * `entries.length` di `buildStageResult` -- SEMUA member yg tersentuh,
   * bukan cuma yg tampil di `top`/`bottom` (maks 5). */
  memberCount: number;
  /** Rata-rata Output tahap ini = totalOutput ÷ memberCount (BEDA dari
   * `avgPerDay` yg pembaginya jumlah HARI, ini pembaginya jumlah ORANG) --
   * 0 kalau tidak ada member sama sekali, supaya tidak dibagi nol. */
  avgPerMember: number;
}

/** Filter panel "Top 5 per Tahap" SENGAJA mengabaikan filter "Tahap/Line
 * Produksi" milik tabel Ranking utama (panel ini justru tujuannya memecah
 * SEMUA tahap sekaligus) -- tapi tetap ikut filter Dari/Sampai Tanggal,
 * Departemen, Plant, & self-scope (`nik`), SAMA PERSIS dgn tabel Ranking. */
async function buildTopByStage(
  f: Omit<Filters, "section">,
  metric: Metric
): Promise<{ stages: StageTopResult[]; rangeDays: number }> {
  const touches = await fetchStageTouches({ ...f, section: null });
  const perStage = new Map<StageKey, Map<string, number>>();
  for (const stage of STAGES_FOR_TOP_RANKING) perStage.set(stage, new Map());

  for (const t of touches) {
    if (!perStage.has(t.stage)) continue;
    // "output": butuh qty aktual beneran (SAMA syarat lama). "order": TIDAK
    // butuh qty, cukup baris-nya Finish (sudah dijamin oleh fetchStageTouches)
    // -- SAMA PERSIS syarat kolom "Order" di tabel Ranking utama.
    if (metric === "output" && t.actualQtyTotal === null) continue;
    const identified = t.members.filter((m) => m.nik);
    if (f.nik && !identified.some((m) => m.nik === f.nik)) continue;
    const headcount = identified.length || 1;
    const bucket = perStage.get(t.stage)!;
    for (const m of identified) {
      if (f.nik && m.nik !== f.nik) continue;
      bucket.set(m.nik!, (bucket.get(m.nik!) ?? 0) + memberMetricQty(metric, t, m, headcount));
    }
  }

  // Spray Man (Approval) -- dikonfirmasi eksplisit user (2026-12-03): "pakai
  // kolom Order Qty saja", seluruhnya diatribusikan ke 1 Spray Man (bukan
  // dibagi, krn cuma 1 orang per baris, beda dari tahap lain yg `members`-nya
  // array). "Selesai" = Finish App terisi (satu2nya milestone akhir tahap
  // ini, analog `finish` di tahap lain). Metric "order": tiap baris Finish
  // App terisi = 1 Order penuh (headcount SELALU 1 di tahap ini, tidak perlu
  // dibagi -- 2026-12-06 instruksi eksplisit user).
  const approvalRows = await prisma.approvalSchedule.findMany({
    where: {
      finishApp: { not: null, gte: f.from, lte: f.to },
      ...(f.plant ? { OR: [{ plant: f.plant }, { iuPlant: f.plant }] } : {}),
    },
    select: { orderQty: true, sprayManNik: true },
  });
  const approvalBucket = new Map<string, number>();
  for (const r of approvalRows) {
    const nik = r.sprayManNik?.trim();
    if (!nik) continue;
    if (f.nik && nik !== f.nik) continue;
    const qty = metric === "order" ? 1 : parseQtyNumber(r.orderQty) ?? 0;
    approvalBucket.set(nik, (approvalBucket.get(nik) ?? 0) + qty);
  }

  const allNiks = new Set<string>();
  for (const bucket of perStage.values()) for (const nik of bucket.keys()) allNiks.add(nik);
  for (const nik of approvalBucket.keys()) allNiks.add(nik);

  const employees = allNiks.size
    ? await prisma.masterEmployee.findMany({
        where: { employeeId: { in: Array.from(allNiks) } },
        select: { employeeId: true, fullName: true, departemen: true },
      })
    : [];
  const empByNik = new Map(employees.map((e) => [e.employeeId, e]));

  // Jumlah hari di rentang tanggal yg difilter -- dasar bagi `avgPerDay`.
  // Dibulatkan KE ATAS (bukan ke bawah) supaya rentang kurang dari 1 hari
  // penuh (mis. filter "hari ini" yg `to`-nya jam sekarang, belum tengah
  // malam) tetap dianggap minimal 1 hari, bukan dibagi angka < 1 yg bikin
  // rata-rata meledak jadi lebih besar dari total-nya sendiri.
  const dayCount = Math.max(1, Math.ceil((f.to.getTime() - f.from.getTime()) / (24 * 60 * 60 * 1000)));

  function buildStageResult(stage: string, label: string, bucket: Map<string, number>): StageTopResult {
    let entries = Array.from(bucket.entries());
    if (f.departemen) {
      const want = f.departemen.trim().toLowerCase();
      entries = entries.filter(([nik]) => (empByNik.get(nik)?.departemen ?? "").trim().toLowerCase() === want);
    }
    const totalOutput = entries.reduce((sum, [, v]) => sum + v, 0);
    entries.sort((a, b) => b[1] - a[1]); // descending -- dasar `top` & `bottom` sekaligus.
    const toMember = ([nik, output]: [string, number]): StageTopMember => ({
      nik,
      fullName: empByNik.get(nik)?.fullName ?? nik,
      output: Math.round(output * 100) / 100,
    });
    const top = entries.slice(0, 5).map(toMember);
    // "Top 5 Terendah per Tahap" (2026-12-03, instruksi eksplisit user, tampilan
    // & fitur SAMA dgn Top 5 Tertinggi) -- 5 TERAKHIR dari urutan descending yg
    // SAMA (bukan query/urutan terpisah), lalu dibalik supaya member PALING
    // RENDAH tampil di posisi #1 (konsisten dgn makna "Terendah" = peringkat 1
    // justru yg paling sedikit output-nya). HANYA di antara member yg memang
    // tersentuh tahap ini (bucket ini tidak berisi member yg sama sekali tidak
    // pernah kerja di tahap ini -- "Terendah" di sini berarti "paling sedikit
    // DI ANTARA yg mengerjakan", bukan "yg sama sekali tidak kerja").
    const bottom = entries.slice(-5).reverse().map(toMember);
    const memberCount = entries.length;
    return {
      stage,
      label,
      top,
      bottom,
      totalOutput: Math.round(totalOutput * 100) / 100,
      avgPerDay: Math.round((totalOutput / dayCount) * 100) / 100,
      memberCount,
      avgPerMember: memberCount > 0 ? Math.round((totalOutput / memberCount) * 100) / 100 : 0,
    };
  }

  // Urutan tampil SAMA PERSIS permintaan eksplisit user (2026-12-03): Premix,
  // Milling, Aftermix, Colour Matching, Spray Man (Approval), Packing --
  // Approval disisipkan SEBELUM Packing, bukan di ujung (beda dari urutan
  // `STAGES_FOR_TOP_RANKING` yg Packing-nya di akhir, krn urutan array itu
  // dipakai jg utk inisialisasi `perStage`, tidak terkait urutan tampil).
  const displayOrder: StageKey[] = ["PREMIX", "MILLING", "AFTERMIX", "COLOUR_MATCHING"];
  const stages: StageTopResult[] = displayOrder.map((stage) => buildStageResult(stage, STAGE_LABELS[stage], perStage.get(stage)!));
  stages.push(buildStageResult("APPROVAL", "Spray Man (Approval)", approvalBucket));
  stages.push(buildStageResult("PACKING", STAGE_LABELS.PACKING, perStage.get("PACKING")!));
  return { stages, rangeDays: dayCount };
}

produktivitasMemberRouter.get(
  "/produktivitas-member/top-by-stage",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const { from, to, fromStr, toStr } = resolveRange(req);
    const filters = {
      from,
      to,
      departemen: req.query.departemen ? String(req.query.departemen) : null,
      plant: req.query.plant ? String(req.query.plant) : null,
      nik: enforceSelfScope(req, req.query.nik ? String(req.query.nik) : null),
    };
    const metric = parseMetric(req.query.metric);
    const { stages, rangeDays } = await buildTopByStage(filters, metric);
    res.json({ success: true, data: { from: fromStr, to: toStr, rangeDays, metric, stages } });
  })
);

// ===================== Grafik Produktivitas per Tahap per Bulan (2026-12-08) =====================

export interface MonthlyStageSeries {
  stage: string;
  label: string;
  /** Sama panjang & urutan dgn `months` di response -- total {metric} bulan
   * itu, dijumlah dari SEMUA member yg tersentuh tahap ini (SAMA basis dgn
   * `totalOutput` di `StageTopResult`, cuma dipecah per bulan). */
  values: number[];
}

/** Grafik batang "perbulan selama 1 tahun" di panel "Grafik Produktivitas
 * per Tahap" (2026-12-08, instruksi eksplisit user) -- SENGAJA rentang
 * tanggalnya FIXED 12 bulan terakhir (termasuk bulan berjalan) terlepas dari
 * filter Dari/Sampai Tanggal di atas (beda dari `buildTopByStage` yg ikut
 * filter itu) -- user minta "selama 1 tahun" sbg jendela tetap, bukan ikut
 * rentang bebas yg bisa cuma beberapa hari. Tetap ikut filter Departemen/
 * Plant/metric & self-scope (`nik`), SAMA PERSIS dgn panel Top 5 per Tahap.
 * Departemen baru bisa difilter SETELAH agregasi per-NIK (bukan waktu
 * bucketing bulan) krn departemen itu properti member, bukan properti baris
 * -- makanya struktur sementara di bawah 3 level (tahap -> bulan -> nik),
 * BEDA dari `buildTopByStage` yg cuma 2 level (krn itu tidak perlu pecah
 * per bulan). */
async function buildMonthlyByStage(
  f: { departemen: string | null; plant: string | null; nik: string | null },
  metric: Metric,
  now: Date
): Promise<{ months: string[]; stages: MonthlyStageSeries[] }> {
  const wibNow = new Date(now.getTime() + WIB_OFFSET_MS);
  const monthStartUtc = (offsetFromCurrent: number) => Date.UTC(wibNow.getUTCFullYear(), wibNow.getUTCMonth() - offsetFromCurrent, 1);
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(monthStartUtc(i));
    months.push(`${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`);
  }
  const from = new Date(monthStartUtc(11) - WIB_OFFSET_MS);
  const to = now;

  const touches = await fetchStageTouches({ from, to, departemen: null, plant: f.plant, section: null, nik: null });

  // tahap -> bulan (YYYY-MM) -> nik -> value
  const perStage = new Map<StageKey, Map<string, Map<string, number>>>();
  for (const stage of STAGES_FOR_TOP_RANKING) perStage.set(stage, new Map());

  for (const t of touches) {
    if (!perStage.has(t.stage)) continue;
    if (!t.finish) continue;
    if (metric === "output" && t.actualQtyTotal === null) continue;
    const identified = t.members.filter((m) => m.nik);
    if (identified.length === 0) continue;
    if (f.nik && !identified.some((m) => m.nik === f.nik)) continue;
    const headcount = identified.length;
    const monthKey = trendBucketKey(t.finish, "month").slice(0, 7);
    const stageBucket = perStage.get(t.stage)!;
    const monthBucket = stageBucket.get(monthKey) ?? new Map<string, number>();
    for (const m of identified) {
      if (f.nik && m.nik !== f.nik) continue;
      monthBucket.set(m.nik!, (monthBucket.get(m.nik!) ?? 0) + memberMetricQty(metric, t, m, headcount));
    }
    stageBucket.set(monthKey, monthBucket);
  }

  // Spray Man (Approval) -- SAMA perlakuan dgn `buildTopByStage`, dipecah per bulan juga.
  const approvalRows = await prisma.approvalSchedule.findMany({
    where: {
      finishApp: { not: null, gte: from, lte: to },
      ...(f.plant ? { OR: [{ plant: f.plant }, { iuPlant: f.plant }] } : {}),
    },
    select: { orderQty: true, sprayManNik: true, finishApp: true },
  });
  const approvalBucket = new Map<string, Map<string, number>>(); // bulan -> nik -> value
  for (const r of approvalRows) {
    const nik = r.sprayManNik?.trim();
    if (!nik || !r.finishApp) continue;
    if (f.nik && nik !== f.nik) continue;
    const monthKey = trendBucketKey(r.finishApp, "month").slice(0, 7);
    const qty = metric === "order" ? 1 : parseQtyNumber(r.orderQty) ?? 0;
    const monthBucket = approvalBucket.get(monthKey) ?? new Map<string, number>();
    monthBucket.set(nik, (monthBucket.get(nik) ?? 0) + qty);
    approvalBucket.set(monthKey, monthBucket);
  }

  const allNiks = new Set<string>();
  for (const stageBucket of perStage.values()) for (const monthBucket of stageBucket.values()) for (const nik of monthBucket.keys()) allNiks.add(nik);
  for (const monthBucket of approvalBucket.values()) for (const nik of monthBucket.keys()) allNiks.add(nik);

  const employees = allNiks.size
    ? await prisma.masterEmployee.findMany({ where: { employeeId: { in: Array.from(allNiks) } }, select: { employeeId: true, departemen: true } })
    : [];
  const empDept = new Map(employees.map((e) => [e.employeeId, (e.departemen ?? "").trim().toLowerCase()]));
  const wantDept = f.departemen ? f.departemen.trim().toLowerCase() : null;

  function sumMonth(monthBucket: Map<string, number> | undefined): number {
    if (!monthBucket) return 0;
    let total = 0;
    for (const [nik, v] of monthBucket.entries()) {
      if (wantDept && empDept.get(nik) !== wantDept) continue;
      total += v;
    }
    return Math.round(total * 100) / 100;
  }

  const displayOrder: StageKey[] = ["PREMIX", "MILLING", "AFTERMIX", "COLOUR_MATCHING"];
  const stages: MonthlyStageSeries[] = displayOrder.map((stage) => ({
    stage,
    label: STAGE_LABELS[stage],
    values: months.map((mk) => sumMonth(perStage.get(stage)!.get(mk))),
  }));
  stages.push({ stage: "APPROVAL", label: "Spray Man (Approval)", values: months.map((mk) => sumMonth(approvalBucket.get(mk))) });
  stages.push({ stage: "PACKING", label: STAGE_LABELS.PACKING, values: months.map((mk) => sumMonth(perStage.get("PACKING")!.get(mk))) });

  return { months, stages };
}

produktivitasMemberRouter.get(
  "/produktivitas-member/monthly-by-stage",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const filters = {
      departemen: req.query.departemen ? String(req.query.departemen) : null,
      plant: req.query.plant ? String(req.query.plant) : null,
      nik: enforceSelfScope(req, req.query.nik ? String(req.query.nik) : null),
    };
    const metric = parseMetric(req.query.metric);
    const { months, stages } = await buildMonthlyByStage(filters, metric, new Date());
    res.json({ success: true, data: { months, metric, stages } });
  })
);

/** Output 1 member, dipecah per tahap (SEMUA tahap yg pernah dia lakukan,
 * lintas 5 tahap Output di STAGES_FOR_TOP_RANKING + Spray Man/Approval
 * terpisah) -- dipakai popup "klik nama member" di panel Top 5 per Tahap
 * (2026-12-03, instruksi eksplisit user: "muncul popup berapa output anak
 * tersebut disetiap tahapan proses yang pernah dia lakukan"). Ikut filter
 * Dari/Sampai Tanggal & Plant yg SAMA dgn panel Top 5 per Tahap (konsisten
 * dgn panel lain di halaman ini) -- Departemen TIDAK relevan di sini (ini
 * data 1 orang yg SUDAH diketahui, bukan filter "siapa saja yg muncul"). */
export interface MemberStageOutput {
  stage: string;
  label: string;
  output: number;
}

async function buildMemberStageBreakdown(
  nik: string,
  f: { from: Date; to: Date; plant: string | null },
  metric: Metric
): Promise<MemberStageOutput[]> {
  const touches = await fetchStageTouches({ from: f.from, to: f.to, departemen: null, plant: f.plant, section: null, nik });
  const perStage = new Map<StageKey, number>();
  for (const stage of STAGES_FOR_TOP_RANKING) perStage.set(stage, 0);

  for (const t of touches) {
    if (!perStage.has(t.stage)) continue;
    if (metric === "output" && t.actualQtyTotal === null) continue;
    const identified = t.members.filter((m) => m.nik);
    const target = identified.find((m) => m.nik === nik);
    if (!target) continue;
    const headcount = identified.length || 1;
    perStage.set(t.stage, (perStage.get(t.stage) ?? 0) + memberMetricQty(metric, t, target, headcount));
  }

  const approvalRows = await prisma.approvalSchedule.findMany({
    where: {
      sprayManNik: nik,
      finishApp: { not: null, gte: f.from, lte: f.to },
      ...(f.plant ? { OR: [{ plant: f.plant }, { iuPlant: f.plant }] } : {}),
    },
    select: { orderQty: true },
  });
  const approvalOutput =
    metric === "order" ? approvalRows.length : approvalRows.reduce((sum, r) => sum + (parseQtyNumber(r.orderQty) ?? 0), 0);

  // Urutan tampil SAMA dgn buildTopByStage (lihat komentar `displayOrder` di
  // sana) -- Spray Man (Approval) sebelum Packing.
  const displayOrder: StageKey[] = ["PREMIX", "MILLING", "AFTERMIX", "COLOUR_MATCHING"];
  const result: MemberStageOutput[] = displayOrder.map((stage) => ({
    stage,
    label: STAGE_LABELS[stage],
    output: Math.round((perStage.get(stage) ?? 0) * 100) / 100,
  }));
  result.push({ stage: "APPROVAL", label: "Spray Man (Approval)", output: Math.round(approvalOutput * 100) / 100 });
  result.push({ stage: "PACKING", label: STAGE_LABELS.PACKING, output: Math.round((perStage.get("PACKING") ?? 0) * 100) / 100 });
  return result;
}

produktivitasMemberRouter.get(
  "/produktivitas-member/:nik/by-stage",
  requireMenuView("produktivitasMember"),
  asyncRoute(async (req: AuthedRequest, res) => {
    const targetNik = enforceSelfScope(req, req.params.nik) ?? req.params.nik;
    if (targetNik !== req.params.nik && req.auth!.access !== "FULL_ACCESS") {
      throw new HttpError(403, "Akses ditolak. Anda hanya bisa melihat data produktivitas Anda sendiri.");
    }
    const { from, to, fromStr, toStr } = resolveRange(req);
    const plant = req.query.plant ? String(req.query.plant) : null;
    const metric = parseMetric(req.query.metric);
    const emp = await prisma.masterEmployee.findUnique({ where: { employeeId: targetNik }, select: { fullName: true } });
    const stages = await buildMemberStageBreakdown(targetNik, { from, to, plant }, metric);
    res.json({
      success: true,
      data: { from: fromStr, to: toStr, nik: targetNik, fullName: emp?.fullName ?? targetNik, metric, stages },
    });
  })
);
