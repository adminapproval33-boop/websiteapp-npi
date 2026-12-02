import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../api/client";
import { useAuth } from "../../auth/AuthContext";
import DataTable, { DataTableColumn } from "../../components/DataTable";
import Modal from "../../components/Modal";
import TrendLineChart, { TrendChartPoint, TrendSeries } from "../ProduktivitasDashboard/TrendLineChart";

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
  outputActual: number;
  outputTarget: number;
  pctAchievement: number | null;
  woCompletedCount: number;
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

const SECTION_OPTIONS = [
  { value: "", label: "Semua Tahap" },
  { value: "PREMIX", label: "Premix" },
  { value: "MILLING", label: "Milling" },
  { value: "AFTERMIX", label: "Aftermix" },
  { value: "COLOUR_MATCHING", label: "Colour Matching" },
  { value: "BONGKARAN", label: "Bongkaran" },
  { value: "PACKING", label: "Packing" },
];

const SERIES_COLORS = ["#dc2626", "#2563eb", "#16a34a", "#d97706", "#9333ea", "#0891b2", "#be185d", "#4d7c0f", "#7c3aed", "#0d9488"];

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

/** Badge warna status -- ambang SAMA PERSIS yg diminta user: hijau >=100%,
 * kuning 85-99%, merah <85%. `null` (data tidak bisa dibandingkan, lihat
 * komentar `isOnTime`/pctAchievement di server) dirender abu-abu netral,
 * BUKAN merah -- supaya tidak terbaca seolah2 "gagal" padahal cuma "tidak
 * ada pembandingnya". */
function StatusBadge({ value, suffix = "%" }: { value: number | null; suffix?: string }) {
  if (value === null) return <span style={{ color: "var(--text-muted)" }}>–</span>;
  const color = value >= 100 ? "#16a34a" : value >= 85 ? "#d97706" : "#dc2626";
  const bg = value >= 100 ? "#dcfce7" : value >= 85 ? "#fef3c7" : "#fee2e2";
  return (
    <span style={{ background: bg, color, padding: "2px 8px", borderRadius: 999, fontWeight: 600, fontSize: "0.82rem" }}>
      {value.toLocaleString("id-ID", { maximumFractionDigits: 1 })}
      {suffix}
    </span>
  );
}

function NotAvailable({ label }: { label: string }) {
  return (
    <span title={`${label}: data belum tersedia di sistem (lihat catatan di bawah halaman).`} style={{ color: "var(--text-muted)", fontStyle: "italic" }}>
      Belum tersedia
    </span>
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
  const [sortKey, setSortKey] = useState<keyof MemberKpiRow>("outputActual");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [drillDownNik, setDrillDownNik] = useState<string | null>(null);
  const [selectedTrendNiks, setSelectedTrendNiks] = useState<string[]>([]);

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

  const sortedRows = useMemo(() => {
    const copy = [...rows];
    copy.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      const an = typeof av === "number" ? av : av === null ? -Infinity : 0;
      const bn = typeof bv === "number" ? bv : bv === null ? -Infinity : 0;
      return sortDir === "desc" ? bn - an : an - bn;
    });
    return copy;
  }, [rows, sortKey, sortDir]);

  const summary = useMemo(() => {
    if (rows.length === 0) return null;
    const sum = (f: (r: MemberKpiRow) => number) => rows.reduce((acc, r) => acc + f(r), 0);
    const avg = (f: (r: MemberKpiRow) => number | null) => {
      const vals = rows.map(f).filter((v): v is number => v !== null);
      return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
    };
    return {
      totalOutputActual: sum((r) => r.outputActual),
      totalWoCompleted: sum((r) => r.woCompletedCount),
      avgPctAchievement: avg((r) => r.pctAchievement),
      avgOnTimeRate: avg((r) => r.onTimeRate),
      avgCycleTimeHours: avg((r) => r.avgCycleTimeHours),
      memberCount: rows.length,
    };
  }, [rows]);

  const trendNiks = useMemo(() => {
    if (!isFullAccess) return [];
    if (selectedTrendNiks.length > 0) return selectedTrendNiks;
    return sortedRows.slice(0, 5).map((r) => r.nik);
  }, [isFullAccess, selectedTrendNiks, sortedRows]);

  const trendParams = useMemo(() => {
    const p = new URLSearchParams(params);
    p.set("granularity", "day");
    if (trendNiks.length) p.set("niks", trendNiks.join(","));
    return p;
  }, [params, trendNiks]);

  const trendQuery = useQuery({
    queryKey: ["produktivitas-member-trend", trendParams.toString()],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { series: { bucketKey: string; values: Record<string, number> }[]; niks: string[] } }>(
          `/dashboard/produktivitas-member/trend?${trendParams.toString()}`
        )
        .then((r) => r.data),
    enabled: rows.length > 0 || !isFullAccess,
  });

  const nikToName = useMemo(() => new Map(rows.map((r) => [r.nik, r.fullName])), [rows]);

  const trendSeries: TrendSeries[] = useMemo(
    () => (trendQuery.data?.niks ?? []).map((nik, i) => ({ key: nik, label: nikToName.get(nik) ?? nik, color: SERIES_COLORS[i % SERIES_COLORS.length] })),
    [trendQuery.data, nikToName]
  );
  const trendPoints: TrendChartPoint[] = useMemo(
    () => (trendQuery.data?.series ?? []).map((s) => ({ bucketKey: s.bucketKey, label: s.bucketKey.slice(5), values: s.values })),
    [trendQuery.data]
  );

  // Heatmap: pakai data tren yg SAMA (1 query, 2 tampilan) -- warna makin
  // gelap makin tinggi output hari itu relatif thd nilai MAX di seluruh grid
  // (bukan per-baris), supaya perbandingan antar member tetap adil.
  const heatmapMax = useMemo(() => {
    let max = 0;
    for (const bucket of trendQuery.data?.series ?? []) {
      for (const v of Object.values(bucket.values)) if (v > max) max = v;
    }
    return max || 1;
  }, [trendQuery.data]);

  const detailQuery = useQuery({
    queryKey: ["produktivitas-member-detail", drillDownNik, from, to],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { rows: DetailRow[] } }>(`/dashboard/produktivitas-member/${drillDownNik}/detail?from=${from}&to=${to}`)
        .then((r) => r.data),
    enabled: !!drillDownNik,
  });

  const columns: DataTableColumn<MemberKpiRow>[] = [
    {
      key: "fullName",
      label: "Member",
      render: (r) => (
        // "className=btn-link" SEBELUMNYA dipakai tapi class itu TIDAK PERNAH
        // ada di CSS app ini (2026-12-02, bugfix laporan nyata user: kolom
        // Member kelihatan spt teks polos, tidak kelihatan bisa diklik) --
        // diganti ke pola <span> cursor:pointer+underline yg SAMA PERSIS
        // dipakai kolom Start/Finish/Remark klikable di
        // ProductionOrderDashboardPage.tsx, supaya konsisten se-app.
        <span
          onClick={() => setDrillDownNik(r.nik)}
          title="Klik utk lihat riwayat produktivitas member ini"
          style={{ cursor: "pointer", textDecoration: "underline" }}
        >
          {r.fullName}
        </span>
      ),
      csvValue: (r) => r.fullName,
    },
    { key: "nik", label: "NIK", render: (r) => r.nik, csvValue: (r) => r.nik },
    { key: "departemen", label: "Departemen", render: (r) => r.departemen ?? "-", csvValue: (r) => r.departemen ?? "" },
    {
      key: "outputActual",
      label: "Output Aktual",
      headerTooltip:
        "Qty aktual yang tercatat di tahap Milling (qtyAct) dan Packing (qty/pcs per member). Khusus Colour Matching, " +
        "diambil dari kolom Order Qty (tahap ini tidak punya kolom qty aktual sendiri, jadi Order Qty dipakai apa adanya, " +
        "dibagi rata sejumlah member). Khusus Premix & Aftermix, diambil dari kolom Qty/Man (Liter) -- kolom ini SUDAH " +
        "berarti qty per orang (mis. Order dikerjakan 3 orang, Qty/Man 66,67 kg = masing-masing dapat 66,67 kg, tidak " +
        "dibagi lagi). Bongkaran tidak punya qty aktual yang terpisah dari rencana sama sekali -- \"Finish\" di tahap itu " +
        "cuma berarti prosesnya selesai, bukan berarti qty tertentu tercapai -- jadi tidak ikut dijumlah di sini.",
      render: (r) => r.outputActual.toLocaleString("id-ID"),
      csvValue: (r) => r.outputActual,
    },
    {
      key: "pctAchievement",
      label: "% Pencapaian",
      headerTooltip:
        "Output Aktual ÷ Target × 100. Target = qty rencana di Master Order (SAP) utk Milling/Packing. KHUSUS Colour " +
        "Matching, Premix, & Aftermix, Target & Aktual sama-sama dari angka rencana yang sama (Order Qty utk Colour " +
        "Matching, Qty/Man utk Premix/Aftermix) -- tidak ada qty aktual terpisah di ketiga tahap ini, konsekuensinya % " +
        "Pencapaian-nya akan SELALU 100% begitu Finish terisi, tidak pernah mendeteksi kekurangan qty. Tanda \"–\" " +
        "artinya member ini tidak tersentuh tahap Premix/Milling/Aftermix/Colour Matching/Packing sama sekali pada " +
        "rentang ini (bukan 0%).",
      render: (r) => <StatusBadge value={r.pctAchievement} />,
      csvValue: (r) => r.pctAchievement ?? "",
    },
    {
      key: "woCompletedCount",
      label: "WO/Batch Selesai",
      headerTooltip:
        "Jumlah baris proses dengan kolom Finish terisi, dihitung lintas SEMUA tahap (Premix, Milling, Aftermix, Colour " +
        "Matching, Bongkaran, Packing) di mana nama member ini tercatat, dalam rentang tanggal yang dipilih.",
      render: (r) => r.woCompletedCount,
      csvValue: (r) => r.woCompletedCount,
    },
    {
      key: "onTimeRate",
      label: "On-Time Rate",
      headerTooltip:
        "Jumlah Finish ≤ tanggal rencana, dibagi jumlah baris yang punya tanggal rencana untuk dibandingkan. Tanggal rencana " +
        "diambil dari jadwal PWO Schedule (khusus tahap Premix/Aftermix) atau Basic Finish Date di Master Order (tahap lain -- " +
        "ini perkiraan di level Order/SAP, bukan jadwal resmi per-tahap). Baris yang tidak punya pembanding sama sekali " +
        "dikeluarkan dari hitungan, bukan dianggap terlambat.",
      render: (r) => <StatusBadge value={r.onTimeRate} />,
      csvValue: (r) => r.onTimeRate ?? "",
    },
    {
      key: "avgCycleTimeHours",
      label: "Avg Cycle Time (jam)",
      headerTooltip:
        "Rata-rata (waktu Finish − waktu Start) dalam jam, dari semua baris proses member ini yang Start & Finish-nya sama-sama " +
        "terisi, dihitung lintas semua tahap (bukan per-tahap terpisah).",
      render: (r) => (r.avgCycleTimeHours !== null ? r.avgCycleTimeHours.toLocaleString("id-ID") : "-"),
      csvValue: (r) => r.avgCycleTimeHours ?? "",
    },
    {
      key: "rejectRate",
      label: "Reject/Rework Rate",
      headerTooltip:
        "Belum bisa dihitung. Tidak ada tabel/kolom apa pun di sistem ini yang mencatat qty reject/rework, apalagi yang " +
        "terhubung ke member/operator tertentu -- bukan 0%, memang belum ada datanya sama sekali.",
      render: () => <NotAvailable label="Reject/Rework Rate" />,
      csvValue: () => "Belum tersedia",
    },
    {
      key: "utilizationRate",
      label: "Utilisasi Jam Kerja",
      headerTooltip:
        "Belum bisa dihitung. Tidak ada data absensi/jam kerja (jam clock-in, clock-out, atau jam tersedia per member) di " +
        "sistem ini sama sekali -- perlu pencatatan baru dulu sebelum KPI ini bisa diisi.",
      render: () => <NotAvailable label="Utilisasi Jam Kerja" />,
      csvValue: () => "Belum tersedia",
    },
    {
      key: "downtimeHours",
      label: "Downtime",
      headerTooltip:
        "Belum bisa dihitung per member. Maintenance Log yang ada di sistem ini mencatat downtime TANKI/MESIN (perbaikan " +
        "alat), bukan downtime yang dialami/disebabkan oleh seorang operator tertentu.",
      render: () => <NotAvailable label="Downtime" />,
      csvValue: () => "Belum tersedia",
    },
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
        <div className="panel-header">Dashboard Produktivitas Member</div>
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
            yang terpisah.
          </p>
        </div>
      </div>

      {summary && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
          <KpiCard label={`Total Output Aktual${isSelfOnly ? "" : ` (${summary.memberCount} member)`}`} value={summary.totalOutputActual.toLocaleString("id-ID")} />
          <KpiCard label="Rata-rata % Pencapaian" value={summary.avgPctAchievement !== null ? `${summary.avgPctAchievement.toFixed(1)}%` : "-"} />
          <KpiCard label="Total WO/Batch Selesai" value={String(summary.totalWoCompleted)} />
          <KpiCard label="Rata-rata On-Time Rate" value={summary.avgOnTimeRate !== null ? `${summary.avgOnTimeRate.toFixed(1)}%` : "-"} />
          <KpiCard label="Rata-rata Cycle Time" value={summary.avgCycleTimeHours !== null ? `${summary.avgCycleTimeHours.toFixed(1)} jam` : "-"} />
        </div>
      )}

      <div className="panel">
        <div className="panel-header">Ranking Produktivitas per Member</div>
        <div className="panel-body">
          <div style={{ display: "flex", gap: 10, marginBottom: 10, alignItems: "center" }}>
            <label style={{ fontSize: "0.82rem" }}>Urutkan berdasarkan:</label>
            <select value={sortKey} onChange={(e) => setSortKey(e.target.value as keyof MemberKpiRow)}>
              <option value="outputActual">Output Aktual</option>
              <option value="pctAchievement">% Pencapaian</option>
              <option value="woCompletedCount">WO/Batch Selesai</option>
              <option value="onTimeRate">On-Time Rate</option>
              <option value="avgCycleTimeHours">Cycle Time</option>
            </select>
            <button className="btn btn-outline" type="button" onClick={() => setSortDir((d) => (d === "desc" ? "asc" : "desc"))}>
              {sortDir === "desc" ? "↓ Tertinggi dulu" : "↑ Terendah dulu"}
            </button>
          </div>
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

      <div className="panel">
        <div className="panel-header">Grafik Tren Output Harian per Member</div>
        <div className="panel-body">
          {isFullAccess && (
            <p style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginTop: 0 }}>
              Klik nama member di tabel ranking untuk melihat detail. Grafik di bawah otomatis menampilkan Top 5 member
              (berdasarkan urutan tabel) kecuali Anda memilih sendiri lewat kolom NIK (pisah koma) di bawah.
            </p>
          )}
          {isFullAccess && (
            <input
              style={{ marginBottom: 10, maxWidth: 420 }}
              placeholder="NIK dipisah koma, mis. 008559,019375 (kosongkan utk otomatis Top 5)"
              onBlur={(e) =>
                setSelectedTrendNiks(
                  e.target.value
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
                )
              }
            />
          )}
          {trendQuery.isLoading ? (
            <p>Memuat...</p>
          ) : trendPoints.length === 0 ? (
            <p style={{ color: "var(--text-muted)" }}>Tidak ada data output (Milling/Packing) pada rentang & filter ini.</p>
          ) : (
            <TrendLineChart points={trendPoints} series={trendSeries} yAxisLabel="Output Aktual" granularity="day" />
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">Heatmap Output per Member per Hari</div>
        <div className="panel-body" style={{ overflowX: "auto" }}>
          {trendPoints.length === 0 ? (
            <p style={{ color: "var(--text-muted)" }}>Tidak ada data utk ditampilkan.</p>
          ) : (
            <table style={{ borderCollapse: "collapse", fontSize: "0.75rem" }}>
              <thead>
                <tr>
                  <th style={{ textAlign: "left", padding: "4px 8px", position: "sticky", left: 0, background: "var(--surface)" }}>Member</th>
                  {trendPoints.map((p) => (
                    <th key={p.bucketKey} style={{ padding: "4px 6px", fontWeight: 400 }}>
                      {p.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {trendSeries.map((s) => (
                  <tr key={s.key}>
                    <td style={{ padding: "4px 8px", position: "sticky", left: 0, background: "var(--surface)", fontWeight: 600 }}>{s.label}</td>
                    {trendPoints.map((p) => {
                      const v = p.values[s.key] ?? 0;
                      const intensity = Math.min(1, v / heatmapMax);
                      return (
                        <td
                          key={p.bucketKey}
                          title={`${s.label} — ${p.bucketKey}: ${v.toLocaleString("id-ID")}`}
                          style={{
                            padding: "4px 6px",
                            textAlign: "center",
                            background: v > 0 ? `rgba(220, 38, 38, ${0.12 + intensity * 0.7})` : "transparent",
                            color: intensity > 0.6 ? "#fff" : "inherit",
                          }}
                        >
                          {v > 0 ? v.toLocaleString("id-ID") : ""}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-body">
          <p style={{ fontSize: "0.75rem", color: "var(--text-muted)", margin: 0 }}>
            <strong>Rumus KPI:</strong> Output Aktual = qty aktual tercatat di tahap Milling (qtyAct) & Packing (qty/pcs per
            member); khusus Colour Matching diambil dari Order Qty, khusus Premix & Aftermix diambil dari Qty/Man (Liter) --
            kolom-kolom ini tidak punya qty aktual sendiri (sehingga % Pencapaian-nya akan selalu 100%) -- Bongkaran tidak
            punya qty aktual terpisah dari rencana sama sekali, jadi tidak ikut dihitung. %
            Pencapaian = Output Aktual ÷ Target (Master Order) ×
            100. WO/Batch Selesai = jumlah baris proses dengan Finish terisi, lintas semua
            tahap. On-Time Rate = jumlah Finish ≤ tanggal rencana (PwoSchedule untuk Premix/Aftermix, atau Basic Finish Date
            Master Order untuk tahap lain) ÷ jumlah yang punya pembanding tanggal. Cycle Time = rata-rata (Finish − Start) per
            baris proses, dalam jam. <strong>Reject/Rework Rate, Utilisasi Jam Kerja, dan Downtime per member belum bisa
            dihitung</strong> karena sistem belum mencatat data tersebut sama sekali (lihat catatan tim untuk rencana
            penambahan pencatatan ini ke depannya).
          </p>
        </div>
      </div>

      {drillDownNik && (
        <Modal title={`Riwayat Produktivitas — ${nikToName.get(drillDownNik) ?? drillDownNik}`} onClose={() => setDrillDownNik(null)} width={960}>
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

function KpiCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="panel" style={{ padding: "14px 16px" }}>
      <div style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>{label}</div>
      <div style={{ fontSize: "1.5rem", fontWeight: 700 }}>{value}</div>
    </div>
  );
}
