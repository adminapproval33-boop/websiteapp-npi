import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api/client";
import { useAuth } from "../../auth/AuthContext";
import DataTable, { DataTableColumn } from "../../components/DataTable";
import Modal from "../../components/Modal";

/**
 * Dashboard Produktivitas Member (2026-12-01, instruksi eksplisit user) --
 * KPI per member/operator produksi, harian/mingguan/bulanan. TERPISAH dari
 * "Dashboard Produktivitas" yg sudah ada (itu agregat per IU Plant).
 *
 * SCOPE v1 (dikonfirmasi eksplisit oleh user sebelum dibangun -- lihat
 * komentar lengkap di server/produktivitasMember.routes.ts):
 * - Reject/Rework rate, Utilisasi jam kerja, Downtime per-member: TIDAK ada
 *   datanya sama sekali di sistem -- SENGAJA ditampilkan sbg placeholder
 *   "Data belum tersedia", BUKAN angka 0%/karangan.
 * - Filter Shift: tidak ada field shift di DB -- tidak ditampilkan.
 * - "Output Aktual vs Target": CUMA berlaku utk tahap Milling & Packing (dua
 *   satunya yg benar2 py qty aktual terpisah dari qty rencana) -- tahap lain
 *   tetap ikut dihitung di "Jumlah WO Selesai"/"Cycle Time"/"On-Time", TAPI
 *   TIDAK ikut Output krn "selesai" di situ tidak berarti qty tertentu.
 * - Member biasa (access VIEW/INPUT) HANYA bisa lihat data dirinya sendiri
 *   (dipaksa server-side, lihat `isSelfOnly` di response) -- FULL_ACCESS
 *   bisa lihat & bandingkan semua member.
 */

interface MemberKpiRow {
  nik: string;
  fullName: string;
  departemen: string | null;
  jobPosition: string | null;
  isSpv: boolean;
  isLeader: boolean;
  isInputBy: boolean;
  outputActual: number;
  outputTarget: number;
  pctAchievement: number | null;
  orderCount: number;
  onTimeRate: number | null;
  onTimeEligibleCount: number;
  avgCycleTimeHours: number | null;
  cycleTimeSampleCount: number;
  stagesTouched: string[];
}

interface MemberListResponse {
  from: string | null;
  to: string | null;
  rows: MemberKpiRow[];
  unidentifiedTouchCount: number;
  totalTouchCount: number;
  isSelfOnly: boolean;
}

interface DetailRow {
  stage: string;
  order: string;
  batch: string | null;
  plant: string | null;
  start: string | null;
  finish: string | null;
  cycleTimeHours: number | null;
  onTime: boolean | null;
  targetQty: number | null;
  actualQtyTotal: number | null;
}

interface StageTopMember {
  nik: string;
  fullName: string;
  output: number;
}

interface StageTopResult {
  stage: string;
  label: string;
  top: StageTopMember[];
  bottom: StageTopMember[];
  totalOutput: number;
  avgPerDay: number;
  memberCount: number;
  avgPerMember: number;
}

interface MemberStageOutput {
  stage: string;
  label: string;
  output: number;
}

interface MonthlyStageSeries {
  stage: string;
  label: string;
  values: number[];
}

interface InactiveMember {
  nik: string;
  fullName: string;
  departemen: string | null;
  jobPosition: string | null;
  isSpv: boolean;
  isLeader: boolean;
  isInputBy: boolean;
}

interface AdminOutputRow {
  nik: string;
  fullName: string;
  departemen: string | null;
  totalEntries: number;
  byStage: { stage: string; label: string; count: number }[];
}

interface AdminMonthlySeries {
  nik: string;
  fullName: string;
  values: number[];
}

/** Badge "(S3)"/"(ST1)"/"(Adm)" -- marking member yg PERNAH diinput di
 * kolom SPV, Leader, atau "Input By" di tahap manapun, kapan pun (2026-12-08,
 * instruksi eksplisit user) -- dipakai bareng di kolom Member "Tabel List
 * Output Member" & kolom Nama "Member Tanpa Aktivitas". */
function SpvLeaderBadges({ isSpv, isLeader, isInputBy }: { isSpv: boolean; isLeader: boolean; isInputBy: boolean }) {
  if (!isSpv && !isLeader && !isInputBy) return null;
  return (
    <>
      {isSpv && (
        <span
          title="Pernah diinput sebagai SPV (di tahap manapun)"
          className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-700"
        >
          (S3)
        </span>
      )}
      {isLeader && (
        <span
          title="Pernah diinput sebagai Leader (di tahap manapun)"
          className="rounded-full bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-700"
        >
          (ST1)
        </span>
      )}
      {isInputBy && (
        <span
          title='Pernah muncul sebagai "Input By" (yg submit form, di tahap manapun)'
          className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700"
        >
          (Adm)
        </span>
      )}
    </>
  );
}

const SECTION_OPTIONS = [
  { value: "", label: "Semua Tahap" },
  { value: "PREMIX", label: "Premix" },
  { value: "MILLING", label: "Milling" },
  { value: "AFTERMIX", label: "Aftermix" },
  { value: "COLOUR_MATCHING", label: "Colour Matching" },
  { value: "BONGKARAN", label: "Bongkaran" },
  { value: "PACKING", label: "Packing" },
];

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Default "Dari Tanggal" = 30 hari terakhir (2026-12-01, bugfix laporan
 * nyata user: default lama "awal bulan berjalan" jadi cuma 1 hari--rentang
 * kosong--kalau dibuka TEPAT di tanggal 1, krn "awal bulan" & "hari ini"
 * jatuh di hari yg sama). 30 hari terakhir tidak py masalah ini & tetap
 * masuk akal sbg jendela default utk dashboard produktivitas. */
function defaultFromStr(): string {
  const d = new Date();
  d.setDate(d.getDate() - 29);
  return d.toISOString().slice(0, 10);
}

function NotAvailable({ label }: { label: string }) {
  return (
    <span title={`${label}: data belum tersedia di sistem (lihat catatan di bawah halaman).`} style={{ color: "var(--text-muted)", fontStyle: "italic" }}>
      Belum tersedia
    </span>
  );
}

// ===================== "Top 5 Tertinggi per Tahap" -- tampilan ranking card =====================
// (2026-12-03, instruksi eksplisit user: dibuat menarik spt leaderboard
// ranking card, referensi dribbble.com/shots/20958787 -- medali emas/perak/
// perunggu utk 3 besar, avatar inisial berwarna, & bar proporsional thd
// Output #1 di tahap itu, BUKAN tabel polos spt sebelumnya.)

const STAGE_ICON: Record<string, string> = {
  PREMIX: "🧪",
  MILLING: "⚙️",
  AFTERMIX: "🧴",
  COLOUR_MATCHING: "🎨",
  APPROVAL: "🖌️",
  PACKING: "📦",
};

/** Gradasi warna per peringkat 1-5 -- emas/perak/perunggu utk 3 besar (SAMA
 * konsep medali), abu-abu netral utk peringkat 4 & 5. Dipakai bareng utk
 * badge nomor peringkat & warna bar proporsi di bawahnya, supaya 1 peringkat
 * = 1 warna konsisten di kedua elemen. */
const RANK_STYLE = [
  { badge: "bg-gradient-to-br from-amber-400 to-yellow-500", bar: "bg-gradient-to-r from-amber-400 to-yellow-500" },
  { badge: "bg-gradient-to-br from-slate-300 to-slate-400", bar: "bg-gradient-to-r from-slate-300 to-slate-400" },
  { badge: "bg-gradient-to-br from-orange-300 to-amber-600", bar: "bg-gradient-to-r from-orange-300 to-amber-600" },
  { badge: "bg-slate-300", bar: "bg-slate-300" },
  { badge: "bg-slate-300", bar: "bg-slate-300" },
];

/** Warna avatar inisial -- dirotasi per URUTAN TAMPIL (bukan per peringkat),
 * semata-mata supaya tiap baris kelihatan beda & tidak monoton, TIDAK
 * membawa arti apa pun (beda dari RANK_STYLE yg memang berarti peringkat). */
const AVATAR_COLORS = ["bg-rose-500", "bg-sky-500", "bg-emerald-500", "bg-violet-500", "bg-cyan-600"];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function StageRankingCard({
  stage,
  members,
  rangeDays,
  onSelectMember,
  showMedal,
  metricLabel,
}: {
  stage: StageTopResult;
  members: StageTopMember[];
  rangeDays: number;
  onSelectMember: (nik: string) => void;
  /** Ikon medali (🥇🥈🥉) di badge peringkat avatar -- HANYA utk mode "Top 5
   * Tertinggi" (2026-12-03, instruksi eksplisit user: jangan dikasih medali
   * di "Top 5 Terendah", krn medali semestinya penghargaan). Mode Terendah
   * tetap pakai badge nomor polos spt sebelumnya (TIDAK dihapus). */
  showMedal: boolean;
  /** "Output" atau "Order" -- ikut filter metric global halaman (2026-12-06,
   * instruksi eksplisit user), cuma dipakai utk teks tooltip/label di sini. */
  metricLabel: string;
}) {
  // Math.max(1, ...) (BUKAN `members[0]?.output`) -- harus tetap benar baik
  // utk `top` (descending, terbesar di posisi 0) MAUPUN `bottom` (ascending,
  // terbesar justru di posisi TERAKHIR, 2026-12-03 instruksi eksplisit user:
  // "Top 5 Terendah", tampilan sama dgn Top 5 Tertinggi) -- posisi array
  // TIDAK bisa diasumsikan sama antar keduanya.
  const maxOutput = Math.max(1, ...members.map((m) => m.output));
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-1 flex items-center gap-2">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-rose-50 text-base">{STAGE_ICON[stage.stage] ?? "🏭"}</span>
        <span className="text-sm font-bold text-slate-800">{stage.label}</span>
      </div>
      <p
        className="mb-3 ml-10 mt-0 text-[0.72rem] text-slate-400"
        title={`Total ${metricLabel} tahap ini (semua member, bukan cuma yg ditampilkan di sini) dibagi ${rangeDays} hari -- jumlah hari pada rentang tanggal yang dipilih (Dari Tanggal s/d Sampai Tanggal), BUKAN per 1 hari kalender yang berdiri sendiri. Angka ini terpisah dari bar di bawah (bar = Total selama rentang).`}
      >
        Rata-rata {stage.avgPerDay.toLocaleString("id-ID")} (per {rangeDays} hari)
      </p>
      {members.length === 0 ? (
        <p className="m-0 text-xs text-slate-400">Tidak ada data.</p>
      ) : (
        <div className="flex flex-col gap-3">
          {members.map((m, i) => {
            const rank = RANK_STYLE[i] ?? RANK_STYLE[RANK_STYLE.length - 1];
            const pct = Math.max(6, Math.round((m.output / maxOutput) * 100));
            return (
              <button
                key={m.nik}
                type="button"
                onClick={() => onSelectMember(m.nik)}
                title={`Klik utk lihat ${metricLabel} ${m.fullName} di setiap tahap`}
                className="flex items-center gap-2.5 rounded-lg p-1 text-left transition hover:bg-slate-50"
              >
                <div className="relative h-9 w-9 shrink-0">
                  <div className={`flex h-9 w-9 items-center justify-center rounded-full text-[11px] font-bold text-white ${AVATAR_COLORS[i % AVATAR_COLORS.length]}`}>
                    {initials(m.fullName)}
                  </div>
                  <div
                    className={`absolute -bottom-1 -right-1 flex h-5 w-5 items-center justify-center rounded-full font-bold ring-2 ring-white ${rank.badge} ${
                      i < 3 ? "text-white" : "text-black"
                    } ${showMedal && i < 3 ? "text-xs not-italic" : "text-[9px]"}`}
                  >
                    {showMedal && i < 3 ? ["🥇", "🥈", "🥉"][i] : i + 1}
                  </div>
                </div>
                <div className="flex min-w-0 flex-1 flex-col">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate text-[0.8rem] font-semibold text-slate-700">{m.fullName}</span>
                    <span className="shrink-0 text-[0.78rem] font-bold text-slate-800">{m.output.toLocaleString("id-ID")}</span>
                  </div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                    <div className={`h-full rounded-full ${rank.bar}`} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MemberStageBarChart({ stages }: { stages: MemberStageOutput[] }) {
  const maxOutput = Math.max(1, ...stages.map((s) => s.output));
  return (
    <div className="flex flex-col gap-3">
      {stages.map((s) => {
        const pct = s.output > 0 ? Math.max(4, Math.round((s.output / maxOutput) * 100)) : 0;
        return (
          <div key={s.stage} className="flex items-center gap-3">
            <span className="w-40 shrink-0 text-[0.8rem] font-semibold text-slate-700">
              {STAGE_ICON[s.stage] ?? "🏭"} {s.label}
            </span>
            <div className="h-3 flex-1 overflow-hidden rounded-full bg-slate-100">
              <div className="h-full rounded-full bg-gradient-to-r from-rose-400 to-rose-600" style={{ width: `${pct}%` }} />
            </div>
            <span className="w-20 shrink-0 text-right text-[0.8rem] font-bold text-slate-800">{s.output.toLocaleString("id-ID")}</span>
          </div>
        );
      })}
    </div>
  );
}

/** Grafik batang "Grafik Produktivitas per Tahap" di tab "Ringkasan & Tren"
 * (2026-12-08, instruksi eksplisit user) -- 2 bar per tahap: Total
 * {metricLabel} (skala sendiri vs tahap lain) & Rata-rata/Member (= Total ÷
 * `memberCount`, skala TERPISAH krn satuannya beda, sama prinsip dgn
 * `avgPerDay` yg juga dipisah dari bar Output di `StageRankingCard`).
 * Dipisah dari `MemberStageBarChart` (itu 1 bar per tahap utk 1 member
 * tunggal, ini 2 bar per tahap merangkum SEMUA member). */
function StageProductivityBarChart({ stages, metricLabel }: { stages: StageTopResult[]; metricLabel: string }) {
  const maxTotal = Math.max(1, ...stages.map((s) => s.totalOutput));
  const maxAvg = Math.max(1, ...stages.map((s) => s.avgPerMember));
  return (
    <div className="flex flex-col gap-4">
      {stages.map((s) => {
        const totalPct = s.totalOutput > 0 ? Math.max(4, Math.round((s.totalOutput / maxTotal) * 100)) : 0;
        const avgPct = s.avgPerMember > 0 ? Math.max(4, Math.round((s.avgPerMember / maxAvg) * 100)) : 0;
        return (
          <div key={s.stage} className="rounded-xl border border-slate-200 bg-white p-3">
            <div className="mb-2 text-[0.82rem] font-bold text-slate-700">
              {STAGE_ICON[s.stage] ?? "🏭"} {s.label}{" "}
              <span className="font-normal text-slate-400">({s.memberCount.toLocaleString("id-ID")} member)</span>
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-3">
                <span className="w-32 shrink-0 text-[0.72rem] text-slate-500">Total {metricLabel}</span>
                <div className="h-3 flex-1 overflow-hidden rounded-full bg-slate-100">
                  <div className="h-full rounded-full bg-gradient-to-r from-rose-400 to-rose-600" style={{ width: `${totalPct}%` }} />
                </div>
                <span className="w-24 shrink-0 text-right text-[0.78rem] font-bold text-slate-800">
                  {s.totalOutput.toLocaleString("id-ID")}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-32 shrink-0 text-[0.72rem] text-slate-500">Rata-rata/Member</span>
                <div className="h-3 flex-1 overflow-hidden rounded-full bg-slate-100">
                  <div className="h-full rounded-full bg-gradient-to-r from-sky-400 to-sky-600" style={{ width: `${avgPct}%` }} />
                </div>
                <span className="w-24 shrink-0 text-right text-[0.78rem] font-bold text-slate-800">
                  {s.avgPerMember.toLocaleString("id-ID")}
                </span>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];
function monthLabel(monthKey: string): string {
  const m = Number(monthKey.slice(5, 7));
  return `${MONTH_NAMES[m - 1] ?? monthKey} '${monthKey.slice(2, 4)}`;
}

/** Palet warna per tahap -- dipakai KHUSUS di `MonthlyStageBarChart`
 * (2026-12-08, instruksi eksplisit user) -- SAMA PERSIS warna tiap tahap di
 * kolom "Proses Bar" Production Order Monitoring (`STAGE_COLORS` di
 * ProductionOrderDashboardPage.tsx), bukan palet bebas, supaya identitas
 * warna 1 tahap konsisten di seluruh app. `to` sengaja = `from` (solid,
 * BUKAN gradient 2 warna) krn warna2 ini sudah py identitas tetap (mis.
 * Premix = cyan, Aftermix = biru) -- gradasi ke warna lain akan mengaburkan
 * identitas itu. */
const STAGE_CHART_COLOR: Record<string, { from: string; to: string }> = {
  PREMIX: { from: "#00FFFF", to: "#00FFFF" },
  MILLING: { from: "#008080", to: "#008080" },
  AFTERMIX: { from: "#0000FF", to: "#0000FF" },
  COLOUR_MATCHING: { from: "#000080", to: "#000080" },
  APPROVAL: { from: "#808000", to: "#808000" },
  PACKING: { from: "#00FF00", to: "#00FF00" },
};
const DEFAULT_CHART_COLOR = { from: "#38bdf8", to: "#0284c7" };

/** Grafik batang "perbulan selama 1 tahun" per tahap (2026-12-08, instruksi
 * eksplisit user) -- 1 mini bar-chart per tahap, 12 bar (bulan berjalan +
 * 11 bulan sebelumnya, FIXED, lihat komentar backend `buildMonthlyByStage`),
 * skala dihitung SENDIRI per tahap (bukan dibandingkan lintas tahap) krn
 * magnitude antar tahap bisa jauh beda -- SAMA prinsip skala independen spt
 * `StageRankingCard`/`MemberStageBarChart`.
 *
 * Gaya visual (kartu gelap, gridline + label sumbu-Y, bar gradient warna,
 * bubble nilai, legend kecil) diadopsi dari dribbble.com/shots/4128976
 * "Grouped Bar Chart" atas permintaan eksplisit user. SENGAJA TETAP 6 kartu
 * terpisah (BUKAN digabung jadi 1 chart "grouped" literal dgn 1 skala-Y
 * bersama) -- dikonfirmasi eksplisit user: digabung akan bikin tahap
 * bervolume kecil (mis. Spray Man, puluhan ribu) nyaris tak kelihatan di
 * samping tahap bervolume besar (mis. Aftermix, ratusan ribu). Krn tiap
 * kartu di sini cuma 1 seri (beda dari referensi yg beneran multi-seri),
 * legend-nya cuma 1 item (nama metric), bukan daftar beberapa seri. */
function MonthlyStageBarChart({ months, stage, metricLabel }: { months: string[]; stage: MonthlyStageSeries; metricLabel: string }) {
  const max = Math.max(1, ...stage.values);
  const color = STAGE_CHART_COLOR[stage.stage] ?? DEFAULT_CHART_COLOR;
  const chartHeight = 210;
  const ticks = [max, max / 2, 0];
  const fmtTick = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 0 });
  return (
    <div className="rounded-2xl p-4" style={{ background: "linear-gradient(180deg, #1c1a3e, #121130)" }}>
      <div className="mb-1 text-base font-bold text-white">
        {STAGE_ICON[stage.stage] ?? "🏭"} {stage.label}
      </div>
      <div className="mb-4 h-[3px] w-10 rounded-full" style={{ background: `linear-gradient(90deg, ${color.from}, ${color.to})` }} />
      <div className="flex gap-2">
        <div className="flex shrink-0 flex-col justify-between text-right text-[9px] font-semibold text-white/40" style={{ height: chartHeight, width: 34 }}>
          {ticks.map((t, i) => (
            <span key={i}>{fmtTick(t)}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative">
            <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-col justify-between" style={{ height: chartHeight }}>
              {ticks.map((_, i) => (
                <div key={i} className="h-px w-full bg-white/10" />
              ))}
            </div>
            <div className="relative flex items-end gap-1.5" style={{ height: chartHeight }}>
              {months.map((mk, i) => {
                const v = stage.values[i] ?? 0;
                const pct = v > 0 ? Math.max(3, Math.round((v / max) * 100)) : 0;
                return (
                  <div
                    key={mk}
                    className="flex min-w-0 flex-1 flex-col items-center justify-end gap-1"
                    style={{ height: "100%" }}
                    title={`${monthLabel(mk)}: ${v.toLocaleString("id-ID")} ${metricLabel}`}
                  >
                    {v > 0 && (
                      <span className="whitespace-nowrap rounded-full bg-white px-1.5 py-0.5 text-[9px] font-bold text-slate-800 shadow">
                        {v.toLocaleString("id-ID", { maximumFractionDigits: 0 })}
                      </span>
                    )}
                    <div
                      className="w-full max-w-[22px] rounded-t-md"
                      style={{ height: `${pct}%`, background: `linear-gradient(180deg, ${color.from}, ${color.to})` }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
          <div className="mt-1.5 flex gap-1.5">
            {months.map((mk) => (
              <span key={mk} className="min-w-0 flex-1 whitespace-nowrap text-center text-[9px] font-semibold text-white/70">
                {monthLabel(mk)}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[10px] text-white/60">
        <span className="h-2 w-2 rounded-full" style={{ background: color.to }} />
        {metricLabel}
      </div>
    </div>
  );
}

/** Grafik batang "Tren Output Kerja Admin" perbulan (2026-12-08, instruksi
 * eksplisit user) -- SAMA gaya visual dgn `MonthlyStageBarChart` (kartu
 * gelap, gridline, bubble nilai), tapi 1 kartu per ADMIN (bukan per tahap) &
 * warna SATU jenis saja (tidak py pemetaan warna resmi spt Proses Bar). */
/** Medali 🥇🥈🥉 utk 3 peringkat teratas (2026-12-08, instruksi eksplisit
 * user) -- `rank` 0-indexed, SESUAI urutan tampil array `admins` dari
 * backend (sudah diurutkan descending by total 12 bulan, lihat
 * `buildAdminOutputMonthly`), jadi index array = peringkat apa adanya,
 * tidak perlu dihitung ulang di sini. */
const ADMIN_RANK_MEDAL = ["🥇", "🥈", "🥉"];

function AdminMonthlyBarChart({ months, admin, rank }: { months: string[]; admin: AdminMonthlySeries; rank: number }) {
  const max = Math.max(1, ...admin.values);
  const total = admin.values.reduce((sum, v) => sum + v, 0);
  const color = { from: "#a78bfa", to: "#6d28d9" };
  const chartHeight = 210;
  const ticks = [max, max / 2, 0];
  const fmtTick = (n: number) => n.toLocaleString("id-ID", { maximumFractionDigits: 0 });
  const icon = ADMIN_RANK_MEDAL[rank] ?? "🧑‍💼";
  return (
    <div className="rounded-2xl p-4" style={{ background: "linear-gradient(180deg, #1c1a3e, #121130)" }}>
      <div className="mb-1 flex items-center justify-between gap-2 text-base font-bold text-white">
        <span className="truncate">
          <span className={rank < 3 ? "not-italic" : ""}>{icon}</span> {admin.fullName}
        </span>
        <span
          title="Total entri diinput selama 12 bulan terakhir"
          className="shrink-0 whitespace-nowrap rounded-full bg-violet-500/20 px-2 py-0.5 text-sm font-bold text-violet-200"
        >
          {total.toLocaleString("id-ID")}
        </span>
      </div>
      <div className="mb-4 h-[3px] w-10 rounded-full" style={{ background: `linear-gradient(90deg, ${color.from}, ${color.to})` }} />
      <div className="flex gap-2">
        <div className="flex shrink-0 flex-col justify-between text-right text-[9px] font-semibold text-white/40" style={{ height: chartHeight, width: 34 }}>
          {ticks.map((t, i) => (
            <span key={i}>{fmtTick(t)}</span>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="relative">
            <div className="pointer-events-none absolute inset-x-0 top-0 flex flex-col justify-between" style={{ height: chartHeight }}>
              {ticks.map((_, i) => (
                <div key={i} className="h-px w-full bg-white/10" />
              ))}
            </div>
            <div className="relative flex items-end gap-1.5" style={{ height: chartHeight }}>
              {months.map((mk, i) => {
                const v = admin.values[i] ?? 0;
                const pct = v > 0 ? Math.max(3, Math.round((v / max) * 100)) : 0;
                return (
                  <div
                    key={mk}
                    className="flex min-w-0 flex-1 flex-col items-center justify-end gap-1"
                    style={{ height: "100%" }}
                    title={`${monthLabel(mk)}: ${v.toLocaleString("id-ID")} entri`}
                  >
                    {v > 0 && (
                      <span className="whitespace-nowrap rounded-full bg-white px-1.5 py-0.5 text-[9px] font-bold text-slate-800 shadow">
                        {v.toLocaleString("id-ID", { maximumFractionDigits: 0 })}
                      </span>
                    )}
                    <div
                      className="w-full max-w-[22px] rounded-t-md"
                      style={{ height: `${pct}%`, background: `linear-gradient(180deg, ${color.from}, ${color.to})` }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
          <div className="mt-1.5 flex gap-1.5">
            {months.map((mk) => (
              <span key={mk} className="min-w-0 flex-1 whitespace-nowrap text-center text-[9px] font-semibold text-white/70">
                {monthLabel(mk)}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[10px] text-white/60">
        <span className="h-2 w-2 rounded-full" style={{ background: color.to }} />
        Jumlah Entri Diinput
      </div>
    </div>
  );
}

export default function ProduktivitasMemberDashboardPage() {
  const { user } = useAuth();
  const isFullAccess = user?.access === "FULL_ACCESS";

  const [from, setFrom] = useState(defaultFromStr());
  const [to, setTo] = useState(todayStr());
  const [departemen, setDepartemen] = useState("");
  const [plant, setPlant] = useState("");
  const [section, setSection] = useState("");
  const [drillDownNik, setDrillDownNik] = useState<string | null>(null);
  // Popup "Riwayat Produktivitas" dibuka dari panel "Member Tanpa Aktivitas"
  // (2026-12-06, instruksi eksplisit user: tampilan SAMA spt klik nama di
  // "Tabel List Output Member") -- BEDA-nya, member di panel itu MEMANG
  // tidak py aktivitas pada rentang Dari/Sampai Tanggal yg difilter (itu
  // sebabnya dia muncul di situ), jadi kalau popup-nya tetap dibatasi rentang
  // yg sama akan SELALU kosong (tidak berguna). `drillDownAllTime` = true
  // utk kasus ini -- detailQuery di bawah lewati batas "Dari Tanggal" sama
  // sekali (tampilkan SELURUH riwayat member itu sampai hari ini), supaya
  // "semua data yang pernah dikerjakan" beneran kelihatan.
  const [drillDownAllTime, setDrillDownAllTime] = useState(false);
  // Popup "Output per Tahap" per member (2026-12-03, instruksi eksplisit
  // user: klik nama/ikon member di kartu Top 5 per Tahap -> tampilkan bar
  // output member itu di SEMUA tahap yg pernah dia lakukan) -- TERPISAH dari
  // `drillDownNik` (itu modal lama, daftar WO satu-per-satu dari tabel
  // Ranking utama; ini modal baru, ringkasan per-tahap dari kartu Top 5).
  const [stageBreakdownNik, setStageBreakdownNik] = useState<string | null>(null);
  // Toggle "Top 5 Tertinggi per Tahap" / "Top 5 Terendah per Tahap" (2026-12-03,
  // instruksi eksplisit user: gabung jadi 1 panel + tombol, BUKAN 2 panel
  // terpisah yg selalu tampil bareng spt sebelumnya).
  const [stageRankMode, setStageRankMode] = useState<"top" | "bottom">("top");
  // Filter "berdasarkan Output KG/Ltr atau per Order" (2026-12-06, instruksi
  // eksplisit user: berlaku ke SEMUA panel di halaman ini -- urutan default
  // tabel, ranking Top 5 per Tahap, popup Output/Order per Tahap, & Grafik
  // Tren) -- dikirim ke backend sbg query param `metric`.
  const [metric, setMetric] = useState<"output" | "order">("output");
  const metricLabel = metric === "output" ? "Output KG/Ltr" : "Order";
  // Tab baru "Ringkasan & Tren" (2026-12-08, instruksi eksplisit user) --
  // pisah dari tab tabel/ranking yg sudah ada, SAMA pola toggle button spt
  // "Top 5 Tertinggi/Terendah" di bawah. Filter Dari/Sampai Tanggal,
  // Departemen, Plant, Tahap/Line, & "Tampilkan Berdasarkan" di atas tetap
  // dipakai bareng oleh KEDUA tab (tidak di-reset saat ganti tab).
  const [activeTab, setActiveTab] = useState<"tabel" | "ringkasan">("ringkasan");

  const params = useMemo(() => {
    const p = new URLSearchParams();
    p.set("from", from);
    p.set("to", to);
    if (departemen) p.set("departemen", departemen);
    if (plant) p.set("plant", plant);
    if (section) p.set("section", section);
    return p;
  }, [from, to, departemen, plant, section]);

  const listQuery = useQuery({
    queryKey: ["produktivitas-member", params.toString()],
    queryFn: () => api.get<{ success: boolean; data: MemberListResponse }>(`/dashboard/produktivitas-member?${params.toString()}`).then((r) => r.data),
  });

  const rows = listQuery.data?.rows ?? [];
  const isSelfOnly = listQuery.data?.isSelfOnly ?? !isFullAccess;

  // "Member Tanpa Aktivitas" (2026-12-06, instruksi eksplisit user: compare
  // semua karyawan Master Data > Data Karyawan dgn yg tercatat aktif di
  // halaman ini) -- SELALU Departemen "Production" (instruksi eksplisit user
  // berikutnya: "cukup tampilkan member Departemen Production saja", BUKAN
  // ikut filter Departemen bebas di atas) -- Dari/Sampai Tanggal, Tahap/Line
  // Produksi, & Plant tetap ikut filter yg sama dgn tabel Ranking utama.
  // Khusus Full Access (lihat komentar backend) -- query di-skip total utk
  // akun biasa.
  const inactiveParams = useMemo(() => {
    const p = new URLSearchParams();
    p.set("from", from);
    p.set("to", to);
    p.set("departemen", "Production");
    if (plant) p.set("plant", plant);
    if (section) p.set("section", section);
    return p;
  }, [from, to, plant, section]);

  const inactiveQuery = useQuery({
    queryKey: ["produktivitas-member-inactive", inactiveParams.toString()],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { departemen: string | null; count: number; employees: InactiveMember[] } }>(
          `/dashboard/produktivitas-member/inactive?${inactiveParams.toString()}`
        )
        .then((r) => r.data),
    enabled: isFullAccess,
  });

  // "Output Kerja Admin" (2026-12-08, instruksi eksplisit user) -- BEDA dari
  // tabel Ranking Member di atas (itu ngitung Output KG/Ltr/Order HASIL
  // PRODUKSI), panel ini ngitung AKTIVITAS ADMINISTRATIF: berapa kali tiap
  // NIK pernah jadi "Input By" (yg submit form). Ranking total-nya ikut
  // filter Dari/Sampai Tanggal & Departemen/Plant yg SAMA dgn tabel Ranking
  // Member (filter Tahap/Line Produksi TIDAK berlaku krn panel ini memang
  // merangkum SEMUA sumber sekaligus) -- khusus Full Access, SAMA spt panel
  // "Member Tanpa Aktivitas".
  const adminOutputParams = useMemo(() => {
    const p = new URLSearchParams();
    p.set("from", from);
    p.set("to", to);
    if (departemen) p.set("departemen", departemen);
    if (plant) p.set("plant", plant);
    return p;
  }, [from, to, departemen, plant]);

  const adminOutputQuery = useQuery({
    queryKey: ["produktivitas-member-admin-output", adminOutputParams.toString()],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { rows: AdminOutputRow[] } }>(`/dashboard/produktivitas-member/admin-output?${adminOutputParams.toString()}`)
        .then((r) => r.data),
    enabled: isFullAccess,
  });

  // Tren bulanan "Output Kerja Admin" -- jendela waktu FIXED 12 bulan
  // terakhir (SAMA pola dgn "Tren Output Bulanan" per tahap), TIDAK ikut
  // filter Dari/Sampai Tanggal, tapi tetap ikut Departemen/Plant.
  const adminOutputMonthlyParams = useMemo(() => {
    const p = new URLSearchParams();
    if (departemen) p.set("departemen", departemen);
    if (plant) p.set("plant", plant);
    return p;
  }, [departemen, plant]);

  const adminOutputMonthlyQuery = useQuery({
    queryKey: ["produktivitas-member-admin-output-monthly", adminOutputMonthlyParams.toString()],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { months: string[]; admins: AdminMonthlySeries[] } }>(
          `/dashboard/produktivitas-member/admin-output/monthly?${adminOutputMonthlyParams.toString()}`
        )
        .then((r) => r.data),
    enabled: isFullAccess,
  });

  // Urutan tabel ikut filter "berdasarkan Output KG/Ltr atau per Order"
  // (2026-12-06, instruksi eksplisit user) -- menu "Urutkan berdasarkan"
  // manual sendiri sudah dihapus (2026-12-03), jadi urutannya sepenuhnya
  // mengikuti metric global halaman ini.
  const sortedRows = useMemo(
    () => [...rows].sort((a, b) => (metric === "order" ? b.orderCount - a.orderCount : b.outputActual - a.outputActual)),
    [rows, metric]
  );

  const summary = useMemo(() => {
    if (rows.length === 0) return null;
    const sum = (f: (r: MemberKpiRow) => number) => rows.reduce((acc, r) => acc + f(r), 0);
    return {
      totalOutputActual: sum((r) => r.outputActual),
      totalOrderCount: sum((r) => r.orderCount),
      memberCount: rows.length,
    };
  }, [rows]);

  // Ikut gabungkan nama dari `inactiveQuery` juga (2026-12-06, instruksi
  // eksplisit user: klik nama di panel "Member Tanpa Aktivitas" jg buka popup
  // ini) -- member di panel itu TIDAK ADA di `rows` (itulah sebabnya dia
  // dianggap "tanpa aktivitas"), jadi tanpa ini judul popup-nya cuma
  // nampilin NIK polos, bukan nama aslinya.
  const nikToName = useMemo(() => {
    const map = new Map(rows.map((r) => [r.nik, r.fullName]));
    for (const e of inactiveQuery.data?.employees ?? []) if (!map.has(e.nik)) map.set(e.nik, e.fullName);
    return map;
  }, [rows, inactiveQuery.data]);

  // "Top 5 Tertinggi per Tahap" (2026-12-03, instruksi eksplisit user,
  // menggantikan Heatmap) -- SENGAJA pakai filter sendiri TANPA `section`
  // (panel ini justru tujuannya memecah SEMUA tahap sekaligus), tapi tetap
  // ikut Dari/Sampai Tanggal, Departemen, & Plant spt panel lain di halaman
  // ini. "Spray Man (Approval)" TERPISAH dari tabel Ranking utama di atas
  // (dikonfirmasi eksplisit user: tidak ikut menambah Output KG/Ltr/Tahap
  // Disentuh member manapun, cuma tampil di panel ini).
  const topByStageParams = useMemo(() => {
    const p = new URLSearchParams();
    p.set("from", from);
    p.set("to", to);
    p.set("metric", metric);
    if (departemen) p.set("departemen", departemen);
    if (plant) p.set("plant", plant);
    return p;
  }, [from, to, departemen, plant, metric]);

  const topByStageQuery = useQuery({
    queryKey: ["produktivitas-member-top-by-stage", topByStageParams.toString()],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { rangeDays: number; stages: StageTopResult[] } }>(
          `/dashboard/produktivitas-member/top-by-stage?${topByStageParams.toString()}`
        )
        .then((r) => r.data),
  });

  // "Grafik Produktivitas per Tahap" perbulan selama 1 tahun (2026-12-08,
  // instruksi eksplisit user) -- SENGAJA tidak ikut param `from`/`to` (beda
  // dari `topByStageParams` di atas) krn backend `buildMonthlyByStage` sudah
  // FIXED 12 bulan terakhir sendiri (lihat komentar di sana) -- tetap ikut
  // Departemen/Plant/metric & self-scope, SAMA spt panel Top 5 per Tahap.
  const monthlyByStageParams = useMemo(() => {
    const p = new URLSearchParams();
    p.set("metric", metric);
    if (departemen) p.set("departemen", departemen);
    if (plant) p.set("plant", plant);
    return p;
  }, [departemen, plant, metric]);

  const monthlyByStageQuery = useQuery({
    queryKey: ["produktivitas-member-monthly-by-stage", monthlyByStageParams.toString()],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { months: string[]; stages: MonthlyStageSeries[] } }>(
          `/dashboard/produktivitas-member/monthly-by-stage?${monthlyByStageParams.toString()}`
        )
        .then((r) => r.data),
  });

  // Status "Top 5 Tertinggi per Tahap" per NIK (2026-12-03, instruksi eksplisit
  // user: kolom Member di tabel utama & popup Riwayat Produktivitas SAMA2
  // menampilkan ini) -- cek langsung ke `stage.top` (BUKAN `bottom`, SELALU
  // "Tertinggi" terlepas dari toggle `stageRankMode` yg aktif di panel Top 5,
  // krn data top & bottom sama2 selalu ada di 1 response query yg sama),
  // catat index-nya per tahap (dasar medali sesuai urutan di bawah) -- 1 NIK
  // bisa punya >1 hit kalau dia Top 5 di beberapa tahap sekaligus.
  const topStatusByNik = useMemo(() => {
    const map = new Map<string, { label: string; rank: number }[]>();
    for (const s of topByStageQuery.data?.stages ?? []) {
      s.top.forEach((m, idx) => {
        const list = map.get(m.nik) ?? [];
        list.push({ label: s.label, rank: idx });
        map.set(m.nik, list);
      });
    }
    return map;
  }, [topByStageQuery.data]);

  const drillDownTopStatus = useMemo(() => (drillDownNik ? topStatusByNik.get(drillDownNik) ?? [] : []), [drillDownNik, topStatusByNik]);

  // Popup "Output per Tahap" 1 member -- ikut Dari/Sampai Tanggal & Plant yg
  // SAMA dgn kartu Top 5 per Tahap (BUKAN Departemen, lihat komentar backend
  // `buildMemberStageBreakdown`: tidak relevan utk data 1 orang yg sudah
  // diketahui).
  const stageBreakdownQuery = useQuery({
    queryKey: ["produktivitas-member-stage-breakdown", stageBreakdownNik, from, to, plant, metric],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { fullName: string; stages: MemberStageOutput[] } }>(
          `/dashboard/produktivitas-member/${stageBreakdownNik}/by-stage?from=${from}&to=${to}&metric=${metric}${
            plant ? `&plant=${encodeURIComponent(plant)}` : ""
          }`
        )
        .then((r) => r.data),
    enabled: !!stageBreakdownNik,
  });

  const detailQuery = useQuery({
    queryKey: ["produktivitas-member-detail", drillDownNik, from, to, drillDownAllTime],
    queryFn: () => {
      // `from` SENGAJA tidak dikirim sama sekali kalau `drillDownAllTime` --
      // resolveRange di backend otomatis mundur ke epoch (1970) begitu `from`
      // tidak diisi tapi `to` diisi, SAMA PERSIS efeknya dgn "seluruh riwayat
      // sampai hari ini" tanpa perlu endpoint/param baru.
      const qs = drillDownAllTime ? `to=${todayStr()}` : `from=${from}&to=${to}`;
      return api
        .get<{ success: boolean; data: { rows: DetailRow[] } }>(`/dashboard/produktivitas-member/${drillDownNik}/detail?${qs}`)
        .then((r) => r.data);
    },
    enabled: !!drillDownNik,
  });

  const columns: DataTableColumn<MemberKpiRow>[] = [
    {
      key: "fullName",
      label: "Member",
      render: (r) => {
        const hits = topStatusByNik.get(r.nik) ?? [];
        return (
          // "className=btn-link" SEBELUMNYA dipakai tapi class itu TIDAK PERNAH
          // ada di CSS app ini (2026-12-02, bugfix laporan nyata user: kolom
          // Member kelihatan spt teks polos, tidak kelihatan bisa diklik) --
          // diganti ke pola <span> cursor:pointer+underline yg SAMA PERSIS
          // dipakai kolom Start/Finish/Remark klikable di
          // ProductionOrderDashboardPage.tsx, supaya konsisten se-app. Badge
          // "Medali + Tahap" (2026-12-03, instruksi eksplisit user: ganti dari
          // ikon bintang polos -- format "Nama Member + Medali (Tahap
          // Prosesnya)", SAMA PERSIS badge yg dipakai popup Riwayat
          // Produktivitas, lihat `drillDownTopStatus`/`topStatusByNik`) -- kalau
          // member ini TIDAK masuk Top 5 Tertinggi di tahap manapun, tidak ada
          // badge sama sekali (nama polos).
          <span
            onClick={() => {
              setDrillDownAllTime(false);
              setDrillDownNik(r.nik);
            }}
            title="Klik utk lihat riwayat produktivitas member ini"
            className="inline-flex flex-wrap cursor-pointer items-center gap-1.5"
          >
            <span style={{ textDecoration: "underline" }}>{r.fullName}</span>
            <SpvLeaderBadges isSpv={r.isSpv} isLeader={r.isLeader} isInputBy={r.isInputBy} />
            {hits.map((hit) => {
              const rank = RANK_STYLE[hit.rank] ?? RANK_STYLE[RANK_STYLE.length - 1];
              return (
                <span
                  key={hit.label}
                  className={`inline-flex items-center gap-1 rounded-full py-1 pl-1 pr-1.5 font-bold text-black ${rank.badge}`}
                >
                  <span className={`not-italic leading-none ${hit.rank < 3 ? "text-2xl" : "text-[10px]"}`}>
                    {hit.rank < 3 ? ["🥇", "🥈", "🥉"][hit.rank] : `#${hit.rank + 1}`}
                  </span>
                  <span className="text-[10px] italic">({hit.label})</span>
                </span>
              );
            })}
          </span>
        );
      },
      csvValue: (r) => r.fullName,
    },
    { key: "nik", label: "NIK", render: (r) => r.nik, csvValue: (r) => r.nik },
    // Kolom "Output KG/Ltr" & "Order" SALING TUKAR sesuai filter "Tampilkan
    // Berdasarkan" (2026-12-06, instruksi eksplisit user) -- cuma SATU yg
    // tampil di tabel ini kapan pun, BUKAN berdua sekaligus spt sebelumnya.
    ...(metric === "output"
      ? [
          {
            key: "outputActual",
            label: "Output KG/Ltr",
            headerTooltip:
              "Qty aktual yang tercatat di tahap Milling (qtyAct) dan Packing (qty/pcs per member). Khusus Colour Matching, " +
              "diambil dari kolom Order Qty (tahap ini tidak punya kolom qty aktual sendiri, jadi Order Qty dipakai apa adanya, " +
              "dibagi rata sejumlah member). Khusus Premix & Aftermix, diambil dari kolom Qty/Man (Liter) -- kolom ini SUDAH " +
              "berarti qty per orang (mis. Order dikerjakan 3 orang, Qty/Man 66,67 kg = masing-masing dapat 66,67 kg, tidak " +
              "dibagi lagi). Bongkaran tidak punya qty aktual yang terpisah dari rencana sama sekali -- \"Finish\" di tahap itu " +
              "cuma berarti prosesnya selesai, bukan berarti qty tertentu tercapai -- jadi tidak ikut dijumlah di sini.",
            render: (r: MemberKpiRow) => r.outputActual.toLocaleString("id-ID"),
            csvValue: (r: MemberKpiRow) => r.outputActual,
          },
        ]
      : [
          {
            key: "orderCount",
            label: "Order",
            headerTooltip:
              "Jumlah Order yang diproses member ini, dihitung lintas SEMUA tahap (Premix, Milling, Aftermix, Colour Matching, " +
              "Bongkaran, Packing) dalam rentang tanggal yang dipilih -- kolom Finish harus terisi. Order yang dikerjakan " +
              "RAME-RAME dibagi rata jumlah member yang mengerjakan (mis. 1 Order dikerjakan 4 orang = masing-masing dapat " +
              "0,25), jadi angkanya bisa pecahan. 1 Order yang disentuh di beberapa tahap/baris (mis. Milling lalu Packing) " +
              "menyumbang fraksinya sendiri-sendiri di tiap tahap, dijumlah -- bisa lebih dari 1 kalau Order yang sama " +
              "dikerjakan di banyak tahap.",
            render: (r: MemberKpiRow) => r.orderCount.toLocaleString("id-ID", { maximumFractionDigits: 2 }),
            csvValue: (r: MemberKpiRow) => r.orderCount,
          },
        ]),
    {
      key: "stagesTouched",
      label: "Tahap Disentuh",
      headerTooltip:
        "Daftar tahap produksi (Premix/Milling/Aftermix/Colour Matching/Bongkaran/Packing) yang pernah mencatat nama member " +
        "ini (dengan NIK yang valid) pada rentang tanggal yang dipilih.",
      render: (r) => r.stagesTouched.join(", "),
      csvValue: (r) => r.stagesTouched.join(", "),
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="panel">
        <div className="panel-header">🔍 Dashboard Produktivitas Member</div>
        <div className="panel-body">
          {isSelfOnly && (
            <p style={{ fontSize: "0.82rem", color: "var(--text-muted)", marginTop: 0 }}>
              Anda melihat data produktivitas <strong>diri Anda sendiri</strong> saja. Akses "lihat semua member" & filter
              Departemen/Plant/Member khusus untuk akun Full Access.
            </p>
          )}
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end" }}>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Dari Tanggal</label>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Sampai Tanggal</label>
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Tahap/Line Produksi</label>
              <select value={section} onChange={(e) => setSection(e.target.value)}>
                {SECTION_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field" style={{ marginBottom: 0 }}>
              <label>Tampilkan Berdasarkan</label>
              <select value={metric} onChange={(e) => setMetric(e.target.value as "output" | "order")}>
                <option value="output">Output KG/Ltr</option>
                <option value="order">Order</option>
              </select>
            </div>
            {isFullAccess && (
              <>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>Departemen</label>
                  <input value={departemen} onChange={(e) => setDepartemen(e.target.value)} placeholder="mis. Produksi" />
                </div>
                <div className="field" style={{ marginBottom: 0 }}>
                  <label>Plant / IU Plant</label>
                  <input value={plant} onChange={(e) => setPlant(e.target.value)} placeholder="mis. 1101 / IU Plant 1" />
                </div>
              </>
            )}
            <button className="btn btn-outline" type="button" onClick={() => window.print()}>
              🖨 Cetak / Simpan PDF
            </button>
          </div>
          <p style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: 10, marginBottom: 0 }}>
            Catatan: tidak ada field <strong>Shift</strong> di database saat ini, jadi filter Shift belum bisa ditampilkan. Filter
            "Line Produksi" di atas memakai Tahap Proses (Premix/Milling/dst) sebagai proxy, bukan entitas Line Produksi resmi
            yang terpisah. Filter <strong>"Tampilkan Berdasarkan"</strong> mengubah dasar perhitungan di SELURUH halaman ini
            (urutan Tabel List Output Member, ranking Top 5 per Tahap, popup Output/Order per Tahap, & Grafik Tren) antara
            Output KG/Ltr atau Order.
          </p>
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className={`btn ${activeTab === "ringkasan" ? "" : "btn-outline"}`} onClick={() => setActiveTab("ringkasan")}>
          📊 Ringkasan & Tren
        </button>
        <button type="button" className={`btn ${activeTab === "tabel" ? "" : "btn-outline"}`} onClick={() => setActiveTab("tabel")}>
          📋 Tabel All Member & Ranking
        </button>
      </div>

      {activeTab === "ringkasan" && summary &&
        (() => {
          const outputCard = (
            <KpiCard
              key="output"
              label={`Total Output KG/Ltr${isSelfOnly ? "" : ` (${summary.memberCount} member)`}`}
              value={summary.totalOutputActual.toLocaleString("id-ID")}
              icon="📦"
            />
          );
          const orderCard = (
            <KpiCard
              key="order"
              label="Total Order"
              value={summary.totalOrderCount.toLocaleString("id-ID", { maximumFractionDigits: 2 })}
              icon="🧾"
            />
          );
          // Kartu metric yg lagi AKTIF ("Tampilkan Berdasarkan") tampil duluan
          // (2026-12-06, instruksi eksplisit user: filter ini berlaku ke
          // SELURUH halaman) -- kedua kartu tetap sama2 ada, cuma urutannya
          // yg ikut berganti.
          return (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
              {metric === "order" ? [orderCard, outputCard] : [outputCard, orderCard]}
            </div>
          );
        })()}

      {activeTab === "tabel" && (
      <>
      <div className="panel">
        <div className="panel-header">📋 Tabel List Output Member{listQuery.data ? ` (${rows.length})` : ""}</div>
        <div className="panel-body">
          {listQuery.isLoading ? (
            <p>Memuat...</p>
          ) : (
            <DataTable
              rowKey={(r: MemberKpiRow) => r.nik}
              exportFileName="produktivitas-member"
              storageKey="produktivitas-member"
              rows={sortedRows}
              freezeFirstColumn
              columns={columns}
            />
          )}
          {listQuery.data && listQuery.data.unidentifiedTouchCount > 0 && (
            <p style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: 8 }}>
              {listQuery.data.unidentifiedTouchCount} dari {listQuery.data.totalTouchCount} baris proses pada rentang ini punya
              data Member tanpa NIK (data lama) -- dikeluarkan dari ranking di atas supaya tidak salah atribusi.
            </p>
          )}
        </div>
      </div>

      {isFullAccess && (
        <div className="panel">
          <div className="panel-header">
            📋 Output Kerja Admin{adminOutputQuery.data ? ` (${adminOutputQuery.data.rows.length})` : ""}
          </div>
          <div className="panel-body">
            <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
              Jumlah baris/form yang pernah diinput ("Input By") tiap orang, lintas SEMUA tahap sekaligus Input Manual
              Produksi -- BEDA dari tabel Ranking Member di atas (itu ngitung Output KG/Ltr/Order HASIL PRODUKSI, ini
              ngitung AKTIVITAS ADMINISTRATIF/input data). Ikut filter Dari/Sampai Tanggal & Departemen/Plant yang sama
              (berdasarkan kapan baris itu disimpan, bukan kapan Order-nya selesai) -- filter Tahap/Line Produksi tidak
              berlaku di sini.
            </p>
            {adminOutputQuery.isLoading ? (
              <p>Memuat...</p>
            ) : (
              <DataTable
                rowKey={(r: AdminOutputRow) => r.nik}
                exportFileName="produktivitas-member-admin-output"
                storageKey="produktivitas-member-admin-output"
                rows={adminOutputQuery.data?.rows ?? []}
                freezeFirstColumn
                columns={[
                  { key: "fullName", label: "Admin", render: (r) => r.fullName, csvValue: (r) => r.fullName },
                  { key: "nik", label: "NIK", render: (r) => r.nik, csvValue: (r) => r.nik },
                  {
                    key: "totalEntries",
                    label: "Total Entri",
                    render: (r) => r.totalEntries.toLocaleString("id-ID"),
                    csvValue: (r) => r.totalEntries,
                  },
                  {
                    key: "byStage",
                    label: "Breakdown per Tahap",
                    render: (r) => (
                      <div className="flex flex-wrap gap-1">
                        {r.byStage.map((s) => (
                          <span
                            key={s.stage}
                            className="whitespace-nowrap rounded-full bg-violet-100 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700"
                          >
                            {s.label} ({s.count})
                          </span>
                        ))}
                      </div>
                    ),
                    csvValue: (r) => r.byStage.map((s) => `${s.label} (${s.count})`).join("; "),
                  },
                ]}
              />
            )}
          </div>
        </div>
      )}

      {isFullAccess && (
        <div className="panel">
          <div className="panel-header">
            🕵️ Member Departemen "Production" Tanpa Aktivitas{inactiveQuery.data ? ` (${inactiveQuery.data.count})` : ""}
          </div>
          <div className="panel-body">
            <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
              Membandingkan SEMUA karyawan Departemen "Production" di Master Data &gt; Data Karyawan dengan yang tercatat
              aktif di tabel "Tabel List Output Member" di atas, pada rentang tanggal & filter yang sama (Dari/Sampai
              Tanggal, Tahap/Line Produksi, Plant) -- SELALU Departemen "Production" di sini, tidak ikut filter Departemen
              bebas di atas. Daftar di bawah = karyawan yang TIDAK tercatat sama sekali (bukan "0 Output", tapi memang
              tidak ada baris proses apa pun) pada rentang & filter ini.
            </p>
            {inactiveQuery.isLoading ? (
              <p>Memuat...</p>
            ) : (
              <DataTable
                rowKey={(r: InactiveMember) => r.nik}
                exportFileName="produktivitas-member-tanpa-aktivitas"
                storageKey="produktivitas-member-inactive"
                rows={inactiveQuery.data?.employees ?? []}
                freezeFirstColumn
                columns={[
                  {
                    key: "fullName",
                    label: "Nama",
                    // Klik nama -> popup "Riwayat Produktivitas" SAMA PERSIS spt di
                    // "Tabel List Output Member" (2026-12-06, instruksi eksplisit
                    // user) -- `drillDownAllTime=true` krn member di tabel ini
                    // MEMANG tidak py aktivitas pada rentang yg difilter (itu
                    // sebabnya dia muncul di sini), jadi tampilkan SELURUH riwayat
                    // dia, bukan dibatasi rentang yg pasti kosong.
                    render: (r) => (
                      <span
                        onClick={() => {
                          setDrillDownAllTime(true);
                          setDrillDownNik(r.nik);
                        }}
                        title="Klik utk lihat seluruh riwayat produktivitas member ini"
                        className="inline-flex flex-wrap cursor-pointer items-center gap-1.5"
                      >
                        <span style={{ textDecoration: "underline" }}>{r.fullName}</span>
                        <SpvLeaderBadges isSpv={r.isSpv} isLeader={r.isLeader} isInputBy={r.isInputBy} />
                      </span>
                    ),
                    csvValue: (r) => r.fullName,
                  },
                  { key: "nik", label: "NIK", render: (r) => r.nik, csvValue: (r) => r.nik },
                  { key: "jobPosition", label: "Jabatan", render: (r) => r.jobPosition ?? "-", csvValue: (r) => r.jobPosition ?? "" },
                ]}
              />
            )}
          </div>
        </div>
      )}

      </>
      )}

      {activeTab === "ringkasan" && (
      <>
      <div className="panel">
        <div className="panel-header">📅 Tren {metricLabel} Bulanan (12 Bulan Terakhir)</div>
        <div className="panel-body">
          <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
            Total {metricLabel} per bulan di masing-masing tahap, 12 bulan terakhir TERMASUK bulan berjalan -- jendela waktu
            ini TETAP (tidak ikut filter Dari/Sampai Tanggal di atas), tapi tetap ikut filter Departemen/Plant & "Tampilkan
            Berdasarkan". Skala bar dihitung sendiri-sendiri per tahap (bukan dibandingkan lintas tahap).
          </p>
          {monthlyByStageQuery.isLoading ? (
            <p>Memuat...</p>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
              {(monthlyByStageQuery.data?.stages ?? []).map((s) => (
                <MonthlyStageBarChart key={s.stage} months={monthlyByStageQuery.data?.months ?? []} stage={s} metricLabel={metricLabel} />
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <span>🏆 Top 5 per Tahap</span>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className={`btn ${stageRankMode === "top" ? "" : "btn-outline"}`} onClick={() => setStageRankMode("top")}>
              Top 5 Tertinggi per Tahap
            </button>
            <button type="button" className={`btn ${stageRankMode === "bottom" ? "" : "btn-outline"}`} onClick={() => setStageRankMode("bottom")}>
              Top 5 Terendah per Tahap
            </button>
          </div>
        </div>
        <div className="panel-body">
          <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
            {stageRankMode === "top" ? (
              <>
                5 member dengan {metricLabel} <strong>tertinggi</strong> di masing-masing tahap, pada rentang tanggal &
                filter Departemen/Plant yang dipilih di atas (filter "Tahap/Line Produksi" tidak berlaku di sini -- panel
                ini memang memecah semua tahap sekaligus).
              </>
            ) : (
              <>
                5 member dengan {metricLabel} <strong>TERENDAH</strong> di masing-masing tahap -- HANYA di antara member
                yang memang tersentuh tahap itu (bukan "sama sekali tidak kerja"), pada rentang tanggal & filter yang sama.
              </>
            )}{" "}
            Khusus <strong>Spray Man (Approval)</strong>:{" "}
            {metric === "output"
              ? "dasar hitungnya Order Qty, diatribusikan penuh ke Spray Man-nya (bukan dibagi, krn 1 Order cuma py 1 Spray Man)"
              : "setiap baris dengan Finish App terisi dihitung 1 Order penuh ke Spray Man-nya (tidak perlu dibagi, krn 1 Order cuma py 1 Spray Man)"}{" "}
            -- dan TIDAK ikut menambah "Output KG/Ltr"/"Order"/"Tahap Disentuh" di tabel List Output Member di atas
            (dihitung terpisah).
          </p>
          {topByStageQuery.isLoading ? (
            <p>Memuat...</p>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
              {(topByStageQuery.data?.stages ?? []).map((s) => (
                <StageRankingCard
                  key={s.stage}
                  stage={s}
                  members={stageRankMode === "top" ? s.top : s.bottom}
                  rangeDays={topByStageQuery.data?.rangeDays ?? 1}
                  onSelectMember={setStageBreakdownNik}
                  showMedal={stageRankMode === "top"}
                  metricLabel={metricLabel}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">📊 Grafik Produktivitas per Tahap</div>
        <div className="panel-body">
          <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
            Total {metricLabel} & Rata-rata/Member di masing-masing tahap, pada rentang tanggal & filter Departemen/Plant
            yang dipilih di atas (filter "Tahap/Line Produksi" tidak berlaku di sini, SAMA seperti panel "Top 5 per Tahap" --
            panel ini memang memecah semua tahap sekaligus). "Rata-rata/Member" = Total {metricLabel} tahap ini ÷ jumlah
            member yang tersentuh tahap itu -- skalanya dihitung TERPISAH dari bar Total (satuannya beda, supaya tidak
            menyesatkan).
          </p>
          {topByStageQuery.isLoading ? (
            <p>Memuat...</p>
          ) : (
            <StageProductivityBarChart stages={topByStageQuery.data?.stages ?? []} metricLabel={metricLabel} />
          )}
        </div>
      </div>

      {isFullAccess && (
        <div className="panel">
          <div className="panel-header">🏆 Top 6 Input Bulanan terbanyak (12 Bulan Terakhir)</div>
          <div className="panel-body">
            <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
              Jumlah entri "Input By" (berdasarkan panel "Output Kerja Admin" di tab "Tabel All Member & Ranking") per
              bulan, 12 bulan terakhir TERMASUK bulan berjalan -- jendela waktu ini TETAP (tidak ikut filter Dari/Sampai
              Tanggal di atas), tapi tetap ikut filter Departemen/Plant. Dibatasi ke 6 Admin dengan total entri terbanyak
              pada jendela ini.
            </p>
            {adminOutputMonthlyQuery.isLoading ? (
              <p>Memuat...</p>
            ) : (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
                {(adminOutputMonthlyQuery.data?.admins ?? []).map((a, i) => (
                  <AdminMonthlyBarChart key={a.nik} months={adminOutputMonthlyQuery.data?.months ?? []} admin={a} rank={i} />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      </>
      )}

      <div className="panel">
        <div className="panel-body">
          <div className="flex items-start gap-3 rounded-xl bg-rose-50 p-3">
            <span className="text-base leading-none">📐</span>
            <p className="m-0 text-[0.75rem] leading-relaxed text-slate-500">
              <strong className="text-slate-700">Rumus KPI:</strong> Output KG/Ltr = qty aktual tercatat di tahap Milling
              (qtyAct) & Packing (qty/pcs per member); khusus Colour Matching diambil dari Order Qty, khusus Premix &
              Aftermix diambil dari Qty/Man (Liter) -- kolom-kolom ini tidak punya qty aktual sendiri (dibagi rata sejumlah
              member) -- Bongkaran tidak punya qty aktual terpisah dari rencana sama sekali, jadi tidak ikut dihitung.
              Order = jumlah Order dengan Finish terisi, lintas semua tahap -- Order yang dikerjakan rame-rame dibagi rata
              jumlah member yang mengerjakan (bisa pecahan), dan 1 Order yang disentuh di beberapa tahap/baris menyumbang
              fraksinya sendiri-sendiri di tiap tahap (dijumlah, bisa lebih dari 1).
            </p>
          </div>
        </div>
      </div>

      {stageBreakdownNik && (
        <Modal
          title={`${metricLabel} per Tahap — ${stageBreakdownQuery.data?.fullName ?? stageBreakdownNik}`}
          onClose={() => setStageBreakdownNik(null)}
          width={560}
        >
          {stageBreakdownQuery.isLoading ? (
            <p>Memuat...</p>
          ) : (
            <>
              <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
                {metricLabel} member ini di setiap tahap yang pernah dia lakukan, pada rentang tanggal & filter Plant yang
                sama dengan panel Top 5 per Tahap (ikut filter "Tampilkan Berdasarkan"). "Spray Man (Approval)" dasar
                hitungnya {metric === "output" ? "Order Qty" : "jumlah baris Finish App terisi"} (lihat catatan di panel
                Top 5 per Tahap).
              </p>
              <MemberStageBarChart stages={stageBreakdownQuery.data?.stages ?? []} />
            </>
          )}
        </Modal>
      )}

      {drillDownNik && (
        <Modal title={`Riwayat Produktivitas — ${nikToName.get(drillDownNik) ?? drillDownNik}`} onClose={() => setDrillDownNik(null)} width={960}>
          <div className="mb-4 rounded-xl border border-slate-200 bg-slate-50 p-3">
            <div className="mb-1.5 text-[0.8rem] font-bold text-slate-700">
              🏆 Status Top 5 Tertinggi per Tahap <span className="font-normal text-slate-400">(berdasarkan {metricLabel})</span>
            </div>
            {drillDownTopStatus.length === 0 ? (
              <p className="m-0 text-[0.78rem] text-slate-500">
                Member ini TIDAK masuk Top 5 Tertinggi ({metricLabel}) di tahap manapun pada rentang & filter saat ini.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {drillDownTopStatus.map((hit) => {
                  const rank = RANK_STYLE[hit.rank] ?? RANK_STYLE[RANK_STYLE.length - 1];
                  return (
                    <span
                      key={hit.label}
                      className={`inline-flex items-center gap-1.5 rounded-full py-1 pl-1.5 pr-2.5 font-bold text-black ${rank.badge}`}
                    >
                      <span className={`not-italic leading-none ${hit.rank < 3 ? "text-3xl" : "text-[0.75rem]"}`}>
                        {hit.rank < 3 ? ["🥇", "🥈", "🥉"][hit.rank] : `#${hit.rank + 1}`}
                      </span>
                      <span className="text-[0.75rem] italic">{hit.label}</span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>
          {drillDownAllTime && (
            <p style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: 0, marginBottom: 10 }}>
              Menampilkan SELURUH riwayat member ini sampai hari ini (tidak dibatasi "Dari Tanggal" yang difilter di atas)
              -- member ini memang tidak tercatat aktif pada rentang & filter yang dipilih.
            </p>
          )}
          {detailQuery.isLoading ? (
            <p>Memuat...</p>
          ) : (
            <DataTable
              rowKey={(r: DetailRow) => `${r.stage}-${r.order}-${r.finish}`}
              exportFileName={`produktivitas-member-${drillDownNik}`}
              storageKey="produktivitas-member-detail"
              rows={detailQuery.data?.rows ?? []}
              columns={[
                { key: "stage", label: "Tahap", render: (r) => r.stage, csvValue: (r) => r.stage },
                { key: "order", label: "Order", render: (r) => r.order, csvValue: (r) => r.order },
                { key: "batch", label: "Batch", render: (r) => r.batch ?? "-", csvValue: (r) => r.batch ?? "" },
                { key: "start", label: "Start", render: (r) => (r.start ? new Date(r.start).toLocaleString("id-ID") : "-"), csvValue: (r) => r.start ?? "" },
                { key: "finish", label: "Finish", render: (r) => (r.finish ? new Date(r.finish).toLocaleString("id-ID") : "-"), csvValue: (r) => r.finish ?? "" },
                {
                  key: "cycleTimeHours",
                  label: "Cycle Time (jam)",
                  render: (r) => (r.cycleTimeHours !== null ? r.cycleTimeHours.toLocaleString("id-ID") : "-"),
                  csvValue: (r) => r.cycleTimeHours ?? "",
                },
                {
                  key: "onTime",
                  label: "On-Time?",
                  render: (r) => (r.onTime === null ? <NotAvailable label="On-Time" /> : r.onTime ? "✅ Ya" : "❌ Terlambat"),
                  csvValue: (r) => (r.onTime === null ? "" : r.onTime ? "Ya" : "Terlambat"),
                },
                {
                  key: "actualQtyTotal",
                  label: "Qty Aktual (total baris)",
                  render: (r) => (r.actualQtyTotal !== null ? r.actualQtyTotal.toLocaleString("id-ID") : "-"),
                  csvValue: (r) => r.actualQtyTotal ?? "",
                },
              ]}
            />
          )}
        </Modal>
      )}
    </div>
  );
}

function KpiCard({ label, value, icon }: { label: string; value: string; icon: string }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-rose-500 to-rose-700 text-lg">
        {icon}
      </span>
      <div className="min-w-0">
        <div className="truncate text-[0.78rem] text-slate-500">{label}</div>
        <div className="text-xl font-extrabold text-slate-800">{value}</div>
      </div>
    </div>
  );
}
