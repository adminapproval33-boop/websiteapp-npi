import { CSSProperties, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  ColumnDef,
  ColumnFiltersState,
  ColumnOrderState,
  ColumnSizingState,
  FilterFn,
  SortingState,
  VisibilityState,
  flexRender,
  getCoreRowModel,
  getFilteredRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table";
import { useVirtualizer } from "@tanstack/react-virtual";
import { CsvColumn, exportToCsv } from "../lib/csv";
import Modal from "./Modal";

export interface DataTableColumn<T> {
  key: string;
  label: string;
  render: (row: T) => ReactNode;
  csvValue?: (row: T) => string | number | null | undefined;
  /** Lebar awal kolom (px). Bisa diubah bebas oleh user lewat drag di header (tersimpan per tabel). */
  defaultWidth?: number;
  /** Filter kolom ini jadi dropdown (pilih dari daftar), BUKAN kotak teks
   * bebas (2026-11-12, instruksi eksplisit user: Production Order Monitoring
   * kolom "Proses"/"Production Actions"). `"auto"` = daftar opsinya dihitung
   * sendiri dari nilai UNIK yg benar2 muncul di `rows` saat ini (pakai
   * `csvValue` kalau ada, sama logika dgn accessor filter/sort biasa) --
   * otomatis ikut berubah kalau label baru muncul di kode, tidak perlu
   * di-hardcode & dirawat manual di sini, diurutkan alfabet. Cocok "exact
   * match" (pilih salah satu opsi), bukan substring spt filter teks bawaan.
   * Array string (2026-11-12, instruksi eksplisit user: kolom "Proses"
   * diurutkan berdasarkan tahapan proses pertama->terakhir, bukan alfabet) =
   * SAMA spt "auto" (opsi tetap dihitung otomatis dari nilai yg benar2
   * muncul), TAPI diurutkan menurut posisi nilai itu di array ini (bukan
   * alfabet) -- nilai yg muncul di data tapi TIDAK ada di array ini (label
   * baru yg belum diantisipasi) tetap muncul, diselipkan di akhir urut
   * alfabet, supaya tidak pernah hilang/ke-skip walau lupa diupdate. */
  filterOptions?: "auto" | string[];
  /** Filter kolom ini pakai operator pembanding (2026-11-12, instruksi
   * eksplisit user: kolom "% GR"/"Proses Bar" -- user ketik "<25" atau
   * "<25%" utk menampilkan semua baris di bawah 25%). Query diawali
   * `<`/`<=`/`>`/`>=`/`=` (opsional "%" di akhir, diabaikan) dibandingkan scr
   * numerik ke `csvValue` kolom ini; tanpa operator/tidak numerik, jatuh
   * balik ke perilaku filter biasa (match persis/substring). HANYA berguna
   * kalau `csvValue` mengembalikan number (lihat `smartColumnFilter`). */
  filterNumeric?: boolean;
  /** Tooltip "ⓘ" di sebelah label header (2026-12-01, instruksi eksplisit
   * user: Dashboard Produktivitas Member -- kolom KPI perlu penjelasan
   * rumus/sumber angkanya langsung di tabel, bukan cuma di catatan kaki
   * halaman). Native `title` attribute (hover), BUKAN komponen tooltip baru
   * -- pola sama dgn tooltip lain yg sudah ada di app ini (mis. badge
   * "Booking" di Tank Monitoring). Opsional, default tanpa ikon sama sekali
   * supaya kolom tabel lain yg sudah ada TIDAK berubah tampilannya. */
  headerTooltip?: string;
}

/** Nilai mentah 1 sel kolom, dari `csvValue` kalau ada (prioritas, SAMA pola
 * dgn accessor filter/sort & CSV export) -- fallback ke hasil `render()`
 * KALAU berupa string/number polos. Dipakai bareng oleh accessor TanStack,
 * autofit lebar kolom, DAN opsi dropdown "auto" -- 1 implementasi, bukan
 * 3 salinan yg bisa diam2 beda perilaku. */
function getRawCellValue<T>(column: DataTableColumn<T>, row: T): string | number {
  if (column.csvValue) return column.csvValue(row) ?? "";
  const rendered = column.render(row);
  return typeof rendered === "string" || typeof rendered === "number" ? rendered : "";
}

interface Persisted {
  order?: string[];
  visibility?: VisibilityState;
  sizing?: ColumnSizingState;
}

function loadPersisted(storageKey: string): Persisted {
  try {
    const raw = localStorage.getItem(`flexTbl_${storageKey}`);
    return raw ? (JSON.parse(raw) as Persisted) : {};
  } catch {
    return {};
  }
}

/** Filter default per-kolom: cocokkan ANGKA secara TEPAT, bukan substring
 * (2026-10-07, laporan user: filter "Lead Time Proses" diketik "1" ikut
 * menampilkan "21 hari kerja"/"31 hari kerja"/dst -- substring match bawaan
 * TanStack cuma membandingkan teks, dan "1" memang ada di dalam teks "21").
 * Ambil angka di AWAL teks yg diketik user (abaikan satuan di belakangnya spt
 * " hari kerja"/"%") lalu bandingkan PERSIS -- TAPI HANYA kalau nilai kolom
 * itu sendiri berupa number (besaran terukur: hari, %, KG/Ltr, byte, jumlah,
 * dll, lihat `csvValue` tiap kolom). Kolom yg nilainya STRING (nomor
 * Order/Batch/Material, status, dsb) TETAP substring seperti sebelumnya --
 * itu memang perilaku yg diinginkan di sana (cari sebagian nomor). Query
 * tanpa angka di depan (mis. "Belum" utk baris leadTimeProses null, yg
 * csvValue-nya "Belum diproses") jatuh ke substring juga. */
const smartColumnFilter: FilterFn<any> = (row, columnId, filterValue) => {
  const raw = row.getValue(columnId);
  const query = String(filterValue ?? "").trim();
  if (!query) return true;

  if (typeof raw === "number") {
    const leadingNumber = query.match(/^-?\d+(?:[.,]\d+)?/);
    if (leadingNumber) {
      const target = Number(leadingNumber[0].replace(",", "."));
      return raw === target;
    }
    return String(raw).toLowerCase().includes(query.toLowerCase());
  }

  return String(raw ?? "")
    .toLowerCase()
    .includes(query.toLowerCase());
};

/** Filter dropdown (2026-11-12) -- "equals" PERSIS (user memilih 1 opsi dari
 * daftar, bukan mengetik bebas), tidak relevan dibanding `smartColumnFilter`
 * yg substring/exact-angka. Query kosong ("Semua") = tampilkan semua. */
const selectColumnFilter: FilterFn<any> = (row, columnId, filterValue) => {
  const query = String(filterValue ?? "");
  if (!query) return true;
  return String(row.getValue(columnId) ?? "") === query;
};

/** Operator pembanding di AWAL query: `<`, `<=`, `>`, `>=`, `=`, lalu angka
 * (boleh desimal/negatif/koma), lalu "%" opsional di akhir (diabaikan --
 * kolom %, mis. "% GR", nilainya sudah murni angka 0-100 di `csvValue`,
 * simbol "%" cuma kemudahan ketik user spy tidak perlu mikir "pakai % atau
 * tidak"). */
const NUMERIC_FILTER_RE = /^(<=|>=|<|>|=)?\s*(-?\d+(?:[.,]\d+)?)\s*%?$/;

/** Filter operator matematika (2026-11-12, instruksi eksplisit user: kolom
 * "% GR"/"Proses Bar" Production Order Monitoring -- ketik "<25" atau "<25%"
 * utk menampilkan SEMUA baris di bawah 25%). Query yg TIDAK diawali operator
 * (atau bukan angka sama sekali) jatuh balik ke `smartColumnFilter` biasa --
 * kolom ini tetap bisa dipakai spt filter angka exact-match normal kalau
 * user cuma ketik "25" tanpa operator. */
const mathColumnFilter: FilterFn<any> = (row, columnId, filterValue, addMeta) => {
  const query = String(filterValue ?? "").trim();
  if (!query) return true;
  const m = query.match(NUMERIC_FILTER_RE);
  if (!m) return smartColumnFilter(row, columnId, filterValue, addMeta);
  const operator = m[1] ?? "=";
  const target = Number(m[2].replace(",", "."));
  const raw = row.getValue(columnId);
  // Baris tanpa nilai (mis. kolom "% GR" isinya "-", bukan angka beneran)
  // HARUS dianggap "tidak cocok", BUKAN 0 -- `Number("")` di JS = 0, jadi
  // string kosong/hasil strip-nya kosong harus dicegat eksplisit dulu,
  // sebelum sempat ke-anggap "0% beneran" & salah lolos filter "<25".
  let value: number;
  if (typeof raw === "number") {
    value = raw;
  } else {
    const stripped = String(raw ?? "").replace(",", ".").replace(/[^0-9.-]/g, "");
    value = stripped === "" || stripped === "-" ? NaN : Number(stripped);
  }
  if (Number.isNaN(value)) return false;
  if (operator === "<") return value < target;
  if (operator === "<=") return value <= target;
  if (operator === ">") return value > target;
  if (operator === ">=") return value >= target;
  return value === target;
};

/**
 * Tabel "seperti Excel": lebar kolom bisa di-drag, klik header untuk sort,
 * filter per kolom, drag header untuk pindah urutan kolom, serta
 * sembunyikan/tampilkan kolom -- semua preferensi tersimpan per tabel
 * (localStorage, key = `storageKey`) supaya tidak reset tiap buka halaman.
 */
export default function DataTable<T>({
  columns,
  rows,
  emptyMessage = "Belum ada data.",
  exportFileName,
  rowKey,
  rowStyle,
  storageKey,
  freezeFirstColumn = false,
  toolbarExtra,
  toolbarExtraLeft,
  toolbarSecondRow,
  footer,
  onVisibleRowsChange,
}: {
  columns: DataTableColumn<T>[];
  rows: T[];
  emptyMessage?: string;
  exportFileName?: string;
  rowKey: (row: T) => string | number;
  rowStyle?: (row: T) => CSSProperties | undefined;
  /** Wajib unik per tabel -- dipakai sbg key penyimpanan preferensi kolom. */
  storageKey: string;
  /** "Freeze" kolom PALING KIRI yg lagi tampil (ikut kolom manapun yg user pindah ke posisi
   * pertama) -- tetap kelihatan saat scroll horizontal, mirip Freeze Panes di Excel. Header
   * sudah selalu freeze ke atas (position: sticky) terlepas dari opsi ini. Default false supaya
   * tabel lain yg TIDAK secara eksplisit minta fitur ini tidak berubah tampilannya. */
  freezeFirstColumn?: boolean;
  /** Tombol/elemen custom tambahan di toolbar, dirender di sebelah kiri "Export CSV"
   * (2026-08-02, instruksi eksplisit user utk tombol "+New PO Produk" di Production Order
   * Monitoring). Default undefined supaya tabel lain yg tidak pakai ini tidak berubah. */
  toolbarExtra?: ReactNode;
  /** Tombol/elemen custom tambahan di toolbar, dirender PALING KIRI (sebelum
   * "Kolom"/"Filter"/"Reset Kolom") -- 2026-08-21, instruksi eksplisit user
   * (Tank Monitoring: tombol filter TA/TB & Status Tanki harus tampil di
   * baris toolbar yg SAMA, di depan tombol bawaan). Default undefined supaya
   * tabel lain yg tidak pakai ini tidak berubah tampilannya. */
  toolbarExtraLeft?: ReactNode;
  /** Baris toolbar KEDUA, dirender DI BAWAH baris "Kolom"/"Filter"/"Reset
   * Kolom"/"Export CSV" (2026-09-15, instruksi eksplisit user: Dashboard
   * Colour Matching -- filter tanggal/SPV/Leader/dkk yg jumlahnya banyak
   * dipindah ke baris sendiri supaya baris tombol bawaan tidak ikut
   * terdorong/berantakan). BEDA dari `toolbarExtraLeft` (yg tetap di baris
   * PERTAMA yg sama dgn Kolom/Filter/dkk, dipakai Tank Monitoring/Quality
   * Check Review) -- keduanya independen, boleh dipakai salah satu atau
   * tidak dua2nya. Default undefined supaya tabel lain tidak berubah. */
  toolbarSecondRow?: ReactNode;
  /** Baris "Total" di BAWAH tabel (bukan kolom tambahan di samping) -- 2026-08-21,
   * instruksi eksplisit user (Dashboard Produktivitas: Okupansi Tanki/Produktivitas
   * IU Plant). Key = `key` kolom (lihat `DataTableColumn.key`), value = isi sel footer-nya
   * (biasanya angka total yg sudah di-format). Kolom yg key-nya tidak ada di map ini
   * dirender kosong. Urutan/lebar sel mengikuti urutan & lebar kolom SAAT INI (ikut
   * drag-reorder/resize/show-hide user), sama seperti header. Default undefined supaya
   * tabel lain yg tidak pakai ini tidak berubah tampilannya. */
  footer?: Partial<Record<string, ReactNode>>;
  /** Dipanggil tiap kali baris yg BENAR-BENAR tampil di tabel berubah (2026-08-21,
   * instruksi eksplisit user: Tank Monitoring -- KPI card di halaman induk harus
   * ikut berubah kalau user pakai tombol "Filter" per-kolom bawaan tabel ini,
   * BUKAN cuma filter custom yg dibuat halaman itu sendiri). Baris yg dikirim
   * SUDAH melalui filter per-kolom ("Filter") DAN sort, TAPI belum di-virtualize
   * (semua baris yg lolos filter, bukan cuma yg lagi terlihat di viewport).
   * Default undefined supaya tabel lain yg tidak pakai ini tidak terpengaruh. */
  onVisibleRowsChange?: (rows: T[]) => void;
}) {
  const persisted = useMemo(() => loadPersisted(storageKey), [storageKey]);
  const defaultOrder = useMemo(() => columns.map((c) => c.key), [columns]);

  const tanColumns = useMemo<ColumnDef<T, unknown>[]>(
    () =>
      columns.map((c) => ({
        id: c.key,
        header: c.headerTooltip
          ? () => (
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {c.label}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation(); // jangan ikut trigger sort kolom
                    setOpenHeaderInfoKey(c.key);
                  }}
                  title="Lihat cara menghitung angka di kolom ini"
                  aria-label={`Cara menghitung ${c.label}`}
                  style={{
                    width: 16,
                    height: 16,
                    borderRadius: 999,
                    border: "1.5px solid var(--navy, #1e3a5f)",
                    background: "#fff",
                    color: "var(--navy, #1e3a5f)",
                    fontWeight: 800,
                    fontSize: "0.62rem",
                    lineHeight: 1,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 0,
                    flex: "0 0 auto",
                  }}
                >
                  !
                </button>
              </span>
            )
          : c.label,
        // Dipakai TanStack utk filter (`getFilteredRowModel`) & sort -- BUKAN
        // cuma CSV export walau namanya `csvValue`. Kalau kolom tidak
        // mendefinisikan `csvValue` (paling banyak kolom teks polos spt
        // Order/Batch), SEBELUMNYA accessor-nya selalu "" apa pun isi
        // barisnya -- filter/sort di kolom itu jadi tidak pernah nemu apa-apa
        // (bug: user ketik nomor Order yg jelas ada, hasil filter kosong).
        // Fallback ke hasil `render()` kalau berupa string/number polos
        // (kasus paling umum) -- kolom yg render-nya JSX kompleks (badge,
        // tombol Aksi) sudah SELALU py `csvValue` eksplisit di semua
        // pemanggil, jadi tidak kena cabang fallback ini.
        accessorFn: (row: T) => getRawCellValue(c, row),
        cell: (info) => c.render(info.row.original),
        filterFn: c.filterOptions ? selectColumnFilter : c.filterNumeric ? mathColumnFilter : smartColumnFilter,
        size: c.defaultWidth ?? 170,
        minSize: 60,
        maxSize: 640,
      })),
    [columns]
  );

  const [sorting, setSorting] = useState<SortingState>([]);
  const [columnFilters, setColumnFilters] = useState<ColumnFiltersState>([]);
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(persisted.visibility ?? {});
  const [columnOrder, setColumnOrder] = useState<ColumnOrderState>(
    persisted.order && persisted.order.length === defaultOrder.length ? persisted.order : defaultOrder
  );
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>(persisted.sizing ?? {});
  const [showFilters, setShowFilters] = useState(false);
  const [showColumnPanel, setShowColumnPanel] = useState(false);
  const [draggedCol, setDraggedCol] = useState<string | null>(null);
  /** Kolom yg popup "!" penjelasannya lagi terbuka (2026-12-01, instruksi
   * eksplisit user: popup muncul saat ikon "!" DIKLIK, bukan hover -- SAMA
   * PERSIS pola RftInfoButton di ProduktivitasDashboardPage.tsx, bukan
   * native `title` tooltip). `null` = tidak ada yg terbuka. */
  const [openHeaderInfoKey, setOpenHeaderInfoKey] = useState<string | null>(null);

  useEffect(() => {
    localStorage.setItem(
      `flexTbl_${storageKey}`,
      JSON.stringify({ order: columnOrder, visibility: columnVisibility, sizing: columnSizing })
    );
  }, [storageKey, columnOrder, columnVisibility, columnSizing]);

  const table = useReactTable({
    data: rows,
    columns: tanColumns,
    defaultColumn: { filterFn: smartColumnFilter },
    state: { sorting, columnFilters, columnVisibility, columnOrder, columnSizing },
    onSortingChange: setSorting,
    onColumnFiltersChange: setColumnFilters,
    onColumnVisibilityChange: setColumnVisibility,
    onColumnOrderChange: setColumnOrder,
    onColumnSizingChange: setColumnSizing,
    columnResizeMode: "onChange",
    enableColumnResizing: true,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
  });

  function resetColumns() {
    localStorage.removeItem(`flexTbl_${storageKey}`);
    setColumnVisibility({});
    setColumnOrder(defaultOrder);
    setColumnSizing({});
    setColumnFilters([]);
    setSorting([]);
  }

  // Kanvas offscreen dipakai cuma utk `measureText` (bukan ditampilkan) --
  // dibuat sekali & disimpan di ref supaya double-click autofit berikutnya
  // tidak bikin elemen baru tiap kali.
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  // Tabel History/Master Data bisa berisi ratusan-ribuan baris (hasil import
  // CSV) -- autofit tetap akurat utk mayoritas kasus walau cuma mengukur N
  // baris pertama (variasi panjang teks per kolom biasanya kecil), jauh lebih
  // cepat drpd mengukur semua baris sekaligus.
  const AUTOFIT_SAMPLE_LIMIT = 3000;
  const AUTOFIT_PADDING = 32;

  /** Lebar kolom "pas isi" (dobel klik strip resize) -- mirip autofit lebar
   * kolom di Excel. Dihitung dari lebar teks TERPANJANG (label header +
   * isi kolom, pakai csvValue kalau ada spy konsisten dgn kolom yg cell-nya
   * JSX/badge, sama pola dgn accessorFn di atas) via Canvas measureText,
   * bukan dari DOM langsung -- supaya baris yg lagi di luar viewport
   * (virtualized, belum ke-render ke DOM) tetap ikut terhitung. */
  function autoFitColumn(columnId: string) {
    const original = columns.find((c) => c.key === columnId);
    if (!original) return;
    if (!measureCanvasRef.current) measureCanvasRef.current = document.createElement("canvas");
    const ctx = measureCanvasRef.current.getContext("2d");
    if (!ctx) return;
    const sampleCell = scrollRef.current?.querySelector("td, th");
    ctx.font = sampleCell ? getComputedStyle(sampleCell).font : "13px sans-serif";

    let maxWidth = ctx.measureText(original.label).width;
    const sample = rows.length > AUTOFIT_SAMPLE_LIMIT ? rows.slice(0, AUTOFIT_SAMPLE_LIMIT) : rows;
    for (const row of sample) {
      const value = getRawCellValue(original, row);
      if (value === "") continue;
      const w = ctx.measureText(String(value)).width;
      if (w > maxWidth) maxWidth = w;
    }

    const columnDef = table.getColumn(columnId)?.columnDef;
    const minSize = columnDef?.minSize ?? 60;
    const maxSize = columnDef?.maxSize ?? 640;
    const fitted = Math.min(maxSize, Math.max(minSize, Math.ceil(maxWidth + AUTOFIT_PADDING)));
    setColumnSizing((old) => ({ ...old, [columnId]: fitted }));
  }

  function handleDrop(targetColId: string) {
    if (!draggedCol || draggedCol === targetColId) return;
    setColumnOrder((old) => {
      const next = [...old];
      const from = next.indexOf(draggedCol);
      const to = next.indexOf(targetColId);
      if (from === -1 || to === -1) return old;
      next.splice(from, 1);
      next.splice(to, 0, draggedCol);
      return next;
    });
    setDraggedCol(null);
  }

  // Opsi dropdown "auto" (2026-11-12) -- nilai UNIK yg benar2 muncul di
  // `rows` SAAT INI per kolom yg minta `filterOptions: "auto"`, diurutkan
  // alfabet. Dihitung dari SEMUA baris (bukan disample spt autofit lebar
  // kolom) -- cuma dedupe lewat Set, murah drpd ngukur teks lewat Canvas, dan
  // daftar opsi harus lengkap (bukan "biasanya cukup") spy user tidak
  // kehilangan nilai yg jarang muncul. Cuma dihitung kalau showFilters aktif
  // (baris filter kebuka) -- percuma kalau filter tidak lagi dipakai.
  const autoFilterOptions = useMemo(() => {
    if (!showFilters) return {} as Record<string, string[]>;
    const result: Record<string, string[]> = {};
    for (const c of columns) {
      if (!c.filterOptions) continue;
      const set = new Set<string>();
      for (const row of rows) {
        const v = getRawCellValue(c, row);
        if (v !== "") set.add(String(v));
      }
      const values = Array.from(set);
      if (Array.isArray(c.filterOptions)) {
        const priority = c.filterOptions;
        values.sort((a, b) => {
          const ia = priority.indexOf(a);
          const ib = priority.indexOf(b);
          if (ia === -1 && ib === -1) return a.localeCompare(b, "id");
          if (ia === -1) return 1;
          if (ib === -1) return -1;
          return ia - ib;
        });
      } else {
        values.sort((a, b) => a.localeCompare(b, "id"));
      }
      result[c.key] = values;
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columns, rows, showFilters]);

  const csvColumns: CsvColumn<T>[] = table.getVisibleLeafColumns().map((col) => {
    const original = columns.find((c) => c.key === col.id)!;
    return { label: original.label, value: original.csvValue ?? ((row) => String(original.render(row) ?? "")) };
  });

  const visibleCount = table.getVisibleLeafColumns().length;

  // Virtualisasi baris -- cuma <tr> yg kelihatan (+ overscan) yg benar2
  // dirender ke DOM, sisanya diwakili 2 baris "spacer" (padding atas/bawah)
  // supaya browser tidak perlu bikin ribuan elemen sekaligus utk tabel History
  // yg baris-nya bisa ratusan-ribuan (hasil import CSV) -- sebelumnya SEMUA
  // baris langsung dirender, bikin lemot. Teknik spacer-row dipilih (bukan
  // absolute-position per baris) supaya <table> asli + sticky header + freeze
  // kolom pertama + resize/drag kolom yg sudah ada TETAP jalan apa adanya.
  const scrollRef = useRef<HTMLDivElement>(null);
  const tableRows = table.getRowModel().rows;

  useEffect(() => {
    onVisibleRowsChange?.(tableRows.map((r) => r.original));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tableRows]);

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    // Tinggi baris bisa beda2 (mis. Remark panjang yg wrap ke beberapa baris,
    // lihat `word-break`/`overflow-wrap` di table.data-table td pada
    // app.css) -- estimateSize cuma tebakan awal, tinggi asli tiap baris
    // diukur ulang via `measureElement` (ref di setiap <tr>) di bawah.
    estimateSize: () => 37,
    overscan: 10,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const paddingBottom = virtualRows.length > 0 ? rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end : 0;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
        <div className="flex flex-wrap items-end gap-2">
          {toolbarExtraLeft}
          <div style={{ position: "relative" }}>
            <button className={`btn ${showColumnPanel ? "" : "btn-outline"}`} type="button" onClick={() => setShowColumnPanel((s) => !s)}>
              ☰ Kolom
            </button>
            {showColumnPanel && (
              <div
                className="panel"
                style={{
                  position: "absolute",
                  top: "calc(100% + 4px)",
                  left: 0,
                  zIndex: 20,
                  minWidth: 220,
                  maxHeight: 320,
                  overflowY: "auto",
                  padding: 10,
                }}
              >
                {table.getAllLeafColumns().map((col) => (
                  <label key={col.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 2px", fontSize: "0.85rem" }}>
                    <input type="checkbox" checked={col.getIsVisible()} onChange={col.getToggleVisibilityHandler()} />
                    {String(col.columnDef.header)}
                  </label>
                ))}
              </div>
            )}
          </div>
          <button className={`btn ${showFilters ? "" : "btn-outline"}`} type="button" onClick={() => setShowFilters((s) => !s)}>
            🔍 Filter
          </button>
          <button className="btn btn-outline" type="button" onClick={resetColumns}>
            ↺ Reset Kolom
          </button>
        </div>
        <div className="flex items-end gap-2">
          {toolbarExtra}
          {exportFileName && (
            <button className="btn btn-outline" onClick={() => exportToCsv(exportFileName, csvColumns, rows)} disabled={rows.length === 0}>
              ⭳ Export CSV
            </button>
          )}
        </div>
      </div>

      {toolbarSecondRow && <div className="mb-3 flex flex-wrap items-end gap-2">{toolbarSecondRow}</div>}

      {/*
        Scroll container dibatasi tinggi (max-h) supaya scrollbar horizontal
        SELALU kelihatan tanpa harus scroll ke baris paling bawah dulu --
        mirip Excel yg header + scrollbar tetap "nempel" walau datanya banyak.
        Header dibuat sticky (position: sticky di tiap <th>) supaya ikut
        nempel di atas saat scroll vertikal.
      */}
      <div ref={scrollRef} className="overflow-auto rounded-lg border border-slate-200 max-h-[70vh]">
        <table className="data-table" style={{ width: table.getTotalSize(), tableLayout: "fixed" }}>
          <thead>
            <tr>
              {table.getHeaderGroups()[0].headers.map((header, headerIdx) => {
                const isFrozen = freezeFirstColumn && headerIdx === 0;
                return (
                <th
                  key={header.id}
                  style={{
                    width: header.getSize(),
                    position: "sticky",
                    top: 0,
                    left: isFrozen ? 0 : undefined,
                    zIndex: isFrozen ? 3 : 2,
                    userSelect: "none",
                    boxShadow: isFrozen ? "2px 0 4px -2px rgba(0,0,0,0.15)" : undefined,
                  }}
                  draggable
                  onDragStart={() => setDraggedCol(header.column.id)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => handleDrop(header.column.id)}
                >
                  <div
                    style={{ cursor: "pointer", display: "flex", alignItems: "center", gap: 4, paddingRight: 8 }}
                    onClick={header.column.getToggleSortingHandler()}
                    title="Klik utk sort, drag utk pindah kolom"
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                      {flexRender(header.column.columnDef.header, header.getContext())}
                    </span>
                    <span style={{ fontSize: "0.7rem" }}>
                      {{ asc: "▲", desc: "▼" }[header.column.getIsSorted() as string] ?? ""}
                    </span>
                  </div>
                  {showFilters &&
                    (() => {
                      const original = columns.find((c) => c.key === header.column.id);
                      if (original?.filterOptions) {
                        const options = autoFilterOptions[header.column.id] ?? [];
                        return (
                          <select
                            value={(header.column.getFilterValue() as string) ?? ""}
                            onChange={(e) => header.column.setFilterValue(e.target.value || undefined)}
                            onClick={(e) => e.stopPropagation()}
                            style={{ width: "100%", marginTop: 4, fontSize: "0.75rem", padding: "2px 2px" }}
                          >
                            <option value="">Semua</option>
                            {options.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        );
                      }
                      return (
                        <input
                          value={(header.column.getFilterValue() as string) ?? ""}
                          onChange={(e) => header.column.setFilterValue(e.target.value)}
                          onClick={(e) => e.stopPropagation()}
                          placeholder={original?.filterNumeric ? "mis. <25 atau >=50" : "Filter..."}
                          title={original?.filterNumeric ? 'Boleh pakai operator: <25, <=25, >25, >=25, =25 (boleh diakhiri "%")' : undefined}
                          style={{ width: "100%", marginTop: 4, fontSize: "0.75rem", padding: "2px 4px" }}
                        />
                      );
                    })()}
                  <div
                    onMouseDown={header.getResizeHandler()}
                    onTouchStart={header.getResizeHandler()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      autoFitColumn(header.column.id);
                    }}
                    title="Drag utk ubah lebar, dobel klik utk pas-kan otomatis ke isi kolom"
                    style={{
                      position: "absolute",
                      right: 0,
                      top: 0,
                      height: "100%",
                      width: 6,
                      cursor: "col-resize",
                      touchAction: "none",
                      background: header.column.getIsResizing() ? "#e11d48" : "transparent",
                    }}
                  />
                </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {paddingTop > 0 && (
              <tr aria-hidden style={{ height: paddingTop }}>
                <td colSpan={visibleCount} style={{ padding: 0, border: "none" }} />
              </tr>
            )}
            {virtualRows.map((virtualRow) => {
              const row = tableRows[virtualRow.index];
              // Zebra stripe dilepas (2026-08-04, instruksi eksplisit user: tabel
              // terasa "jadul"/padat) -- kolom frozen sekarang jatuh balik ke putih
              // polos, konsisten dgn `tbody tr` non-frozen yg juga sudah bg-white
              // di app.css (row dibedakan lewat hover highlight, bukan lagi garis
              // zebra), kecuali rowStyle halaman ybs eksplisit minta warna lain
              // (mis. highlight merah utk mesin "Terpakai" di Mesin Monitoring).
              const explicitBg = rowStyle?.(row.original)?.background as string | undefined;
              const frozenCellBg = explicitBg ?? "#ffffff";
              return (
                <tr
                  key={rowKey(row.original)}
                  data-index={virtualRow.index}
                  ref={rowVirtualizer.measureElement}
                  style={rowStyle?.(row.original)}
                >
                  {row.getVisibleCells().map((cell, cellIdx) => {
                    const isFrozen = freezeFirstColumn && cellIdx === 0;
                    return (
                      <td
                        key={cell.id}
                        style={{
                          width: cell.column.getSize(),
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          ...(isFrozen
                            ? {
                                position: "sticky",
                                left: 0,
                                zIndex: 1,
                                background: frozenCellBg,
                                boxShadow: "2px 0 4px -2px rgba(0,0,0,0.15)",
                              }
                            : undefined),
                        }}
                      >
                        {flexRender(cell.column.columnDef.cell, cell.getContext())}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
            {paddingBottom > 0 && (
              <tr aria-hidden style={{ height: paddingBottom }}>
                <td colSpan={visibleCount} style={{ padding: 0, border: "none" }} />
              </tr>
            )}
            {rows.length === 0 && (
              <tr>
                <td colSpan={visibleCount} className="py-8 text-center text-slate-400">
                  {emptyMessage}
                </td>
              </tr>
            )}
          </tbody>
          {footer && rows.length > 0 && (
            <tfoot>
              <tr>
                {table.getHeaderGroups()[0].headers.map((header, headerIdx) => {
                  const isFrozen = freezeFirstColumn && headerIdx === 0;
                  return (
                    <td
                      key={header.id}
                      style={{
                        width: header.getSize(),
                        fontWeight: 700,
                        background: "#f8fafc",
                        borderTop: "2px solid var(--border)",
                        position: isFrozen ? "sticky" : undefined,
                        left: isFrozen ? 0 : undefined,
                        boxShadow: isFrozen ? "2px 0 4px -2px rgba(0,0,0,0.15)" : undefined,
                      }}
                    >
                      {footer[header.column.id] ?? ""}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
      {openHeaderInfoKey &&
        (() => {
          const col = columns.find((c) => c.key === openHeaderInfoKey);
          if (!col?.headerTooltip) return null;
          return (
            <Modal title={`Cara menghitung: ${col.label}`} onClose={() => setOpenHeaderInfoKey(null)} width={560}>
              <p style={{ margin: 0, fontSize: "0.88rem", lineHeight: 1.6, whiteSpace: "pre-line" }}>{col.headerTooltip}</p>
            </Modal>
          );
        })()}
    </div>
  );
}
