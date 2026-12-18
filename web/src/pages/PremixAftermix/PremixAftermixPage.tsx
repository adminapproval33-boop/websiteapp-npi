import { FormEvent, KeyboardEvent, MouseEvent as ReactMouseEvent, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DndContext, DragEndEvent, DragOverlay, DragStartEvent, PointerSensor, pointerWithin, useDraggable, useSensor, useSensors } from "@dnd-kit/core";
import { api, ApiError } from "../../api/client";
import OrderLookup, { OrderRefData } from "../../components/OrderLookup";
import TankSelect, { isKnownTankCode, useTankLocationPlantMap, useTankOptions } from "../../components/TankSelect";
import IuPlantSelect from "../../components/IuPlantSelect";
import EmployeeNameSelect, {
  formatInputBy,
  isKnownEmployeeName,
  useEmployeeOptions,
  useNameSuggestions,
  normalizeMembers,
  displayNameWithNik,
  resolveEmployeeId,
  MemberEntry,
} from "../../components/EmployeeNameSelect";
import DataTable from "../../components/DataTable";
import WeeklyScheduleCalendar, {
  ScheduleEvent,
  buildEventDragId,
  dateKeyFromIso,
  parseDayDropId,
  parseInsertBeforeId,
} from "../../components/WeeklyScheduleCalendar";
import BookingEditModal from "../../components/BookingEditModal";
import Modal from "../../components/Modal";
import TankChangeConfirmDialog from "../../components/TankChangeConfirmDialog";
import { useTankChangeGuard } from "../../lib/useTankChangeGuard";
import { ExcelBlock, ExcelRow, ExcelField } from "../../components/ExcelGrid";
import { formatDateTime, toDateTimeLocalValue, toExcelDateTimeString, validateNotFutureDate } from "../../lib/datetime";
import { computeQtyPerMan } from "../../lib/qty";
import { useResizableColWidths } from "../../lib/useResizableColWidths";
import { handleExcelGridKeyNav } from "../../lib/excelGridNav";
import { useAuth } from "../../auth/AuthContext";
import { getMenuLevel } from "../../lib/menuAccess";

/** Lebar default (px) tiap kolom form Input Proses -- dipakai sbg fallback sebelum
 * user pernah drag-resize (lihat lib/useResizableColWidths). */
const PREMIX_AFTERMIX_COL_DEFAULT_WIDTHS: Record<string, number> = {
  order: 220,
  materialNumber: 200,
  materialDescription: 260,
  batch: 160,
  orderQty: 140,
  plant: 120,
  iuPlant: 160,
  codeTanki: 160,
  formReceived: 190,
  start: 190,
  finish: 190,
  spvProduksi: 180,
  leader: 180,
  qtyPerMan: 160,
  member: 180,
};

/** Urutan kolom per baris visual (utk snap-to-align saat drag-resize -- lihat
 * lib/useResizableColWidths). Harus cocok dgn urutan ExcelField di JSX di bawah. */
const PREMIX_AFTERMIX_COL_ROWS: string[][] = [
  ["order", "materialNumber", "materialDescription"],
  ["batch", "orderQty", "plant"],
  ["iuPlant", "codeTanki", "formReceived", "start", "finish"],
  ["spvProduksi", "leader", "qtyPerMan"],
  ["member"],
];

type Section = "PREMIX" | "AFTERMIX";

/** Baris antrian "PWO Schedule & Queue" -- khusus AFTERMIX, sumbernya History
 * Milling (bukan History Aftermix sendiri), lihat GET /premix-aftermix/aftermix-pwo-queue. */
interface QueueRow {
  order: string;
  materialNumber: string | null;
  materialDescription: string | null;
  batch: string | null;
  orderQty: string | null;
  plant: string | null;
  iuPlant: string;
  codeTanki1: string | null;
  codeTanki2: string | null;
  codeMesin: string | null;
  spvProduksi: string;
  leader: string | null;
  members: (string | MemberEntry)[] | null;
  qtyAct: string | null;
  formReceived: string | null;
  start: string | null;
  finish: string;
  remark: string | null;
}

/** Baris antrian "PWO Schedule & Queue" -- khusus PREMIX, sumbernya Master
 * Data Cooispi (Referensi Order/PO SAP-COOISPI), BUKAN History tahap
 * sebelumnya (Premix tahap pertama, tidak punya tahap sebelumnya) -- lihat
 * GET /premix-aftermix/premix-pwo-queue (2026-07-29). Cuma field referensi
 * dasar (belum ada data crew/tanki/tanggal krn belum pernah diproses sama
 * sekali). */
interface PremixQueueRow {
  order: string;
  materialNumber: string | null;
  materialDescription: string | null;
  batch: string | null;
  orderQty: string | null;
  plant: string | null;
  /** Terisi kalau Order ini sudah py baris Premix Form-Received-only (Start
   * belum diisi) -- Order itu TETAP di antrian ini sampai Start terisi,
   * lihat GET /premix-aftermix/premix-pwo-queue (direvisi 2026-07-30). */
  formReceived: string | null;
}

interface LogRow {
  id: number;
  timestamp: string;
  order: string;
  materialNumber: string | null;
  materialDescription: string | null;
  batch: string;
  orderQty: string | null;
  plant: string | null;
  iuPlant: string | null;
  spvProduksi: string;
  spvProduksiNik: string | null;
  members: (string | MemberEntry)[] | null;
  qtyPerMan: string | null;
  start: string | null;
  leader: string | null;
  leaderNik: string | null;
  finish: string | null;
  codeTanki: string;
  formReceived: string | null;
  remark: string | null;
  inputBy: string;
  attachments: { id: number; fileName: string; filePath: string }[];
}

const emptyForm = {
  order: "",
  materialNumber: "",
  materialDescription: "",
  batch: "",
  orderQty: "",
  plant: "",
  iuPlant: "",
  spvProduksi: "",
  spvProduksiNik: null as string | null,
  members: [] as MemberEntry[],
  qtyPerMan: "",
  start: "",
  leader: "",
  leaderNik: null as string | null,
  finish: "",
  codeTanki: "",
  formReceived: "",
  remark: "",
};

/** Info minimal 1 Order antrian yg dibutuhkan utk drag-drop penjadwalan
 * (2026-08-05, instruksi eksplisit user) -- subset field yg sama-sama ada di
 * `PremixQueueRow` maupun `QueueRow` (AFTERMIX). */
interface DraggableQueueInfo {
  order: string;
  materialNumber: string | null;
  materialDescription: string | null;
  batch: string | null;
}

/** 1 "chip" Order yg bisa di-drag dari strip Queue ke grid Kalender
 * (2026-08-05, instruksi eksplisit user, revisi dari versi awal klik tombol
 * "Jadwalkan" 2026-08-04). ID drag-nya `queue:<order>` -- unik per Order,
 * beda namespace dari ID kartu jadwal yg sudah ada (`event:<id>`, lihat
 * WeeklyScheduleCalendar.tsx) supaya onDragEnd bisa bedakan "Order baru dari
 * Queue" vs "kartu lama yg mau di-reschedule" lewat `active.data.current.type`. */
function buildQueueDragId(order: string): string {
  return `queue:${order}`;
}

/** %GR>80% (termasuk sentinel Teco/cancel SAP, %GR persis 9999%) -- SAMA
 * PERSIS ambang & parsing `isActuallyDone` di ProductionOrderDashboardPage.tsx
 * & `DONE_PCT_GR_THRESHOLD` di server lib/pctGr.ts/lib/tankBooking.ts (JANGAN
 * diubah salah satu tanpa yg lain -- server & web beda package, jadi ambang
 * ini DIDUPLIKASI manual di sini, bukan di-import). Dipakai popup "Booking
 * Tanki" (2026-12-17, instruksi eksplisit user -- laporan nyata Code Tanki
 * TA.01800.052 tidak bisa dibooking krn Order yg diketik ternyata %GR-nya
 * sudah >95%/Teco, tapi sebelumnya tidak ada pemberitahuan apapun --
 * booking-nya langsung gugur begitu disimpan, tampak spt "tidak bisa
 * dibooking" tanpa penjelasan). Ambang direvisi dari >95% ke >80%
 * (2026-12-18, instruksi eksplisit user -- kesepakatan grup WhatsApp "Tank
 * Booking System - PBI": GR>80% tanki langsung dianggap kosong). */
function isOrderDoneOrTeco(pctGR: string | null | undefined): boolean {
  if (!pctGR) return false;
  const n = Number(pctGR.replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) && n > 80;
}

function DraggableQueueChip({
  row,
  selected,
  onToggleSelect,
}: {
  row: DraggableQueueInfo;
  selected: boolean;
  onToggleSelect: (dragId: string, e: ReactMouseEvent) => void;
}) {
  const dragId = buildQueueDragId(row.order);
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: dragId,
    data: { type: "queue" as const, row },
  });
  return (
    <div
      ref={setNodeRef}
      {...listeners}
      {...attributes}
      onClick={(e) => onToggleSelect(dragId, e)}
      title={`${row.order} — ${row.materialDescription ?? ""} (tarik ke Kalender utk menjadwalkan, Ctrl+Klik utk pilih banyak sekaligus)`}
      style={{
        flex: "0 0 auto",
        border: "1px solid var(--border)",
        borderRadius: 6,
        padding: "6px 10px",
        background: "var(--panel-bg, #fff)",
        cursor: "grab",
        touchAction: "none",
        opacity: isDragging ? 0.4 : 1,
        boxShadow: selected ? "0 0 0 2px #4338ca" : undefined,
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        maxWidth: 200,
      }}
    >
      <div style={{ fontSize: "0.78rem", fontWeight: 700, color: "var(--navy-dark)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {row.order}
      </div>
      <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {row.materialDescription ?? row.batch ?? ""}
      </div>
    </div>
  );
}

export default function PremixAftermixPage({
  section,
  title,
  embedded = false,
  initialOrder,
  onSaved,
}: {
  section: Section;
  title: string;
  /** Mode ringkas dipakai pop-up "Tahap Selanjutnya" di Production Order
   * Monitoring (2026-07-31, instruksi eksplisit user) -- sembunyikan
   * tab-switcher History/PWO Queue, cuma tampilkan form Input. Halaman biasa
   * (/planning/premix, /planning/aftermix) TIDAK pakai prop ini sama sekali,
   * jadi perilakunya tidak berubah. */
  embedded?: boolean;
  /** Order yg langsung di-lookup otomatis begitu komponen ini mount --
   * dipakai bareng `embedded`, meniru persis apa yg terjadi kalau user
   * ngetik Order lalu Enter/blur di OrderLookup biasa. */
  initialOrder?: string;
  /** Dipanggil SETELAH save sukses (di luar behavior normal spt setMessage) --
   * dipakai pop-up utk nutup diri sendiri & refresh Dashboard. */
  onSaved?: () => void;
}) {
  const { user } = useAuth();
  const isViewOnly = getMenuLevel(user, section === "PREMIX" ? "premix" : "aftermix") === "VIEW";
  // Akses booking tanki (2026-11-16, instruksi eksplisit user) -- SATU key
  // "bookingScheduleTanki" ini menggerbangi SEMUA jalan booking di halaman
  // ini: klik kartu Kalender (BookingEditModal) & "+Input Manual Schedule"
  // (SEKARANG selalu booking jg, Code Tanki wajib). Lihat komentar lengkap
  // di tankManualInput.routes.ts & MaterialFlowPanel.tsx (Info Proses
  // "Booking", gerbang yg sama).
  const bookingAccessLevel = getMenuLevel(user, "bookingScheduleTanki");
  const { data: employees } = useEmployeeOptions();
  const { data: spvSuggestions } = useNameSuggestions("premixAftermix", "spv", section);
  const { data: leaderSuggestions } = useNameSuggestions("premixAftermix", "leader", section);
  const { data: memberSuggestions } = useNameSuggestions("premixAftermix", "member", section);
  const { data: tanks } = useTankOptions();
  // IU Plant popup "Booking Tanki" (2026-11-17, instruksi eksplisit user) --
  // LOOKUP dari kolom "Location / Plant" di Master Data » Daftar Code Tanki
  // begitu Code Tanki dipilih, GANTIKAN dropdown bebas IU Plant 1-6 yg
  // sebelumnya lepas dari tanki mana yg dipilih.
  const { data: tankLocationPlantMap } = useTankLocationPlantMap();
  const queryClient = useQueryClient();
  // "?tab=queue" di URL (mis. "/planning/premix?tab=queue") langsung buka tab
  // "PWO Schedule & Queue" begitu halaman dimuat (2026-11-03, instruksi
  // eksplisit user: tombol di Production Order Monitoring yg buka tab baru
  // langsung ke PWO Schedule & Queue Premix/Aftermix) -- tanpa param, perilaku
  // lama (default "history" utk view-only, "input" utk yg lain) tidak berubah.
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<"input" | "history" | "queue">(() =>
    searchParams.get("tab") === "queue" ? "queue" : isViewOnly ? "history" : "input"
  );
  const [form, setForm] = useState(emptyForm);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [memberNameInput, setMemberNameInput] = useState("");
  const [memberNikInput, setMemberNikInput] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const { pending: pendingTankChange, checkTankChange, confirmProceed: confirmTankChange, cancel: cancelTankChange } = useTankChangeGuard();
  const [search, setSearch] = useState("");
  const [queueSearch, setQueueSearch] = useState("");
  // Filter Code Tanki di PWO Schedule & Queue, Kalender view (2026-11-10,
  // instruksi eksplisit user -- supaya SPV/Leader bisa cek "tanki ini sudah
  // dipakai/dibooking Order apa saja" SEBELUM booking baru, bukan baru
  // ketahuan setelah bentrok, lihat laporan nyata "tanki 128/IU1 jumping"
  // krn 4 booking numpuk tanpa ada yg sadar). Dicocokkan ke `tankByOrder` di
  // bawah (dari daftar booking aktif section ini), BUKAN kolom Code Tanki
  // Milling (itu sudah bisa difilter lewat tombol "⌕ Filter" bawaan DataTable
  // di tampilan List, beda tanki/konteks dari booking Aftermix/Premix ini).
  const [queueTankFilter, setQueueTankFilter] = useState("");
  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { widths: colWidths, beginResize, guideX, reset: resetColWidths } = useResizableColWidths(
    PREMIX_AFTERMIX_COL_DEFAULT_WIDTHS,
    `premixAftermixColWidths-${section}`,
    PREMIX_AFTERMIX_COL_ROWS
  );
  /** Navigasi panah ala Excel antar ExcelField -- lihat lib/excelGridNav.ts. */
  const gridNav = (key: string) => ({ navKey: key, onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => handleExcelGridKeyNav(e, PREMIX_AFTERMIX_COL_ROWS) });

  const historyQuery = useQuery({
    queryKey: ["premix-aftermix-history", section],
    queryFn: () =>
      api.get<{ success: boolean; data: LogRow[] }>(`/premix-aftermix/history?section=${section}`).then((r) => r.data),
    // Mode "embedded" (pop-up "Tahap Selanjutnya", 2026-07-31) cuma
    // nampilin form Input, History/Queue tidak pernah dirender -- jadi tidak
    // perlu ikut fetch percuma di background.
    enabled: !embedded,
  });

  // Antrian "PWO Schedule & Queue" AFTERMIX (sumbernya History Milling) --
  // sengaja `enabled: section === "AFTERMIX"` supaya halaman Premix tidak
  // ikut fetch endpoint ini percuma.
  const queueQuery = useQuery({
    queryKey: ["aftermix-pwo-queue"],
    queryFn: () => api.get<{ success: boolean; data: QueueRow[] }>("/premix-aftermix/aftermix-pwo-queue").then((r) => r.data),
    enabled: !embedded && section === "AFTERMIX",
  });

  // Antrian "PWO Schedule & Queue" PREMIX (sumbernya Master Data Cooispi,
  // BUKAN History tahap sebelumnya -- Premix tahap pertama), lihat GET
  // /premix-aftermix/premix-pwo-queue (2026-07-29). `enabled: section ===
  // "PREMIX"` supaya halaman Aftermix tidak ikut fetch endpoint ini percuma.
  const premixQueueQuery = useQuery({
    queryKey: ["premix-pwo-queue"],
    queryFn: () => api.get<{ success: boolean; data: PremixQueueRow[] }>("/premix-aftermix/premix-pwo-queue").then((r) => r.data),
    enabled: !embedded && section === "PREMIX",
  });

  // Kalender mingguan "PWO Schedule & Queue" (2026-08-04, instruksi eksplisit
  // user, niru referensi Dribbble "Task Management Dashboard Schedule
  // Experience") -- TAMBAHAN di samping tabel antrian yg sudah ada (toggle
  // List/Kalender), bukan pengganti. Versi awal: klik tombol "Jadwalkan" ->
  // modal pilih tanggal & jam. 2026-08-05 DISEDERHANAKAN (instruksi eksplisit
  // user: "menu jam tidak perlu, cukup list & nomor urutan") jadi drag-drop
  // Queue -> hari (tanpa jam), modal "Jadwalkan" TETAP ada sbg alternatif
  // non-drag tapi cuma pilih tanggal.
  // "?tab=queue" (lihat `tab` di atas) SEKALIGUS langsung buka versi
  // "Kalender" (bukan default "List"), 2026-11-03 instruksi eksplisit user:
  // tombol "PWO Schedule & Queue" di Production Order Monitoring harus
  // langsung mentrigger versi Kalender, bukan List biasa.
  const [queueView, setQueueView] = useState<"list" | "calendar">(() => (searchParams.get("tab") === "queue" ? "calendar" : "list"));
  const [scheduleTarget, setScheduleTarget] = useState<{
    order: string;
    materialNumber: string | null;
    materialDescription: string | null;
    batch: string | null;
  } | null>(null);
  const [scheduleDate, setScheduleDate] = useState("");
  const [scheduleError, setScheduleError] = useState("");
  /** Kartu Kalender yg di-double-click -> buka popup Booking Tanki (2026-10-20,
   * instruksi eksplisit user). */
  const [bookingEv, setBookingEv] = useState<ScheduleEvent | null>(null);
  // Klik kartu Kalender tidak boleh membuka BookingEditModal sama sekali
  // kalau akses Hide utk "bookingScheduleTanki" (konsisten dgn pola Hide =
  // sembunyikan fitur sepenuhnya); kalau View, modal tetap terbuka tapi
  // read-only (lihat prop `readOnly` di pemanggilan BookingEditModal di
  // bawah).
  const handleOpenBooking = bookingAccessLevel === "HIDE" ? () => {} : setBookingEv;

  const pwoScheduleQuery = useQuery({
    queryKey: ["pwo-schedule", section],
    queryFn: () => api.get<{ success: boolean; data: ScheduleEvent[] }>(`/premix-aftermix/pwo-schedule?section=${section}`).then((r) => r.data),
    enabled: !embedded,
  });

  /** Order yg sudah punya jadwal (muncul di Kalender) -- dipakai supaya strip
   * Queue di mode Kalender TIDAK lagi menampilkan Order yg sudah dijadwalkan
   * (2026-08-05, instruksi eksplisit user: sebelumnya Order yg sudah
   * dijadwalkan tetap kelihatan di strip atas, bikin bingung dikira ada
   * batasan jumlah). Cuma memfilter strip drag-chip, BUKAN tabel List biasa
   * (List tetap tampilkan semua antrian apa adanya, krn dipakai jg utk aksi
   * lain spt "Input Premix"/"Input Aftermix" yg tidak terkait status jadwal). */
  const scheduledOrders = useMemo(() => new Set((pwoScheduleQuery.data ?? []).map((e) => e.order)), [pwoScheduleQuery.data]);

  // Dipindah ke sini (2026-12-17, dari dekat `manualScheduleForm` di bawah) --
  // `bookingListAllQuery` tepat di bawah ini butuh flag ini utk `enabled`,
  // JADI HARUS dideklarasikan SEBELUM query itu (urutan eksekusi top-to-bottom
  // dlm 1 render, bukan cuma soal urutan Hook) -- lihat komentar lengkap
  // "+Input Manual Schedule" di dekat `manualScheduleForm`.
  const [manualScheduleOpen, setManualScheduleOpen] = useState(false);

  /** Order yg BARU di-drag dari "List Antrian" ke kolom hari Kalender (2026-12-18,
   * instruksi eksplisit user) -- WAJIB langsung dibooking tanki, sama pola dgn
   * "Jadwal Pengerjaan" Maintenance: begitu drag berhasil, popup "Booking
   * Tanki" otomatis kebuka (lihat handleDragEnd di bawah) dgn `id` baris
   * PwoSchedule yg BARU dibuat drag ini tersimpan di sini. Kalau popup
   * ditutup TANPA berhasil Simpan Booking (Code Tanki terisi), baris itu
   * DIHAPUS lagi (reuse deleteScheduleMutation, SAMA endpoint dgn tombol ✕
   * kartu) supaya Order-nya balik ke "List Antrian" -- bukan nyangkut jadi
   * kartu "zombie" tanpa tanki spt root cause laporan nyata 12 Order di
   * Premix+Aftermix (2026-12-18, lihat cleanupReleasedBookings di server
   * lib/tankBooking.ts). null = bukan hasil drag baru (popup dibuka manual
   * lewat tombol "+Booking Tanki" spt biasa, TIDAK ada apa pun yg perlu
   * di-revert kalau ditutup). */
  const [pendingTankGateSchedule, setPendingTankGateSchedule] = useState<{ id: string; order: string } | null>(null);

  // Semua booking AKTIF section ini (2026-11-10, instruksi eksplisit user) --
  // `order` dikosongkan di GET /booking supaya server mengembalikan booking
  // SEMUA Order (bukan cuma 1), dipakai bangun peta Order -> Code Tanki utk
  // filter "Code Tanki" di Kalender di bawah. Cuma di-fetch pas Kalender
  // kebuka (`queueView === "calendar"`) -- List view sudah py filter sendiri
  // lewat tombol "⌕ Filter" bawaan DataTable di kolom Code Tanki Milling.
  const bookingListAllQuery = useQuery({
    queryKey: ["tank-booking-list-all", section],
    queryFn: () =>
      api
        .get<{ success: boolean; data: { order: string; codeTanki: string }[] }>(`/tank-manual-input/booking?section=${section}`)
        .then((r) => r.data),
    // `|| manualScheduleOpen` (2026-12-17, instruksi eksplisit user) -- dulu
    // cuma di-fetch pas Kalender kebuka, SEKARANG ikut di-fetch begitu popup
    // "+Booking Tanki" kebuka jg, supaya tombol "Batal Booking" di popup itu
    // bisa langsung tahu Code Tanki yg sedang diketik itu sudah dibooking
    // Order apa TANPA perlu nunggu user klik Simpan dulu (lihat
    // `conflictingOrderForTypedTank` di bawah).
    enabled: !embedded && (queueView === "calendar" || manualScheduleOpen),
  });
  const tankByOrder = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const b of bookingListAllQuery.data ?? []) {
      const set = map.get(b.order) ?? new Set<string>();
      set.add(b.codeTanki);
      map.set(b.order, set);
    }
    return map;
  }, [bookingListAllQuery.data]);
  function matchesQueueTankFilter(order: string): boolean {
    const needle = queueTankFilter.trim().toLowerCase();
    if (!needle) return true;
    const set = tankByOrder.get(order);
    if (!set) return false;
    for (const code of set) if (code.toLowerCase().includes(needle)) return true;
    return false;
  }

  const scheduleMutation = useMutation({
    mutationFn: () => {
      if (!scheduleTarget) return Promise.reject(new Error("Tidak ada Order yang dipilih."));
      return api.post("/premix-aftermix/pwo-schedule", {
        order: scheduleTarget.order,
        section,
        materialNumber: scheduleTarget.materialNumber ?? "",
        materialDescription: scheduleTarget.materialDescription ?? "",
        batch: scheduleTarget.batch ?? "",
        scheduledDate: scheduleDate,
      });
    },
    onSuccess: () => {
      setScheduleError("");
      // Jadwalkan lewat dialog ini bisa ikut menggeser "Rencana Mulai" booking
      // tanki yg sudah ada (lihat sync di POST /pwo-schedule) -- invalidate
      // query booking-nya jg, supaya popup Booking Tanki langsung tampil
      // tanggal baru begitu dibuka lagi TANPA perlu refresh manual (2026-10-20,
      // bugfix instruksi eksplisit user).
      if (scheduleTarget) queryClient.invalidateQueries({ queryKey: ["tank-booking-list", scheduleTarget.order] });
      setScheduleTarget(null);
      queryClient.invalidateQueries({ queryKey: ["pwo-schedule", section] });
    },
    onError: (err) => setScheduleError(err instanceof ApiError ? err.message : "Gagal menyimpan jadwal."),
  });

  /** "+Input Manual Schedule" (2026-11-03, instruksi eksplisit user) -- Order
   * yg sudah diputuskan MRP tapi BELUM kedapatan di Master Data COOISPI
   * (COOISPI cuma di-import 2x/hari, jam 18:00 & 08:00, sedangkan MRP efektif
   * menjadwal siang hari jam 10:00-16:00 -- ada jeda Order itu "tidak
   * kelihatan" di app). Reuse endpoint POST /pwo-schedule yg SAMA dgn
   * drag-drop/"Jadwalkan" (lihat scheduleSchema di premixAftermix.routes.ts:
   * TIDAK mensyaratkan Order sudah ada di MasterOrder), bedanya di sini Order/
   * Material Number/Material Description/Batch diketik manual (bukan dari
   * baris antrian yg sudah ada). Begitu COOISPI sync berikutnya jalan & Order
   * ini kedapatan di Master Data, Code Tanki/Today-ATP otomatis ikut muncul
   * (live-join by Order, lihat GET /pwo-schedule) tanpa langkah tambahan.
   */
  const [manualScheduleForm, setManualScheduleForm] = useState({
    order: "",
    materialNumber: "",
    materialDescription: "",
    batch: "",
    // Order Qty & Plant (2026-11-17, instruksi eksplisit user: format popup
    // disamakan dgn BookingEditModal.tsx) -- READ-ONLY, otomatis terisi dari
    // lookup Referensi Order/PO kalau Order-nya ketemu, kosong kalau tidak
    // (TIDAK ikut validasi wajib, sama pola dgn BookingEditModal yg jg cuma
    // tampilan, tidak pernah diedit manual).
    orderQty: "",
    plant: "",
    scheduledDate: toDateTimeLocalValue(new Date()),
    // SEMUA field termasuk Code Tanki WAJIB diisi (2026-11-16, instruksi
    // eksplisit user: tolak Save + tampilkan warning kalau ada yg kosong --
    // revisi dari versi awal 2026-11-03 yg Code Tanki-nya opsional).
    codeTanki: "",
    // Catatan (2026-11-17) -- OPSIONAL, sama pola dgn field "Catatan" di
    // BookingEditModal.tsx, TIDAK ikut validasi wajib.
    note: "",
  });
  const [manualScheduleError, setManualScheduleError] = useState("");
  /** True kalau Order yg diketik di popup Booking Tanki TIDAK ketemu di
   * Referensi Order/PO (SAP-COOISPI) -- 2026-11-17, instruksi eksplisit user:
   * tampilkan pemberitahuan supaya user isi manual Material Number/Batch/
   * Material Description, bukan cuma diam2 membiarkan field itu kosong. */
  const [manualScheduleOrderNotFound, setManualScheduleOrderNotFound] = useState(false);
  /** Popup pemberitahuan "Order ini %GR>95%/Teco, tidak bisa dibooking"
   * (2026-12-17, instruksi eksplisit user) -- diisi nomor Order & %GR mentah
   * (utk ditampilkan apa adanya) begitu `isOrderDoneOrTeco` true di `onFound`
   * OrderLookup popup ini; null = popup tidak tampil. Order field DIKOSONGKAN
   * lagi begitu popup ini muncul (lihat onFound di bawah) -- "tidak bisa
   * dibooking" brarti Order itu BENAR2 ditolak, bukan cuma diperingatkan tapi
   * tetap bisa lanjut spt `manualScheduleConflict`. */
  const [manualScheduleOrderDone, setManualScheduleOrderDone] = useState<{ order: string; pctGR: string } | null>(null);
  /** "Booked By" popup Booking Tanki -- sama persis logic bookedByLabel di
   * BookingEditModal.tsx (nama user yg login SEKARANG, krn booking ini pasti
   * baru dibuat, bukan diedit). */
  const manualScheduleBookedByLabel = user
    ? (() => {
        const formatted = formatInputBy(employees, user.nik);
        return formatted === user.nik ? `${user.name} (${user.nik})` : formatted;
      })()
    : "-";
  /** IU Plant popup "Booking Tanki" (2026-11-17, instruksi eksplisit user) --
   * LOOKUP dari kolom "Location / Plant" Master Data Tanki berdasarkan Code
   * Tanki yg sedang diisi, BUKAN pilihan manual lagi. */
  const manualScheduleIuPlant = tankLocationPlantMap?.get(manualScheduleForm.codeTanki.trim()) ?? "";

  /** Order yg SEDANG aktif membooking Code Tanki yg lagi diketik di popup
   * "+Booking Tanki" (2026-12-17, instruksi eksplisit user: tombol "Batal
   * Booking" harus SELALU tampil di popup, bukan cuma muncul begitu
   * peringatan 409 sudah terjadi) -- null kalau Code Tanki kosong/belum
   * dibooking siapa pun/cuma dibooking Order yg sedang diisi sendiri (bukan
   * konflik beneran). Dibangun dari `bookingListAllQuery` yg SEKARANG ikut
   * di-fetch begitu popup ini kebuka (lihat `enabled` di atas) -- jadi tombol
   * "Batal Booking" di baris tombol utama popup sudah tahu APA yg mau
   * dibatalkan TANPA perlu menunggu klik Simpan & respons 409 dulu. */
  const conflictingOrderForTypedTank = useMemo(() => {
    const code = manualScheduleForm.codeTanki.trim();
    if (!code) return null;
    const match = (bookingListAllQuery.data ?? []).find((b) => b.codeTanki === code && b.order !== manualScheduleForm.order.trim());
    return match?.order ?? null;
  }, [bookingListAllQuery.data, manualScheduleForm.codeTanki, manualScheduleForm.order]);

  /** Validasi semua field WAJIB diisi sblm Save (2026-11-16, instruksi
   * eksplisit user) -- dicek saat klik tombol, BUKAN cuma disable tombolnya
   * diam2, supaya user benar2 lihat pesan kenapa ditolak. */
  function validateManualSchedule(): string | null {
    const f = manualScheduleForm;
    if (!f.order.trim()) return "Order wajib diisi.";
    if (!f.materialNumber.trim()) return "Material Number wajib diisi.";
    if (!f.batch.trim()) return "Batch wajib diisi.";
    if (!f.materialDescription.trim()) return "Material Description wajib diisi.";
    // Order Qty & Plant (2026-11-17, instruksi eksplisit user) -- SEKARANG
    // ikut WAJIB diisi, samakan dgn popup edit booking (BookingEditModal.tsx).
    if (!f.orderQty.trim()) return "Order Qty (KG) wajib diisi.";
    if (!f.plant.trim()) return "Plant wajib diisi.";
    if (!f.scheduledDate) return "Rencana Mulai wajib diisi.";
    if (!f.codeTanki.trim()) return "Code Tanki wajib diisi.";
    if (!isKnownTankCode(tanks, f.codeTanki)) return "Code Tanki tidak ditemukan di Master Data Tanki. Pilih dari daftar saran.";
    return null;
  }

  /** Peringatan "tanki sudah dibooking Order lain" (2026-11-17, instruksi
   * eksplisit user -- bug ditemukan: sebelumnya respons 409 ini cuma
   * ditampilkan sbg teks error polos, TANPA tombol "Tetap Lanjutkan", jadi
   * user mentok tidak bisa booking sama sekali walau memang sengaja mau
   * numpuk booking di tanki yg sama). Sama pola dgn BookingEditModal.tsx. */
  const [manualScheduleConflict, setManualScheduleConflict] = useState<{ order: string; plannedStart: string | null } | null>(null);

  /** Tombol "Batal Booking" (2026-12-17, instruksi eksplisit user -- REVISI:
   * SEKARANG SELALU tampil di baris tombol utama popup, BUKAN cuma muncul
   * begitu peringatan konflik (409) sudah terjadi lebih dulu) -- membatalkan
   * booking Order LAIN yg masih aktif di Code Tanki yg sedang diisi (reuse
   * POST /booking/cancel, endpoint yg sama dgn tombol "Batalkan" di
   * MaterialFlowPanel.tsx), BUKAN sekadar menutup peringatan. Terima `order`
   * eksplisit (BUKAN cuma baca manualScheduleConflict) spy bisa dipanggil DUA
   * jalur: (a) reaktif dari peringatan konflik begitu Simpan ditolak 409, (b)
   * proaktif dari tombol utama begitu codeTanki yg diketik SUDAH KETAHUAN
   * sedang dibooking Order lain (lihat `conflictingOrderForTypedTank` di
   * bawah, dibangun dari `bookingListAllQuery` yg SEKARANG ikut di-fetch
   * begitu modal ini kebuka, bukan cuma pas Kalender kebuka). Begitu berhasil,
   * konflik otomatis hilang & booking yg SEDANG diisi langsung disubmit ulang
   * (user tidak perlu klik "Simpan Perubahan" 2x). */
  const cancelConflictBookingMutation = useMutation({
    mutationFn: (order: string) => api.post("/tank-manual-input/booking/cancel", { order, codeTanki: manualScheduleForm.codeTanki.trim() }),
    onSuccess: () => {
      setManualScheduleConflict(null);
      queryClient.invalidateQueries({ queryKey: ["tank-status"] });
      queryClient.invalidateQueries({ queryKey: ["tank-booking-list-all", section] });
      manualScheduleMutation.mutate(false);
    },
    onError: (err) => setManualScheduleError(err instanceof ApiError ? err.message : "Gagal membatalkan booking tanki yg lama."),
  });

  const manualScheduleMutation = useMutation({
    mutationFn: (force?: boolean) => {
      // Code Tanki sekarang WAJIB (lihat validateManualSchedule di atas), jadi
      // SELALU lewat POST /booking (yg otomatis bikin jadwal Kalender-nya jg
      // lewat syncPwoScheduleFromPlannedStart, lihat komentar di
      // tankManualInput.routes.ts) -- 1 Order langsung kelihatan di KEDUA menu
      // (Kalender & Tank Monitoring) sekali submit. Jalur "jadwal polos tanpa
      // booking" (POST /pwo-schedule) sudah tidak lagi bisa dicapai dari form
      // ini (2026-11-16, instruksi eksplisit user).
      return api.post("/tank-manual-input/booking", {
        section,
        order: manualScheduleForm.order.trim(),
        materialNumber: manualScheduleForm.materialNumber.trim(),
        materialDescription: manualScheduleForm.materialDescription.trim(),
        batch: manualScheduleForm.batch.trim(),
        orderQty: manualScheduleForm.orderQty.trim(),
        plant: manualScheduleForm.plant.trim(),
        iuPlant: manualScheduleIuPlant || undefined,
        codeTanki: manualScheduleForm.codeTanki.trim(),
        plannedStart: manualScheduleForm.scheduledDate,
        note: manualScheduleForm.note.trim() || undefined,
        force: force || undefined,
      });
    },
    onSuccess: () => {
      setManualScheduleError("");
      setManualScheduleConflict(null);
      setManualScheduleOpen(false);
      setManualScheduleForm({
        order: "",
        materialNumber: "",
        materialDescription: "",
        batch: "",
        orderQty: "",
        plant: "",
        scheduledDate: toDateTimeLocalValue(new Date()),
        codeTanki: "",
        note: "",
      });
      setManualScheduleOrderNotFound(false);
      // Simpan BERHASIL -- Code Tanki sudah terisi, tidak ada apa pun yg perlu
      // di-revert kalau gate ini dari drag Queue (lihat pendingTankGateSchedule).
      setPendingTankGateSchedule(null);
      queryClient.invalidateQueries({ queryKey: ["pwo-schedule", section] });
      queryClient.invalidateQueries({ queryKey: ["tank-status"] });
      // Bugfix (2026-11-17, laporan nyata user) -- SEBELUMNYA query ini tidak
      // ikut di-invalidate, jadi "Filter Code Tanki" di Kalender memakai data
      // booking BASI (tidak termasuk booking yg baru saja dibuat) sampai
      // halaman di-reload manual. `tankByOrder` (dipakai matchesQueueTankFilter)
      // dibangun dari query ini.
      queryClient.invalidateQueries({ queryKey: ["tank-booking-list-all", section] });
    },
    onError: (err) => {
      // Respons 409 TANK_ALREADY_BOOKED -- peringatan, bukan error fatal
      // (lihat komentar `manualScheduleConflict` di atas & POST /booking di
      // server utk detail lengkapnya).
      if (err instanceof ApiError && err.status === 409 && (err.body as { code?: string })?.code === "TANK_ALREADY_BOOKED") {
        setManualScheduleConflict((err.body as { conflict: { order: string; plannedStart: string | null } }).conflict);
        setManualScheduleError("");
        return;
      }
      setManualScheduleConflict(null);
      setManualScheduleError(err instanceof ApiError ? err.message : "Gagal menyimpan jadwal manual.");
    },
  });

  /** Tutup popup "Booking Tanki" (tombol "Tutup" / klik luar modal) -- kalau
   * popup ini kebuka krn gate drag-dari-Queue WAJIB (`pendingTankGateSchedule`
   * masih terisi, artinya belum berhasil Simpan Booking) HAPUS LAGI baris
   * PwoSchedule yg baru dibuat drag itu (reuse deleteScheduleMutation, SAMA
   * endpoint dgn tombol ✕ kartu -- ikut hapus booking jg kalau somehow sudah
   * sempat ada), supaya Order-nya balik ke "List Antrian", BUKAN nyangkut
   * jadi kartu tanpa tanki (2026-12-18, instruksi eksplisit user). Popup yg
   * dibuka manual lewat tombol "+Booking Tanki" (pendingTankGateSchedule
   * null) TIDAK menghapus apa pun -- perilaku lama, cuma menutup popup. */
  function closeManualScheduleModal() {
    if (pendingTankGateSchedule) {
      deleteScheduleMutation.mutate(pendingTankGateSchedule.id);
      setPendingTankGateSchedule(null);
    }
    setManualScheduleOpen(false);
    setManualScheduleError("");
  }

  function handleManualScheduleSave() {
    // Defense-in-depth (2026-11-16) -- tombol pemicunya sudah disembunyikan/
    // dinonaktifkan sesuai bookingAccessLevel, ini cuma jaga-jaga kalau
    // terpanggil lewat jalan lain.
    if (bookingAccessLevel === "HIDE" || bookingAccessLevel === "VIEW") return;
    const err = validateManualSchedule();
    if (err) {
      setManualScheduleError(err);
      return;
    }
    setManualScheduleError("");
    setManualScheduleConflict(null);
    manualScheduleMutation.mutate(false);
  }

  const deleteScheduleMutation = useMutation({
    mutationFn: (id: string) => api.delete(`/premix-aftermix/pwo-schedule/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["pwo-schedule", section] });
      // Tombol ✕ sekarang ikut menghapus booking tanki Order ini di backend
      // (2026-11-24, instruksi eksplisit user, lihat komentar DELETE
      // /pwo-schedule/:id) -- query ini jg harus ikut diinvalidate spy Tank
      // Monitoring/Code Tanki filter langsung update tanpa reload manual,
      // sama pola dgn bugfix tank-booking-list-all lain di file ini.
      queryClient.invalidateQueries({ queryKey: ["tank-booking-list-all", section] });
      queryClient.invalidateQueries({ queryKey: ["tank-status"] });
    },
  });

  // Reorder dalam 1 hari (tombol ▲▼ di WeeklyScheduleCalendar, 2026-08-05) --
  // kirim urutan ID final utk 1 hari sekaligus ke PUT /pwo-schedule/reorder.
  const reorderMutation = useMutation({
    mutationFn: (payload: { scheduledDate: string; orderedIds: string[] }) =>
      api.put("/premix-aftermix/pwo-schedule/reorder", { section, ...payload }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["pwo-schedule", section] }),
    onError: (err) => setScheduleError(err instanceof ApiError ? err.message : "Gagal menyimpan urutan."),
  });

  function handleReorderDay(dayEvents: ScheduleEvent[]) {
    if (dayEvents.length === 0) return;
    reorderMutation.mutate({ scheduledDate: dayEvents[0].scheduledDate, orderedIds: dayEvents.map((e) => e.id) });
  }

  // Drag-drop penjadwalan (2026-08-05, instruksi eksplisit user, revisi dari
  // versi awal "klik tombol Jadwalkan" 2026-08-04) -- reuse endpoint POST yg
  // SAMA dgn scheduleMutation di atas (upsert by order+section, jadi
  // otomatis jadi "pindah hari" kalau Order-nya sudah py jadwal). Mutation
  // terpisah (bukan pakai scheduleMutation) krn sumber datanya beda (payload
  // eksplisit dari drag event, bukan dari scheduleTarget/scheduleDate state
  // punya form modal).
  type ActiveDragInfo =
    | { kind: "single"; order: string; materialDescription: string | null; batch: string | null }
    | { kind: "multi"; count: number };
  const [activeDrag, setActiveDrag] = useState<ActiveDragInfo | null>(null);
  const dragSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));

  // Multi-select Ctrl+Klik (2026-08-05, instruksi eksplisit user: pilih
  // beberapa Order sekaligus lalu drag bareng) -- key-nya SAMA PERSIS dgn ID
  // drag dnd-kit (`queue:<order>` / `event:<id>`, lihat buildQueueDragId &
  // WeeklyScheduleCalendar.buildEventDragId), jadi onDragStart/onDragEnd
  // tinggal cek `selectedIds.has(String(active.id))` tanpa perlu mapping id
  // terpisah. Lintas strip Queue MAUPUN kartu kalender -- boleh campur.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  /** Pesan begitu drag multi-select (Ctrl+Klik beberapa kartu bareng) kena
   * tolak sebagian/seluruhnya krn Order BARU dari List Antrian WAJIB
   * dibooking tanki satu per satu (2026-12-18, instruksi eksplisit user:
   * tutup celah drag-bareng yg sebelumnya bisa bikin kartu Kalender tanpa
   * tanki -- lihat runMultiMove). Ditaruh sbg state sendiri (BUKAN reuse
   * `scheduleError`, yg cuma dirender di dalam Modal "Jadwalkan" terpisah &
   * tidak kelihatan sama sekali saat drag-drop) supaya pesannya PASTI
   * kelihatan tepat di atas strip "List Antrian"/Kalender, bukan ikut tenggelam. */
  const [multiMoveNotice, setMultiMoveNotice] = useState("");

  function toggleSelect(dragId: string, e: ReactMouseEvent) {
    if (!e.ctrlKey) return; // klik biasa (tanpa Ctrl) tidak melakukan apa-apa di kartu/chip ini
    e.preventDefault();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(dragId)) next.delete(dragId);
      else next.add(dragId);
      return next;
    });
  }

  const dragScheduleMutation = useMutation({
    mutationFn: (payload: {
      order: string;
      materialNumber: string | null;
      materialDescription: string | null;
      batch: string | null;
      scheduledDate: string;
    }) =>
      api.post<{ success: boolean; data: ScheduleEvent }>("/premix-aftermix/pwo-schedule", {
        order: payload.order,
        section,
        materialNumber: payload.materialNumber ?? "",
        materialDescription: payload.materialDescription ?? "",
        batch: payload.batch ?? "",
        scheduledDate: payload.scheduledDate,
      }),
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ["pwo-schedule", section] });
      // Drag-drop pindah hari ikut menggeser "Rencana Mulai" booking tanki yg
      // sudah ada (lihat sync di POST /pwo-schedule) -- invalidate query
      // booking-nya jg, supaya popup Booking Tanki langsung tampil tanggal
      // baru begitu dibuka lagi TANPA perlu refresh manual (2026-10-20,
      // bugfix instruksi eksplisit user).
      queryClient.invalidateQueries({ queryKey: ["tank-booking-list", variables.order] });
    },
    onError: (err) => setScheduleError(err instanceof ApiError ? err.message : "Gagal menjadwalkan lewat drag-drop."),
  });

  function handleDragStart(evt: DragStartEvent) {
    const data = evt.active.data.current as { type: "queue"; row: DraggableQueueInfo } | { type: "scheduled"; event: ScheduleEvent } | undefined;
    if (!data) return;
    setMultiMoveNotice("");
    const draggedId = String(evt.active.id);
    if (selectedIds.has(draggedId) && selectedIds.size > 1) {
      // Kartu/chip yg di-drag adalah bagian dari seleksi Ctrl+Klik yg py
      // >1 anggota -- SEMUANYA ikut dipindah bareng (2026-08-05, instruksi
      // eksplisit user). Kalau yg di-drag BUKAN bagian seleksi (atau
      // seleksi cuma 1), perilakunya balik ke drag 1-item biasa spt
      // sebelumnya -- seleksi yg ada dibiarkan apa adanya, tidak direset.
      setActiveDrag({ kind: "multi", count: selectedIds.size });
    } else {
      const src = data.type === "queue" ? data.row : data.event;
      setActiveDrag({ kind: "single", order: src.order, materialDescription: src.materialDescription, batch: src.batch });
    }
  }

  /** Hitung urutan ID final utk 1 hari, dgn `movedIds` (1 ATAU BEBERAPA
   * item sekaligus, 2026-08-05 instruksi eksplisit user: pilih banyak Order
   * lalu drag bareng -- urutan relatif ANTAR item yg dipindah mengikuti
   * urutan array `movedIds`) disisipkan TEPAT SEBELUM `insertBeforeId`
   * (kalau ada) atau di paling akhir (kalau tidak ada, mis. drop di area
   * kosong kolom, bukan di atas kartu tertentu). `allEvents` HARUS data
   * SEBELUM drag ini (state lama, bukan hasil refetch) -- perhitungan di
   * sini murni lokal/optimistic. */
  function computeInsertOrderMulti(allEvents: ScheduleEvent[], targetDateKey: string, movedIds: string[], insertBeforeId: string | null): string[] {
    const movedSet = new Set(movedIds);
    const dayIds = allEvents
      .filter((e) => dateKeyFromIso(e.scheduledDate) === targetDateKey && !movedSet.has(e.id))
      .sort((a, b) => a.sequence - b.sequence)
      .map((e) => e.id);
    const insertAt = insertBeforeId ? dayIds.indexOf(insertBeforeId) : -1;
    dayIds.splice(insertAt === -1 ? dayIds.length : insertAt, 0, ...movedIds);
    return dayIds;
  }

  /** Pindahkan BEBERAPA item sekaligus (hasil seleksi Ctrl+Klik, 2026-08-05
   * instruksi eksplisit user) ke `targetDateKey`, tersisip sebelum
   * `insertBeforeId` kalau ada. POST dikirim SATU-SATU berurutan (di-await,
   * BUKAN Promise.all paralel) -- server menghitung sequence berikutnya
   * lewat query "sequence max saat ini" (lihat POST /pwo-schedule di
   * premixAftermix.routes.ts), jadi kalau dikirim paralel ke hari yg SAMA,
   * 2 request bisa saling baca sequence lama satu sama lain sebelum salah
   * satunya commit & berebut angka yg sama -- berurutan menghindari itu
   * (agak lebih lambat utk banyak item sekaligus, tapi tetap benar). Ditutup
   * dgn 1x panggilan reorder final utk urutan yg presisi (bukan cuma
   * ke-append). */
  async function runMultiMove(ids: string[], allEvents: ScheduleEvent[], targetDateKey: string, insertBeforeId: string | null) {
    const queueSource = section === "AFTERMIX" ? filteredQueue : filteredPremixQueue;
    type Item = { id: string; kind: "queue"; row: DraggableQueueInfo } | { id: string; kind: "scheduled"; event: ScheduleEvent };
    const items: Item[] = [];
    for (const dragId of ids) {
      if (dragId.startsWith("queue:")) {
        const order = dragId.slice("queue:".length);
        const row = queueSource.find((r) => r.order === order);
        if (row) items.push({ id: dragId, kind: "queue", row });
      } else {
        const ev = allEvents.find((e) => buildEventDragId(e.id) === dragId);
        if (ev) items.push({ id: dragId, kind: "scheduled", event: ev });
      }
    }
    if (items.length === 0) return;

    // Order BARU dari "List Antrian" (kind "queue") WAJIB dibooking tanki
    // satu per satu lewat openTankGateForDraggedOrder (2026-12-18, instruksi
    // eksplisit user -- REVISI KEDUA: sempat dicoba jadi popup gate
    // berantai/sequential utk tiap Order baru dalam 1 seleksi, TAPI user
    // melaporkan Order ke-2 dst GAGAL tersimpan walau popup-nya tampak normal
    // -- lihat laporan nyata "tidak masuk ke schedule kalender" 2026-12-18.
    // User akhirnya minta kembali ke versi SEDERHANA ini: Order baru dalam
    // seleksi multi DITOLAK scr halus (bukan diam2 diloloskan tanpa tanki),
    // user diarahkan drag satu-satu spt semula. Kartu yg SUDAH terjadwal
    // sebelumnya (kind "scheduled", sekadar pindah hari/reorder, TIDAK
    // membuat baris baru tanpa tanki) di seleksi yg sama TETAP diproses normal.
    const queueItems = items.filter((i): i is Item & { kind: "queue" } => i.kind === "queue");
    const scheduledItems = items.filter((i): i is Item & { kind: "scheduled" } => i.kind === "scheduled");
    if (queueItems.length > 0) {
      setMultiMoveNotice(
        `Order baru ${queueItems.map((i) => i.row.order).join(", ")} tidak ikut dipindah -- Order baru dari List Antrian wajib dibooking tanki satu per satu (tarik/drag satu kartu saja per kali, bukan dipilih bareng-bareng).`
      );
      setSelectedIds(new Set());
      if (scheduledItems.length === 0) return;
    } else {
      setMultiMoveNotice("");
    }

    try {
      const finalIds: string[] = [];
      for (const item of scheduledItems) {
        const sourceDateKey = dateKeyFromIso(item.event.scheduledDate);
        if (sourceDateKey !== targetDateKey) {
          await api.post("/premix-aftermix/pwo-schedule", {
            order: item.event.order,
            section,
            materialNumber: item.event.materialNumber ?? "",
            materialDescription: item.event.materialDescription ?? "",
            batch: item.event.batch ?? "",
            scheduledDate: targetDateKey,
          });
        }
        finalIds.push(item.event.id);
      }
      const orderedIds = computeInsertOrderMulti(allEvents, targetDateKey, finalIds, insertBeforeId);
      await api.put("/premix-aftermix/pwo-schedule/reorder", { section, scheduledDate: targetDateKey, orderedIds });
      setScheduleError("");
      setSelectedIds(new Set());
    } catch (err) {
      setScheduleError(err instanceof ApiError ? err.message : "Gagal memindahkan beberapa Order sekaligus.");
    } finally {
      queryClient.invalidateQueries({ queryKey: ["pwo-schedule", section] });
    }
  }

  /** Buka popup "Booking Tanki" WAJIB begitu Order baru selesai di-drag dari
   * "List Antrian" ke kolom hari (2026-12-18, instruksi eksplisit user) --
   * lihat komentar `pendingTankGateSchedule` di atas. Prefill Material
   * Number/Description/Batch dari chip Queue yg di-drag (sudah pasti akurat,
   * sumbernya sama persis dgn yg barusan dikirim ke POST /pwo-schedule),
   * Order Qty/Plant diisi via lookup Referensi Order/PO tambahan (field itu
   * tidak ada di chip Queue) -- gagal/tidak ketemu dibiarkan kosong, sama
   * perilakunya dgn `onNotFound` OrderLookup biasa (user tetap bisa isi
   * manual). Rencana Mulai diisi tanggal kolom hari yg DI-DROP itu sendiri
   * (bukan "sekarang") -- itulah tanggal yg baru saja dipilih user lewat drag. */
  async function openTankGateForDraggedOrder(scheduleId: string, row: DraggableQueueInfo, targetDateKey: string) {
    setPendingTankGateSchedule({ id: scheduleId, order: row.order });
    setManualScheduleError("");
    setManualScheduleConflict(null);
    setManualScheduleOrderNotFound(false);
    setManualScheduleForm({
      order: row.order,
      materialNumber: row.materialNumber ?? "",
      materialDescription: row.materialDescription ?? "",
      batch: row.batch ?? "",
      orderQty: "",
      plant: "",
      scheduledDate: toDateTimeLocalValue(new Date(targetDateKey)),
      codeTanki: "",
      note: "",
    });
    setManualScheduleOpen(true);
    try {
      const res = await api.get<{ success: boolean; data: OrderRefData }>(`/master-data/orders/${encodeURIComponent(row.order)}`);
      setManualScheduleForm((f) => ({
        ...f,
        materialNumber: res.data.materialNumber ?? f.materialNumber,
        materialDescription: res.data.materialDescription ?? f.materialDescription,
        batch: res.data.batch ?? f.batch,
        orderQty: res.data.orderQty ?? "",
        plant: res.data.plant ?? "",
      }));
    } catch {
      setManualScheduleOrderNotFound(true);
    }
  }

  function handleDragEnd(evt: DragEndEvent) {
    setActiveDrag(null);
    const { active, over } = evt;
    if (!over) return; // dilepas di luar kolom hari -- batal, tidak berubah apa2
    const data = active.data.current as { type: "queue"; row: DraggableQueueInfo } | { type: "scheduled"; event: ScheduleEvent } | undefined;
    if (!data) return;

    // Drop bisa kena 2 jenis target: latar kolom hari (day:<tanggal>, artinya
    // "taruh di paling bawah hari ini") ATAU tepat di atas 1 kartu
    // (insertBefore:<id>, artinya "sisip SEBELUM kartu itu", 2026-08-05
    // instruksi eksplisit user). `pointerWithin` di DndContext (bukan
    // rectIntersection bawaan) SENGAJA dipakai spy target kartu yg lebih
    // kecil & bersarang di dalam kolom hari tetap kepilih drpd kolom
    // besarnya kalau pointer pas di atas kartu itu.
    const dayDrop = parseDayDropId(String(over.id));
    const insertBeforeId = dayDrop ? null : parseInsertBeforeId(String(over.id));
    let targetDateKey: string;
    if (dayDrop) {
      targetDateKey = dayDrop.dateKey;
    } else if (insertBeforeId) {
      const targetEvent = (pwoScheduleQuery.data ?? []).find((e) => e.id === insertBeforeId);
      if (!targetEvent) return;
      targetDateKey = dateKeyFromIso(targetEvent.scheduledDate);
    } else {
      return;
    }

    const allEvents = pwoScheduleQuery.data ?? [];

    // Multi-select (2026-08-05, instruksi eksplisit user): kalau kartu/chip
    // yg di-drag adalah bagian dari seleksi Ctrl+Klik yg py >1 anggota,
    // SEMUA anggota seleksi ikut dipindah bareng lewat runMultiMove --
    // jalur di bawah ini (drag 1-item) dilewati sepenuhnya.
    const draggedId = String(active.id);
    if (selectedIds.has(draggedId) && selectedIds.size > 1) {
      void runMultiMove(Array.from(selectedIds), allEvents, targetDateKey, insertBeforeId);
      return;
    }

    if (data.type === "queue") {
      // Order baru dari Queue -- POST dulu (server append ke akhir hari
      // target & kasih id resmi), BARU kalau perlu disisip di posisi
      // tertentu (bukan cuma append), susul dgn reorder memindahkan id itu
      // ke posisi yg benar.
      dragScheduleMutation.mutate(
        {
          order: data.row.order,
          materialNumber: data.row.materialNumber,
          materialDescription: data.row.materialDescription,
          batch: data.row.batch,
          scheduledDate: targetDateKey,
        },
        {
          onSuccess: (res) => {
            if (insertBeforeId) {
              const orderedIds = computeInsertOrderMulti(allEvents, targetDateKey, [res.data.id], insertBeforeId);
              reorderMutation.mutate({ scheduledDate: targetDateKey, orderedIds });
            }
            // Order baru dari Queue WAJIB langsung dibooking tanki (2026-12-18,
            // instruksi eksplisit user) -- lihat openTankGateForDraggedOrder.
            void openTankGateForDraggedOrder(res.data.id, data.row, targetDateKey);
          },
        }
      );
      return;
    }

    // Kartu yg sudah ada di-drag.
    const sourceDateKey = dateKeyFromIso(data.event.scheduledDate);
    if (sourceDateKey === targetDateKey) {
      // Masih di hari yg SAMA -- reorder murni lokal, tidak perlu POST sama sekali.
      if (data.event.id === insertBeforeId) return; // drop tepat di kartu-nya sendiri -- no-op
      const orderedIds = computeInsertOrderMulti(allEvents, targetDateKey, [data.event.id], insertBeforeId);
      reorderMutation.mutate({ scheduledDate: targetDateKey, orderedIds });
    } else {
      // Pindah ke hari lain -- POST dulu (append ke akhir hari baru), baru
      // reorder kalau perlu disisip, sama pola dgn Order baru dari Queue.
      dragScheduleMutation.mutate(
        {
          order: data.event.order,
          materialNumber: data.event.materialNumber,
          materialDescription: data.event.materialDescription,
          batch: data.event.batch,
          scheduledDate: targetDateKey,
        },
        {
          onSuccess: () => {
            if (!insertBeforeId) return;
            const orderedIds = computeInsertOrderMulti(allEvents, targetDateKey, [data.event.id], insertBeforeId);
            reorderMutation.mutate({ scheduledDate: targetDateKey, orderedIds });
          },
        }
      );
    }
  }

  function openScheduleModal(target: { order: string; materialNumber: string | null; materialDescription: string | null; batch: string | null }) {
    setScheduleTarget(target);
    setScheduleDate("");
    setScheduleError("");
  }

  const saveMutation = useMutation({
    mutationFn: () => {
      const payload = { section, ...form };
      return editingId
        ? api.put<{ success: boolean; data: LogRow }>(`/premix-aftermix/${editingId}`, payload)
        : api.post<{ success: boolean; data: LogRow }>("/premix-aftermix", payload);
    },
    onSuccess: (res) => {
      setError("");
      const wasEditing = editingId;
      setForm(emptyForm);
      setEditingId(null);
      queryClient.invalidateQueries({ queryKey: ["premix-aftermix-history", section] });
      if (attachmentFile) {
        uploadMutation.mutate({ id: res.data.id, file: attachmentFile });
      } else {
        setMessage(wasEditing ? "Data berhasil diperbarui." : "Data berhasil disimpan.");
      }
      onSaved?.();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : "Gagal menyimpan data."),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => api.delete(`/premix-aftermix/${id}`),
    onSuccess: () => {
      setMessage("Data berhasil dihapus.");
      queryClient.invalidateQueries({ queryKey: ["premix-aftermix-history", section] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : "Gagal menghapus data."),
  });

  const uploadMutation = useMutation({
    mutationFn: ({ id, file }: { id: number; file: File }) => {
      const formData = new FormData();
      formData.append("file", file);
      return api.post(`/premix-aftermix/${id}/attachments`, formData);
    },
    onSuccess: () => {
      setMessage("Data & lampiran berhasil disimpan.");
      setAttachmentFile(null);
      queryClient.invalidateQueries({ queryKey: ["premix-aftermix-history", section] });
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : "Data tersimpan, tapi gagal mengunggah lampiran."),
  });

  async function handleOrderFound(data: OrderRefData) {
    setForm((f) => {
      const orderQty = data.orderQty ?? "";
      return {
        ...f,
        materialNumber: data.materialNumber ?? "",
        materialDescription: data.materialDescription ?? "",
        batch: data.batch ?? "",
        orderQty,
        plant: data.plant ?? "",
        qtyPerMan: computeQtyPerMan(orderQty, f.members.length),
      };
    });
    try {
      const res = await api.get<{ success: boolean; data: { iuPlant: string; codeTanki: string } | null }>(
        `/master-data/order-context/${encodeURIComponent(data.order)}`
      );
      if (res.data) {
        setForm((f) => ({
          ...f,
          iuPlant: res.data!.iuPlant || f.iuPlant,
          codeTanki: res.data!.codeTanki || f.codeTanki,
        }));
      }
    } catch {
      /* saran IU Plant/Code Tanki bersifat opsional -- kalau gagal, biarkan user isi manual */
    }
    // Kolom lain (SPV Produksi, Leader, Member, Start, Finish, Remark) diambil
    // dari input TERAKHIR untuk Order ini DI MODUL YANG SAMA (bukan lintas
    // modul) -- Remark SENGAJA tidak ikut disarankan dari order-context lintas
    // modul di atas, supaya tiap proses punya Remark sendiri-sendiri.
    try {
      const latestRes = await api.get<{ success: boolean; data: LogRow | null }>(
        `/premix-aftermix/latest-by-order/${encodeURIComponent(data.order)}?section=${section}`
      );
      const latest = latestRes.data;
      if (latest) {
        // Order ini sudah pernah diinput -- masuk mode Edit record yang sama
        // (bukan bikin baris baru) supaya History tetap 1 baris per Order:
        // data baru akan menimpa/replace data lama saat Save.
        setEditingId(latest.id);
        setForm((f) => {
          const members = f.members.length > 0 ? f.members : normalizeMembers(latest.members);
          return {
            ...f,
            spvProduksi: f.spvProduksi || latest.spvProduksi || "",
            spvProduksiNik: f.spvProduksi ? f.spvProduksiNik : latest.spvProduksiNik ?? null,
            leader: f.leader || latest.leader || "",
            leaderNik: f.leader ? f.leaderNik : latest.leaderNik ?? null,
            members,
            start: f.start || latest.start || "",
            finish: f.finish || latest.finish || "",
            formReceived: f.formReceived || latest.formReceived || "",
            remark: f.remark || latest.remark || "",
            qtyPerMan: computeQtyPerMan(f.orderQty, members.length),
          };
        });
      } else {
        setEditingId(null);
      }
    } catch {
      /* belum ada input sebelumnya untuk Order ini -- biarkan kosong */
    }
  }

  // Mode pop-up "Tahap Selanjutnya" (embedded+initialOrder) -- meniru PERSIS
  // apa yg terjadi kalau user ngetik Order lalu Enter/blur di OrderLookup
  // biasa, supaya tidak perlu ngetik ulang Order-nya.
  useEffect(() => {
    if (!embedded || !initialOrder) return;
    setForm((f) => ({ ...f, order: initialOrder }));
    api
      .get<{ success: boolean; data: OrderRefData }>(`/master-data/orders/${encodeURIComponent(initialOrder)}`)
      .then((res) => handleOrderFound(res.data))
      .catch(() => {
        /* Order tidak ditemukan di Master Data -- biarkan kosong, user isi manual */
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded, initialOrder]);

  function handleOrderQtyChange(orderQty: string) {
    setForm((f) => ({ ...f, orderQty, qtyPerMan: computeQtyPerMan(orderQty, f.members.length) }));
  }

  function addMember() {
    const name = memberNameInput.trim();
    if (!name) return;
    if (!isKnownEmployeeName(employees, name)) {
      setError("Nama Member tidak ditemukan di Data Karyawan. Pilih dari daftar saran.");
      return;
    }
    setError("");
    setForm((f) => {
      const members = [...f.members, { name, nik: memberNikInput }];
      const next = { ...f, members, qtyPerMan: computeQtyPerMan(f.orderQty, members.length) };
      // Form Received & Start otomatis terisi jam SEKARANG begitu Member pertama
      // ditambahkan (2026-08-20, instruksi eksplisit user: percepat input admin) --
      // HANYA kalau masih kosong, supaya tidak menimpa tanggal yang sudah diisi/
      // direvisi manual.
      const now = toDateTimeLocalValue(new Date());
      if (!next.formReceived) next.formReceived = now;
      if (!next.start) next.start = now;
      return next;
    });
    setMemberNameInput("");
    setMemberNikInput(null);
  }

  function removeLastMember() {
    setForm((f) => {
      const members = f.members.slice(0, -1);
      return { ...f, members, qtyPerMan: computeQtyPerMan(f.orderQty, members.length) };
    });
  }

  function startEdit(row: LogRow) {
    setEditingId(row.id);
    setForm({
      order: row.order,
      materialNumber: row.materialNumber ?? "",
      materialDescription: row.materialDescription ?? "",
      batch: row.batch,
      orderQty: row.orderQty ?? "",
      plant: row.plant ?? "",
      iuPlant: row.iuPlant ?? "",
      spvProduksi: row.spvProduksi,
      spvProduksiNik: row.spvProduksiNik ?? null,
      members: normalizeMembers(row.members),
      qtyPerMan: row.qtyPerMan ?? "",
      start: row.start ?? "",
      leader: row.leader ?? "",
      leaderNik: row.leaderNik ?? null,
      finish: row.finish ?? "",
      codeTanki: row.codeTanki,
      formReceived: row.formReceived ?? "",
      remark: row.remark ?? "",
    });
    setTab("input");
    setMessage("");
    setError("");
  }

  /** Isi Order dari PWO Schedule & Queue ke form Input Premix/Aftermix (lewat
   * alur handleOrderFound yg sama dgn ketik manual di OrderLookup) -- sama
   * pola dgn loadIntoInput di MillingPage.tsx. Parameter-nya SENGAJA dibuat
   * minimal (bukan QueueRow penuh) supaya bisa dipakai bareng utk baris
   * antrian Premix (PremixQueueRow, field-nya lebih sedikit) maupun Aftermix. */
  function loadIntoInput(row: {
    order: string;
    batch: string | null;
    materialNumber: string | null;
    materialDescription: string | null;
    orderQty: string | null;
    plant: string | null;
  }) {
    setForm((f) => ({ ...f, order: row.order }));
    handleOrderFound({
      order: row.order,
      batch: row.batch,
      materialNumber: row.materialNumber,
      materialDescription: row.materialDescription,
      orderQty: row.orderQty,
      plant: row.plant,
      // Premix/Aftermix tidak punya kolom Types of Products/Base Color/Volume
      // -- 3 field ini cuma dipakai Colour Matching & Packing.
      jenis: null,
      warnaDasar: null,
      volume: null,
    });
    setTab("input");
    setMessage("");
    setError("");
  }

  function cancelEdit() {
    setEditingId(null);
    setForm(emptyForm);
    setMessage("");
    setError("");
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setMessage("");
    setError("");
    if (!isKnownEmployeeName(employees, form.spvProduksi)) {
      setError("SPV Produksi tidak ditemukan di Data Karyawan. Pilih dari daftar saran.");
      return;
    }
    if (!isKnownEmployeeName(employees, form.leader)) {
      setError("Leader tidak ditemukan di Data Karyawan. Pilih dari daftar saran.");
      return;
    }
    if (!isKnownTankCode(tanks, form.codeTanki)) {
      setError("Code Tanki tidak ditemukan di Master Data Tanki. Pilih dari daftar saran.");
      return;
    }
    const dateError =
      validateNotFutureDate(form.formReceived, "Form Received") ??
      validateNotFutureDate(form.start, "Start") ??
      validateNotFutureDate(form.finish, "Finish");
    if (dateError) {
      setError(dateError);
      return;
    }
    const tankOk = await checkTankChange(form.order, [form.codeTanki]);
    if (!tankOk) return;
    saveMutation.mutate();
  }

  const filteredHistory = (historyQuery.data ?? []).filter((row) =>
    search.trim() ? row.order.toLowerCase().includes(search.trim().toLowerCase()) : true
  );

  const filteredQueue = (queueQuery.data ?? []).filter((row) =>
    queueSearch.trim() ? row.order.toLowerCase().includes(queueSearch.trim().toLowerCase()) : true
  );

  const filteredPremixQueue = (premixQueueQuery.data ?? []).filter((row) =>
    queueSearch.trim() ? row.order.toLowerCase().includes(queueSearch.trim().toLowerCase()) : true
  );


  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {!embedded && (
        <div style={{ display: "flex", gap: 8 }}>
          {!isViewOnly && (
            <button className={`btn ${tab === "input" ? "" : "btn-outline"}`} onClick={() => setTab("input")}>
              Input {title}
            </button>
          )}
          <button className={`btn ${tab === "history" ? "" : "btn-outline"}`} onClick={() => setTab("history")}>
            History
          </button>
          <button className={`btn ${tab === "queue" ? "" : "btn-outline"}`} onClick={() => setTab("queue")}>
            PWO Schedule &amp; Queue
          </button>
        </div>
      )}

      {(embedded || tab === "input") && (
        <div className="panel">
          <form className="panel-body" onSubmit={handleSubmit}>
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
              <button type="button" className="btn btn-outline" style={{ padding: "3px 10px", fontSize: "0.78rem" }} onClick={resetColWidths}>
                ↺ Reset Lebar Kolom
              </button>
            </div>
            <ExcelBlock title={`Production & MRP Schedule » ${title}, Input Proses`}>
              {guideX !== null && <div className="col-align-guide" style={{ left: guideX }} />}
              <ExcelRow>
                <ExcelField label="Order" widthPx={colWidths.order} onResizeStart={beginResize("order")} {...gridNav("order")}>
                  <OrderLookup
                    bare
                    value={form.order}
                    onChange={(v) => setForm({ ...form, order: v })}
                    onFound={handleOrderFound}
                    onNotFound={() =>
                      handleOrderFound({
                        order: form.order,
                        batch: null,
                        materialNumber: null,
                        materialDescription: null,
                        orderQty: null,
                        plant: null,
                        jenis: null,
                        warnaDasar: null,
                        volume: null,
                      })
                    }
                  />
                </ExcelField>
                <ExcelField label="Material Number" widthPx={colWidths.materialNumber} onResizeStart={beginResize("materialNumber")} {...gridNav("materialNumber")}>
                  <input value={form.materialNumber} onChange={(e) => setForm({ ...form, materialNumber: e.target.value })} />
                </ExcelField>
                <ExcelField label="Material Description" widthPx={colWidths.materialDescription} onResizeStart={beginResize("materialDescription")} {...gridNav("materialDescription")}>
                  <input value={form.materialDescription} onChange={(e) => setForm({ ...form, materialDescription: e.target.value })} />
                </ExcelField>
              </ExcelRow>
              <ExcelRow>
                <ExcelField label="Batch" widthPx={colWidths.batch} onResizeStart={beginResize("batch")} {...gridNav("batch")}>
                  <input value={form.batch} onChange={(e) => setForm({ ...form, batch: e.target.value })} required />
                </ExcelField>
                <ExcelField label="Order Qty" widthPx={colWidths.orderQty} onResizeStart={beginResize("orderQty")} {...gridNav("orderQty")}>
                  <input value={form.orderQty} onChange={(e) => handleOrderQtyChange(e.target.value)} />
                </ExcelField>
                <ExcelField label="Plant" widthPx={colWidths.plant} onResizeStart={beginResize("plant")} {...gridNav("plant")}>
                  <input value={form.plant} onChange={(e) => setForm({ ...form, plant: e.target.value })} />
                </ExcelField>
              </ExcelRow>
              <ExcelRow>
                <ExcelField label="IU Plant" widthPx={colWidths.iuPlant} onResizeStart={beginResize("iuPlant")} {...gridNav("iuPlant")}>
                  <IuPlantSelect bare id={`${section}-iu-plant`} value={form.iuPlant} plant={form.plant} onChange={(v) => setForm({ ...form, iuPlant: v })} required />
                </ExcelField>
                <ExcelField label="Code Tanki" widthPx={colWidths.codeTanki} onResizeStart={beginResize("codeTanki")} {...gridNav("codeTanki")}>
                  <TankSelect bare id={`${section}-tank`} value={form.codeTanki} onChange={(v) => setForm({ ...form, codeTanki: v })} />
                </ExcelField>
                <ExcelField label="Form Received" widthPx={colWidths.formReceived} onResizeStart={beginResize("formReceived")} {...gridNav("formReceived")}>
                  <input
                    type="datetime-local"
                    value={toDateTimeLocalValue(form.formReceived)}
                    onChange={(e) => setForm({ ...form, formReceived: e.target.value })}
                  />
                </ExcelField>
                <ExcelField label="Start" widthPx={colWidths.start} onResizeStart={beginResize("start")} {...gridNav("start")}>
                  <input
                    type="datetime-local"
                    value={toDateTimeLocalValue(form.start)}
                    onChange={(e) => setForm({ ...form, start: e.target.value })}
                  />
                </ExcelField>
                <ExcelField label="Finish" widthPx={colWidths.finish} onResizeStart={beginResize("finish")} {...gridNav("finish")}>
                  <input
                    type="datetime-local"
                    value={toDateTimeLocalValue(form.finish)}
                    onChange={(e) => setForm({ ...form, finish: e.target.value })}
                  />
                </ExcelField>
              </ExcelRow>
              <ExcelRow>
                <ExcelField label="SPV Produksi" widthPx={colWidths.spvProduksi} onResizeStart={beginResize("spvProduksi")} {...gridNav("spvProduksi")}>
                  <EmployeeNameSelect
                    bare
                    id={`${section}-spv`}
                    value={form.spvProduksi}
                    employeeId={form.spvProduksiNik}
                    onChange={(v, nik) => setForm({ ...form, spvProduksi: v, spvProduksiNik: nik ?? null })}
                    suggestions={spvSuggestions}
                    required
                  />
                </ExcelField>
                <ExcelField label="Leader" widthPx={colWidths.leader} onResizeStart={beginResize("leader")} {...gridNav("leader")}>
                  <EmployeeNameSelect
                    bare
                    id={`${section}-leader`}
                    value={form.leader}
                    employeeId={form.leaderNik}
                    onChange={(v, nik) => setForm({ ...form, leader: v, leaderNik: nik ?? null })}
                    suggestions={leaderSuggestions}
                  />
                </ExcelField>
                <ExcelField label="Qty/Man (Liter)" color="orange" widthPx={colWidths.qtyPerMan} onResizeStart={beginResize("qtyPerMan")} {...gridNav("qtyPerMan")}>
                  <input
                    value={form.qtyPerMan}
                    onChange={(e) => setForm({ ...form, qtyPerMan: e.target.value })}
                    title="Otomatis: Order Qty ÷ jumlah Member -- bisa diubah manual bila perlu"
                  />
                </ExcelField>
              </ExcelRow>
              <ExcelRow>
                <ExcelField label="Member" widthPx={colWidths.member} onResizeStart={beginResize("member")} {...gridNav("member")}>
                  <EmployeeNameSelect
                    bare
                    id={`${section}-member`}
                    value={memberNameInput}
                    employeeId={memberNikInput}
                    onChange={(v, nik) => {
                      setMemberNameInput(v);
                      setMemberNikInput(nik ?? null);
                    }}
                    suggestions={memberSuggestions}
                    placeholder="Nama anggota"
                  />
                </ExcelField>
              </ExcelRow>
              <ExcelRow>
                <div className="excel-cell" style={{ flexBasis: "20%", maxWidth: "20%", flexDirection: "row", gap: 4, padding: 4 }}>
                  <button
                    type="button"
                    className="btn btn-info"
                    title="Tambah Member"
                    aria-label="Tambah Member"
                    style={{ width: 26, height: 24, padding: 0, lineHeight: 1, fontWeight: 700, flex: "0 0 auto" }}
                    onClick={addMember}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    title="Kurangi Member"
                    aria-label="Kurangi Member"
                    style={{ width: 26, height: 24, padding: 0, lineHeight: 1, fontWeight: 700, flex: "0 0 auto" }}
                    onClick={removeLastMember}
                    disabled={form.members.length === 0}
                  >
                    −
                  </button>
                </div>
              </ExcelRow>
              {form.members.length > 0 && (
                <ExcelRow>
                  <div className="excel-member-cell" style={{ flexBasis: "50%", maxWidth: "50%" }}>
                    <div className="excel-member-list">
                      {form.members.map((m, idx) => (
                        <span key={idx} className="excel-member-chip">
                          {m.name}
                        </span>
                      ))}
                    </div>
                  </div>
                </ExcelRow>
              )}
            </ExcelBlock>

            <div className="field" style={{ marginTop: 14 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 4 }}>
                <label style={{ margin: 0 }}>Remark</label>
                <button type="button" className="btn btn-info" style={{ padding: "3px 12px" }} onClick={() => fileInputRef.current?.click()}>
                  Upload File
                </button>
                {attachmentFile && <span style={{ fontSize: 12, color: "var(--muted)" }}>{attachmentFile.name}</span>}
                <input
                  ref={fileInputRef}
                  type="file"
                  style={{ display: "none" }}
                  onChange={(e) => setAttachmentFile(e.target.files?.[0] ?? null)}
                />
              </div>
              <textarea rows={5} value={form.remark} onChange={(e) => setForm({ ...form, remark: e.target.value })} />
            </div>

            {error && <p className="error-text">{error}</p>}
            {message && <p className="status-text">{message}</p>}

            <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
              <button className="btn btn-success" type="submit" disabled={saveMutation.isPending || uploadMutation.isPending}>
                {saveMutation.isPending || uploadMutation.isPending ? "Menyimpan..." : editingId ? "Simpan Perubahan" : "Save Data"}
              </button>
              {editingId && (
                <button type="button" className="btn btn-outline" onClick={cancelEdit}>
                  Batal Edit
                </button>
              )}
            </div>
          </form>
        </div>
      )}

      {tab === "history" && (
        <div className="panel">
          <div className="panel-header">History {title}</div>
          <div className="panel-body">
            <input
              placeholder="Cari nomor Order..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
            />
            <DataTable
              rowKey={(r: LogRow) => r.id}
              exportFileName={`history-${section.toLowerCase()}`}
              storageKey={`premix-aftermix-history-${section.toLowerCase()}`}
              rows={filteredHistory}
              columns={[
                {
                  key: "timestamp",
                  label: "Timestamp",
                  render: (r) => formatDateTime(r.timestamp),
                  csvValue: (r) => toExcelDateTimeString(r.timestamp),
                },
                { key: "order", label: "Order", render: (r) => r.order },
                { key: "materialNumber", label: "Material Number", render: (r) => r.materialNumber },
                { key: "materialDescription", label: "Material Description", render: (r) => r.materialDescription },
                { key: "batch", label: "Batch", render: (r) => r.batch },
                { key: "orderQty", label: "Order Qty", render: (r) => r.orderQty },
                { key: "plant", label: "Plant", render: (r) => r.plant },
                { key: "spvProduksi", label: "SPV Produksi", render: (r) => r.spvProduksi },
                { key: "spvEmployeeId", label: "SPV Employee ID", render: (r) => resolveEmployeeId(employees, r.spvProduksi, r.spvProduksiNik) },
                { key: "leader", label: "Leader", render: (r) => r.leader },
                { key: "leaderEmployeeId", label: "Leader Employee ID", render: (r) => resolveEmployeeId(employees, r.leader, r.leaderNik) },
                {
                  key: "members",
                  label: "Member",
                  render: (r) => {
                    const members = normalizeMembers(r.members);
                    const list = members.map((m) => displayNameWithNik(employees, m.name, m.nik));
                    return [String(members.length), ...list].join(" | ");
                  },
                },
                { key: "qtyPerMan", label: "Qty/Man (Liter)", render: (r) => r.qtyPerMan },
                { key: "iuPlant", label: "IU Plant", render: (r) => r.iuPlant },
                { key: "codeTanki", label: "Code Tanki", render: (r) => r.codeTanki },
                {
                  key: "formReceived",
                  label: "Form Received",
                  render: (r) => (r.formReceived ? formatDateTime(r.formReceived) : ""),
                  csvValue: (r) => (r.formReceived ? toExcelDateTimeString(r.formReceived) : ""),
                },
                {
                  key: "start",
                  label: "Start",
                  render: (r) => (r.start ? formatDateTime(r.start) : ""),
                  csvValue: (r) => (r.start ? toExcelDateTimeString(r.start) : ""),
                },
                {
                  key: "finish",
                  label: "Finish",
                  render: (r) => (r.finish ? formatDateTime(r.finish) : ""),
                  csvValue: (r) => (r.finish ? toExcelDateTimeString(r.finish) : ""),
                },
                { key: "remark", label: "Remark", render: (r) => r.remark },
                { key: "inputBy", label: "Input By", render: (r) => formatInputBy(employees, r.inputBy) },
                { key: "attachments", label: "Lampiran", render: (r) => (r.attachments.length ? `${r.attachments.length} file` : "-") },
                {
                  key: "actions",
                  label: "Aksi",
                  render: (r) => (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button className="btn btn-outline" type="button" title="Edit" aria-label="Edit" style={{ padding: "6px 10px" }} onClick={() => startEdit(r)}>
                        ✏️
                      </button>
                      {getMenuLevel(user, section === "PREMIX" ? "premix" : "aftermix") === "INPUT" && (
                        <button
                          className="btn btn-danger"
                          type="button"
                          title="Hapus"
                          aria-label="Hapus"
                          style={{ padding: "6px 10px" }}
                          onClick={() => {
                            if (confirm(`Hapus data ${title} untuk Order ${r.order}?`)) deleteMutation.mutate(r.id);
                          }}
                        >
                          🗑️
                        </button>
                      )}
                    </div>
                  ),
                  csvValue: () => "",
                },
              ]}
            />
          </div>
        </div>
      )}

      {tab === "queue" && section === "AFTERMIX" && (
        <div className="panel">
          <div className="panel-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <span>PWO Schedule &amp; Queue</span>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className={`btn ${queueView === "list" ? "" : "btn-outline"}`} onClick={() => setQueueView("list")}>
                📋 List
              </button>
              <button type="button" className={`btn ${queueView === "calendar" ? "" : "btn-outline"}`} onClick={() => setQueueView("calendar")}>
                📅 Kalender
              </button>
              {bookingAccessLevel !== "HIDE" && (
                <button
                  type="button"
                  className="btn"
                  disabled={bookingAccessLevel === "VIEW"}
                  title={bookingAccessLevel === "VIEW" ? "Akses View-only utk Booking & Schedule Tanki -- tidak bisa booking." : undefined}
                  onClick={() => setManualScheduleOpen(true)}
                >
                  📝 +Booking Tanki
                </button>
              )}
            </div>
          </div>
          <div className="panel-body">
            {queueView === "list" && (
              <>
                <p style={{ marginTop: 0, marginBottom: 12, color: "var(--muted)", fontSize: "0.85rem" }}>
                  PWO yang sudah "Milling - DN" dan sedang menunggu dikerjakan Aftermix -- diurutkan Finish Milling
                  paling awal duluan (FIFO). PWO otomatis hilang dari daftar ini begitu sudah ada input Aftermix utk
                  PWO tersebut, atau begitu PWO itu sudah masuk tahap setelah Aftermix (Colour Matching, Approval,
                  Packing).
                </p>
                <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
                  <input
                    placeholder="Cari nomor Order..."
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    style={{ padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
                  />
                </div>
              </>
            )}

            {queueView === "calendar" ? (
              <DndContext sensors={dragSensors} collisionDetection={pointerWithin} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
                {selectedIds.size > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, fontSize: "0.78rem" }}>
                    <span style={{ color: "var(--navy-dark)", fontWeight: 700 }}>{selectedIds.size} Order dipilih</span>
                    <button type="button" className="btn btn-outline" style={{ padding: "2px 10px" }} onClick={() => setSelectedIds(new Set())}>
                      Batal Pilih
                    </button>
                  </div>
                )}
                {multiMoveNotice && (
                  <div style={{ margin: "0 0 8px", padding: "8px 10px", borderRadius: 6, background: "#fef3c7", color: "#92400e", fontSize: "0.78rem" }}>
                    ⚠ {multiMoveNotice}
                  </div>
                )}
                <div style={{ fontSize: "0.72rem", fontWeight: 700, color: "var(--navy-dark)", marginBottom: 6 }}>
                  📋 List Antrian ({filteredQueue.filter((r) => !scheduledOrders.has(r.order) && matchesQueueTankFilter(r.order)).length})
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                  <input
                    placeholder="Cari nomor Order..."
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    style={{ padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
                  />
                </div>
                <div style={{ display: "flex", gap: 8, overflowX: "auto", padding: "2px 2px 10px", marginBottom: 4 }}>
                  {filteredQueue.filter((r) => !scheduledOrders.has(r.order) && matchesQueueTankFilter(r.order)).map((r) => (
                    <DraggableQueueChip key={r.order} row={r} selected={selectedIds.has(buildQueueDragId(r.order))} onToggleSelect={toggleSelect} />
                  ))}
                  {filteredQueue.filter((r) => !scheduledOrders.has(r.order) && matchesQueueTankFilter(r.order)).length === 0 && (
                    <span style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>Semua antrian sudah dijadwalkan (atau antrian kosong).</span>
                  )}
                </div>
                <WeeklyScheduleCalendar
                  events={(pwoScheduleQuery.data ?? []).filter((e) => matchesQueueTankFilter(e.order))}
                  onDelete={(id) => deleteScheduleMutation.mutate(id)}
                  onReorderDay={handleReorderDay}
                  selectedIds={selectedIds}
                  onToggleSelect={toggleSelect}
                  onOpenBooking={handleOpenBooking}
                  queueTankFilter={queueTankFilter}
                  onQueueTankFilterChange={setQueueTankFilter}
                />
                <DragOverlay>
                  {activeDrag && (
                    <div
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        padding: "6px 10px",
                        background: "#fff",
                        boxShadow: "0 4px 10px rgba(0,0,0,0.15)",
                        maxWidth: 200,
                      }}
                    >
                      {activeDrag.kind === "multi" ? (
                        <div style={{ fontSize: "0.78rem", fontWeight: 700, color: "var(--navy-dark)" }}>{activeDrag.count} Order dipilih</div>
                      ) : (
                        <>
                          <div style={{ fontSize: "0.78rem", fontWeight: 700, color: "var(--navy-dark)" }}>{activeDrag.order}</div>
                          <div style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>{activeDrag.materialDescription ?? activeDrag.batch ?? ""}</div>
                        </>
                      )}
                    </div>
                  )}
                </DragOverlay>
              </DndContext>
            ) : (
            <DataTable
              rowKey={(r: QueueRow) => r.order}
              exportFileName="aftermix-pwo-schedule-queue"
              storageKey="aftermix-pwo-queue"
              rows={filteredQueue}
              columns={[
                { key: "order", label: "Order", render: (r) => r.order },
                { key: "materialNumber", label: "Material Number", render: (r) => r.materialNumber },
                { key: "materialDescription", label: "Material Description", render: (r) => r.materialDescription },
                { key: "batch", label: "Batch", render: (r) => r.batch },
                { key: "orderQty", label: "Order Qty", render: (r) => r.orderQty },
                { key: "plant", label: "Plant", render: (r) => r.plant },
                { key: "iuPlant", label: "IU Plant", render: (r) => r.iuPlant },
                { key: "codeTanki1", label: "Code Tanki 1 (Couple)", render: (r) => r.codeTanki1 },
                { key: "codeTanki2", label: "Code Tanki 2 (Moving)", render: (r) => r.codeTanki2 },
                { key: "codeMesin", label: "Code Mesin", render: (r) => r.codeMesin },
                { key: "spvProduksi", label: "SPV Produksi (Milling)", render: (r) => r.spvProduksi },
                { key: "leader", label: "Leader (Milling)", render: (r) => r.leader },
                {
                  key: "members",
                  label: "Member (Milling)",
                  render: (r) => normalizeMembers(r.members).map((m) => m.name).join(", "),
                },
                { key: "qtyAct", label: "Qty Act (Milling)", render: (r) => r.qtyAct },
                {
                  key: "start",
                  label: "Start Milling",
                  render: (r) => (r.start ? formatDateTime(r.start) : ""),
                  csvValue: (r) => (r.start ? toExcelDateTimeString(r.start) : ""),
                },
                {
                  key: "finish",
                  label: "Finish Milling",
                  render: (r) => formatDateTime(r.finish),
                  csvValue: (r) => toExcelDateTimeString(r.finish),
                },
                { key: "remark", label: "Remark (Milling)", render: (r) => r.remark },
                {
                  key: "actions",
                  label: "Aksi",
                  render: (r) => (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="btn btn-outline"
                        type="button"
                        style={{ padding: "6px 10px", whiteSpace: "nowrap" }}
                        onClick={() => loadIntoInput(r)}
                      >
                        Input Aftermix
                      </button>
                      <button
                        className="btn btn-outline"
                        type="button"
                        style={{ padding: "6px 10px", whiteSpace: "nowrap" }}
                        onClick={() =>
                          openScheduleModal({
                            order: r.order,
                            materialNumber: r.materialNumber,
                            materialDescription: r.materialDescription,
                            batch: r.batch,
                          })
                        }
                      >
                        📅 Jadwalkan
                      </button>
                    </div>
                  ),
                  csvValue: () => "",
                },
              ]}
            />
            )}
          </div>
        </div>
      )}

      {tab === "queue" && section === "PREMIX" && (
        <div className="panel">
          <div className="panel-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <span>PWO Schedule &amp; Queue</span>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className={`btn ${queueView === "list" ? "" : "btn-outline"}`} onClick={() => setQueueView("list")}>
                📋 List
              </button>
              <button type="button" className={`btn ${queueView === "calendar" ? "" : "btn-outline"}`} onClick={() => setQueueView("calendar")}>
                📅 Kalender
              </button>
              {bookingAccessLevel !== "HIDE" && (
                <button
                  type="button"
                  className="btn"
                  disabled={bookingAccessLevel === "VIEW"}
                  title={bookingAccessLevel === "VIEW" ? "Akses View-only utk Booking & Schedule Tanki -- tidak bisa booking." : undefined}
                  onClick={() => setManualScheduleOpen(true)}
                >
                  📝 +Booking Tanki
                </button>
              )}
            </div>
          </div>
          <div className="panel-body">
            {queueView === "list" && (
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12, flexWrap: "wrap" }}>
                <input
                  placeholder="Cari nomor Order..."
                  value={queueSearch}
                  onChange={(e) => setQueueSearch(e.target.value)}
                  style={{ padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
                />
              </div>
            )}

            {queueView === "calendar" ? (
              <DndContext sensors={dragSensors} collisionDetection={pointerWithin} onDragStart={handleDragStart} onDragEnd={handleDragEnd}>
                {selectedIds.size > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8, fontSize: "0.78rem" }}>
                    <span style={{ color: "var(--navy-dark)", fontWeight: 700 }}>{selectedIds.size} Order dipilih</span>
                    <button type="button" className="btn btn-outline" style={{ padding: "2px 10px" }} onClick={() => setSelectedIds(new Set())}>
                      Batal Pilih
                    </button>
                  </div>
                )}
                {multiMoveNotice && (
                  <div style={{ margin: "0 0 8px", padding: "8px 10px", borderRadius: 6, background: "#fef3c7", color: "#92400e", fontSize: "0.78rem" }}>
                    ⚠ {multiMoveNotice}
                  </div>
                )}
                <div style={{ fontSize: "0.72rem", fontWeight: 700, color: "var(--navy-dark)", marginBottom: 6 }}>
                  📋 List Antrian ({filteredPremixQueue.filter((r) => !scheduledOrders.has(r.order) && matchesQueueTankFilter(r.order)).length})
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                  <input
                    placeholder="Cari nomor Order..."
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    style={{ padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
                  />
                </div>
                <div style={{ display: "flex", gap: 8, overflowX: "auto", padding: "2px 2px 10px", marginBottom: 4 }}>
                  {filteredPremixQueue.filter((r) => !scheduledOrders.has(r.order) && matchesQueueTankFilter(r.order)).map((r) => (
                    <DraggableQueueChip key={r.order} row={r} selected={selectedIds.has(buildQueueDragId(r.order))} onToggleSelect={toggleSelect} />
                  ))}
                  {filteredPremixQueue.filter((r) => !scheduledOrders.has(r.order) && matchesQueueTankFilter(r.order)).length === 0 && (
                    <span style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>Semua antrian sudah dijadwalkan (atau antrian kosong).</span>
                  )}
                </div>
                <WeeklyScheduleCalendar
                  events={(pwoScheduleQuery.data ?? []).filter((e) => matchesQueueTankFilter(e.order))}
                  onDelete={(id) => deleteScheduleMutation.mutate(id)}
                  onReorderDay={handleReorderDay}
                  selectedIds={selectedIds}
                  onToggleSelect={toggleSelect}
                  onOpenBooking={handleOpenBooking}
                  queueTankFilter={queueTankFilter}
                  onQueueTankFilterChange={setQueueTankFilter}
                />
                <DragOverlay>
                  {activeDrag && (
                    <div
                      style={{
                        border: "1px solid var(--border)",
                        borderRadius: 6,
                        padding: "6px 10px",
                        background: "#fff",
                        boxShadow: "0 4px 10px rgba(0,0,0,0.15)",
                        maxWidth: 200,
                      }}
                    >
                      {activeDrag.kind === "multi" ? (
                        <div style={{ fontSize: "0.78rem", fontWeight: 700, color: "var(--navy-dark)" }}>{activeDrag.count} Order dipilih</div>
                      ) : (
                        <>
                          <div style={{ fontSize: "0.78rem", fontWeight: 700, color: "var(--navy-dark)" }}>{activeDrag.order}</div>
                          <div style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>{activeDrag.materialDescription ?? activeDrag.batch ?? ""}</div>
                        </>
                      )}
                    </div>
                  )}
                </DragOverlay>
              </DndContext>
            ) : (
            <DataTable
              rowKey={(r: PremixQueueRow) => r.order}
              exportFileName="premix-pwo-schedule-queue"
              storageKey="premix-pwo-queue"
              rows={filteredPremixQueue}
              columns={[
                { key: "order", label: "Order", render: (r) => r.order },
                { key: "materialNumber", label: "Material Number", render: (r) => r.materialNumber },
                { key: "materialDescription", label: "Material Description", render: (r) => r.materialDescription },
                { key: "batch", label: "Batch", render: (r) => r.batch },
                { key: "orderQty", label: "Order Qty", render: (r) => r.orderQty },
                { key: "plant", label: "Plant", render: (r) => r.plant },
                {
                  key: "formReceived",
                  label: "Form Received",
                  render: (r) => (r.formReceived ? formatDateTime(r.formReceived) : "-"),
                  csvValue: (r) => (r.formReceived ? toExcelDateTimeString(r.formReceived) : ""),
                },
                {
                  key: "actions",
                  label: "Aksi",
                  render: (r) => (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      <button
                        className="btn btn-outline"
                        type="button"
                        style={{ padding: "6px 10px", whiteSpace: "nowrap" }}
                        onClick={() => loadIntoInput(r)}
                      >
                        Input Premix
                      </button>
                      <button
                        className="btn btn-outline"
                        type="button"
                        style={{ padding: "6px 10px", whiteSpace: "nowrap" }}
                        onClick={() =>
                          openScheduleModal({
                            order: r.order,
                            materialNumber: r.materialNumber,
                            materialDescription: r.materialDescription,
                            batch: r.batch,
                          })
                        }
                      >
                        📅 Jadwalkan
                      </button>
                    </div>
                  ),
                  csvValue: () => "",
                },
              ]}
            />
            )}
          </div>
        </div>
      )}

      {scheduleTarget && (
        <Modal title={`Jadwalkan — Order ${scheduleTarget.order}`} onClose={() => setScheduleTarget(null)} width={380}>
          <div className="field-grid">
            <div className="field" style={{ gridColumn: "1 / -1" }}>
              <label>Tanggal</label>
              <input type="date" value={scheduleDate} onChange={(e) => setScheduleDate(e.target.value)} />
            </div>
          </div>
          <p style={{ marginTop: 4, fontSize: "0.75rem", color: "var(--text-muted)" }}>
            Order otomatis masuk ke urutan paling bawah hari ini -- ubah urutan lewat tombol ▲▼ di kartu-nya di
            Kalender, atau tarik kartu ke hari lain kalau mau pindah tanggal.
          </p>
          {scheduleError && <p className="error-text">{scheduleError}</p>}
          <button
            className="btn"
            type="button"
            style={{ marginTop: 12 }}
            disabled={!scheduleDate || scheduleMutation.isPending}
            onClick={() => scheduleMutation.mutate()}
          >
            {scheduleMutation.isPending ? "Menyimpan..." : "Simpan Jadwal"}
          </button>
        </Modal>
      )}

      {manualScheduleOpen && (
        <Modal
          title={
            pendingTankGateSchedule
              ? `Booking Tanki Wajib Diisi — ${title}`
              : section === "PREMIX"
              ? `Booking Tanki - ${title}`
              : `Booking Tanki — ${title}`
          }
          onClose={closeManualScheduleModal}
          closeOnBackdropClick={!pendingTankGateSchedule}
          width={720}
        >
          {/* Format Excel-grid disamakan PERSIS dgn BookingEditModal.tsx (popup
              Booking Tanki dari klik kartu Kalender) -- 2026-11-17, instruksi
              eksplisit user. Beda dari situ: Order/Material Number/Material
              Description/Batch di sini TETAP BISA DIEDIT manual (bukan
              read-only), krn tujuan popup ini justru utk Order yg BELUM
              kedapatan di Master Data COOISPI -- Order Qty/Plant TETAP
              read-only (pure tampilan dari lookup), sama persis referensinya. */}
          <ExcelBlock title={`Production & MRP Schedule » ${title}, Booking Tanki`}>
            <ExcelRow>
              <ExcelField label="Order">
                <OrderLookup
                  bare
                  value={manualScheduleForm.order}
                  onChange={(order) => {
                    setManualScheduleForm((f) => ({ ...f, order }));
                    setManualScheduleOrderNotFound(false);
                  }}
                  onFound={(data) => {
                    setManualScheduleOrderNotFound(false);
                    // %GR>95%/Teco (2026-12-17, instruksi eksplisit user) --
                    // Order ini TIDAK BISA dibooking sama sekali (bukan cuma
                    // peringatan spt manualScheduleConflict): kosongkan lagi
                    // field Order & turunannya, tampilkan popup, JANGAN isi
                    // Material Number/dst-nya.
                    if (isOrderDoneOrTeco(data.pctGR)) {
                      setManualScheduleOrderDone({ order: data.order, pctGR: data.pctGR ?? "" });
                      setManualScheduleForm((f) => ({
                        ...f,
                        order: "",
                        materialNumber: "",
                        batch: "",
                        materialDescription: "",
                        orderQty: "",
                        plant: "",
                      }));
                      return;
                    }
                    setManualScheduleForm((f) => ({
                      ...f,
                      materialNumber: data.materialNumber ?? "",
                      batch: data.batch ?? "",
                      materialDescription: data.materialDescription ?? "",
                      orderQty: data.orderQty ?? "",
                      plant: data.plant ?? "",
                    }));
                  }}
                  onNotFound={() => {
                    // Bersihkan field turunan dari lookup SEBELUMNYA supaya
                    // tidak ada data BASI yg nempel begitu Order diganti jadi
                    // tidak ketemu (lihat komentar onNotFound di OrderLookup.tsx).
                    setManualScheduleOrderNotFound(true);
                    setManualScheduleForm((f) => ({
                      ...f,
                      materialNumber: "",
                      batch: "",
                      materialDescription: "",
                      orderQty: "",
                      plant: "",
                    }));
                  }}
                />
              </ExcelField>
              <ExcelField label="Material Number *">
                <input
                  value={manualScheduleForm.materialNumber}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, materialNumber: e.target.value }))}
                />
              </ExcelField>
              <ExcelField label="Material Description *">
                <input
                  value={manualScheduleForm.materialDescription}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, materialDescription: e.target.value }))}
                />
              </ExcelField>
            </ExcelRow>
            <ExcelRow>
              <ExcelField label="Batch *">
                <input
                  value={manualScheduleForm.batch}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, batch: e.target.value }))}
                />
              </ExcelField>
              <ExcelField label="Order Qty (KG) *">
                <input
                  value={manualScheduleForm.orderQty}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, orderQty: e.target.value }))}
                />
              </ExcelField>
              <ExcelField label="Plant *">
                <select
                  value={manualScheduleForm.plant}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, plant: e.target.value }))}
                >
                  <option value="">-- Pilih Plant --</option>
                  <option value="1101">1101</option>
                  <option value="1201">1201</option>
                </select>
              </ExcelField>
            </ExcelRow>
            <ExcelRow>
              <ExcelField label="Code Tanki *">
                <TankSelect
                  bare
                  id="manual-schedule-tank"
                  value={manualScheduleForm.codeTanki}
                  onChange={(v) => setManualScheduleForm((f) => ({ ...f, codeTanki: v }))}
                />
              </ExcelField>
              <ExcelField label="IU Plant">
                <input value={manualScheduleIuPlant} readOnly />
              </ExcelField>
              <ExcelField label="Rencana Mulai">
                <input
                  type="datetime-local"
                  value={manualScheduleForm.scheduledDate}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, scheduledDate: e.target.value }))}
                />
              </ExcelField>
            </ExcelRow>
            <ExcelRow>
              <ExcelField label="Booked By">
                <input value={manualScheduleBookedByLabel} readOnly />
              </ExcelField>
              <ExcelField label="Catatan">
                <input
                  value={manualScheduleForm.note}
                  onChange={(e) => setManualScheduleForm((f) => ({ ...f, note: e.target.value }))}
                />
              </ExcelField>
            </ExcelRow>
          </ExcelBlock>
          {manualScheduleOrderNotFound && (
            <div
              style={{
                margin: "10px 0 0",
                fontSize: "0.78rem",
                color: "#92400e",
                background: "#fef3c7",
                padding: "6px 10px",
                borderRadius: 6,
              }}
            >
              ⚠ Order ini belum ada di Referensi Order / PO (SAP-COOISPI). Isi manual Material Number, Material
              Description, Batch, Order Qty (KG), dan Plant di atas.
            </div>
          )}
          <p style={{ margin: "10px 0 0", fontSize: "0.78rem", color: "var(--text-muted)" }}>
            * Wajib diisi: Order, Material Number, Material Description, Batch, Order Qty (KG), Plant, Code Tanki,
            Rencana Mulai. Material Number/Material Description/Batch/Order Qty (KG)/Plant otomatis terisi dari
            Referensi Order/PO kalau Order-nya ketemu -- kalau belum, isi manual. IU Plant otomatis terisi dari
            Master Data » Daftar Code Tanki begitu Code Tanki dipilih; Booked By otomatis nama Anda; Catatan
            opsional. Tanki langsung tampil "Terisi" (sumber Booking) di Tank Monitoring, dan kartu ini langsung
            muncul di Kalender PWO Schedule & Queue sesuai Rencana Mulai.
          </p>
          {manualScheduleError && <p className="error-text" style={{ margin: "8px 0 0" }}>{manualScheduleError}</p>}
          {/* Peringatan tanki sudah dibooking Order lain (2026-11-17) -- lihat
              komentar `manualScheduleConflict` di atas. */}
          {manualScheduleConflict && (
            <div style={{ margin: "8px 0 0", padding: "8px 10px", borderRadius: 6, background: "#fef3c7", color: "#92400e", fontSize: "0.82rem" }}>
              ⚠ Tanki {manualScheduleForm.codeTanki.trim()} masih dibooking aktif oleh Order {manualScheduleConflict.order}
              {manualScheduleConflict.plannedStart ? ` (rencana mulai ${formatDateTime(manualScheduleConflict.plannedStart)})` : ""}. Tetap
              lanjutkan juga?
              <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
                <button
                  type="button"
                  className="btn"
                  style={{ padding: "4px 10px" }}
                  onClick={() => manualScheduleMutation.mutate(true)}
                >
                  Tetap Lanjutkan
                </button>
                <button
                  type="button"
                  className="btn btn-outline"
                  style={{ padding: "4px 10px" }}
                  onClick={() => setManualScheduleConflict(null)}
                >
                  Batal
                </button>
              </div>
            </div>
          )}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
            {/* "Batal Booking" (2026-12-17, instruksi eksplisit user: tombol ini
                HARUS selalu tampil di popup-nya sendiri, BUKAN cuma muncul
                begitu peringatan konflik sudah terjadi) -- disabled selama
                Code Tanki yg diketik belum ketahuan sedang dibooking Order
                lain (`conflictingOrderForTypedTank`, lihat komentar di atas).
                Begitu diklik: batalkan booking Order lain itu lewat POST
                /booking/cancel, lalu otomatis coba simpan ulang booking yg
                sedang diisi (lihat cancelConflictBookingMutation di atas). */}
            <button
              type="button"
              className="btn btn-danger"
              disabled={!conflictingOrderForTypedTank || cancelConflictBookingMutation.isPending}
              title={
                conflictingOrderForTypedTank
                  ? `Batalkan booking Order ${conflictingOrderForTypedTank} di Code Tanki ini`
                  : "Tidak ada booking Order lain yg aktif di Code Tanki ini"
              }
              onClick={() => conflictingOrderForTypedTank && cancelConflictBookingMutation.mutate(conflictingOrderForTypedTank)}
            >
              {cancelConflictBookingMutation.isPending ? "Membatalkan..." : "Batal Booking"}
            </button>
            <button className="btn btn-success" type="button" disabled={manualScheduleMutation.isPending} onClick={handleManualScheduleSave}>
              {manualScheduleMutation.isPending ? "Menyimpan..." : "Simpan Booking"}
            </button>
          </div>
        </Modal>
      )}

      {/* Popup pemberitahuan "Order %GR>95%/Teco, tidak bisa dibooking"
          (2026-12-17, instruksi eksplisit user) -- lihat komentar
          `manualScheduleOrderDone` & `isOrderDoneOrTeco` di atas. Modal TERPISAH
          (bukan banner inline spt manualScheduleConflict/manualScheduleOrderNotFound)
          krn ini hard-stop yg wajib disadari user, bukan sekadar info sambil lalu. */}
      {manualScheduleOrderDone && (
        <Modal title="Order Tidak Bisa Dibooking" onClose={() => setManualScheduleOrderDone(null)} width={460}>
          <p style={{ margin: 0 }}>
            Order <strong>{manualScheduleOrderDone.order}</strong> yang Anda masukkan %GR-nya sudah{" "}
            <strong>{manualScheduleOrderDone.pctGR}</strong> (lebih dari 95%, atau sudah berstatus <strong>Teco</strong> di SAP) --
            Order ini dianggap sudah selesai, sehingga tidak bisa dibooking lagi. Periksa kembali nomor Order-nya, atau
            gunakan Order lain.
          </p>
          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
            <button type="button" className="btn" onClick={() => setManualScheduleOrderDone(null)}>
              Mengerti
            </button>
          </div>
        </Modal>
      )}

      {pendingTankChange && (
        <TankChangeConfirmDialog
          previousTank={pendingTankChange.previousTank}
          newTanks={pendingTankChange.newTanks}
          onCancel={cancelTankChange}
          onConfirm={confirmTankChange}
        />
      )}

      {bookingEv && (
        <BookingEditModal
          ev={bookingEv}
          section={section}
          onClose={() => setBookingEv(null)}
          readOnly={bookingAccessLevel === "VIEW"}
        />
      )}
    </div>
  );
}
