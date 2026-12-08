import { ChangeEvent, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, ApiError } from "../../api/client";
import DataTable from "../../components/DataTable";
import Modal from "../../components/Modal";
import { formatDateTime } from "../../lib/datetime";
import { useAuth } from "../../auth/AuthContext";

interface MasterOrderRow {
  order: string;
  batch: string | null;
  materialNumber: string | null;
  materialDescription: string | null;
  orderQty: string | null;
  plant: string | null;
  deliveredQtyLiter: string | null;
  basicStartDate: string | null;
  basicFinishDate: string | null;
  systemStatus: string | null;
  unitOfMeasure: string | null;
  pctGR: string | null;
  actStartDate: string | null;
  actEndDate: string | null;
  volume: string | null;
  deliveredQtyPcs: string | null;
  orderQtyPcs: string | null;
  abcIndicatorDescription: string | null;
  todayAtp: string | null;
  t7Atp: string | null;
  jenis: string | null;
  warnaDasar: string | null;
  documentHeaderText: string | null;
  abcIndicator: string | null;
  orderType: string | null;
}

const ORDER_COLUMN_DEFS: { key: keyof MasterOrderRow; label: string }[] = [
  { key: "order", label: "Order" },
  { key: "materialNumber", label: "Material Number" },
  { key: "materialDescription", label: "Material description" },
  { key: "batch", label: "Batch" },
  { key: "deliveredQtyLiter", label: "Delivered quantity (GMEIN)/LITER" },
  { key: "orderQty", label: "Order quantity (GMEIN)/LITER" },
  { key: "plant", label: "Plant" },
  { key: "basicStartDate", label: "Basic start date" },
  { key: "basicFinishDate", label: "Basic finish date" },
  { key: "systemStatus", label: "System Status" },
  { key: "unitOfMeasure", label: "Unit of measure (=GMEIN)" },
  { key: "pctGR", label: "% GR" },
  { key: "actStartDate", label: "ACT START DATE" },
  { key: "actEndDate", label: "ACT END DATE" },
  { key: "volume", label: "VOLUME" },
  { key: "deliveredQtyPcs", label: "Delivered quantity (GMEIN) Pcs" },
  { key: "orderQtyPcs", label: "Order quantity (GMEIN) Pcs" },
  { key: "abcIndicatorDescription", label: "ABC Indicator description" },
  { key: "todayAtp", label: "Today-Atp" },
  { key: "t7Atp", label: "T+7-Atp" },
  { key: "jenis", label: "JENIS" },
  { key: "warnaDasar", label: "WARNA DASAR" },
  { key: "documentHeaderText", label: "Document Header Text" },
  { key: "abcIndicator", label: "ABC Indicator" },
  { key: "orderType", label: "Order Type" },
];

const ORDER_COLUMNS = ORDER_COLUMN_DEFS.map((c) => ({
  key: c.key,
  label: c.label,
  render: (r: MasterOrderRow) => r[c.key] ?? "-",
}));

interface MasterPartYamahaRow {
  id: number;
  materialNumber: string;
  itemNoYamaha: string;
  itemName: string;
}

interface MasterTankRow {
  code: string;
  taTb: string | null;
  tankCapacity: string | null;
  newNumber: string | null;
  locationPlant: string | null;
  typeTanki: string | null;
}

interface MasterMesinRow {
  code: string;
  lokasi: string | null;
}

interface MasterEmployeeRow {
  employeeId: string;
  fullName: string;
  organization: string | null;
  jobPosition: string | null;
  departemen: string | null;
  plant: string | null;
  email: string | null;
}

interface MaterialFlowRow {
  materialNumber: string;
  materialDescription: string | null;
  premixRequired: boolean;
  millingRequired: boolean;
  aftermixRequired: boolean;
  colourMatchingRequired: boolean;
  qcRequired: boolean;
  approvalRequired: boolean;
  packingRequired: boolean;
}

interface LastUpdated {
  cooispi: string | null;
  tanki: string | null;
  mesin: string | null;
  employee: string | null;
  flow: string | null;
  partYamaha: string | null;
}

function LastUpdatedNote({ value }: { value: string | null | undefined }) {
  return (
    <p style={{ margin: "0 0 12px", fontSize: "0.85rem", color: "var(--text-muted)" }}>
      Terakhir diupdate:{" "}
      <strong style={{ color: "var(--text)" }}>{value ? formatDateTime(value) : "Belum pernah diimpor"}</strong>
    </p>
  );
}

function FlowBadge({ on }: { on: boolean }) {
  return (
    <span
      style={{
        display: "inline-block",
        width: 22,
        textAlign: "center",
        fontWeight: 700,
        color: on ? "var(--success)" : "var(--text-muted)",
      }}
    >
      {on ? "✓" : "-"}
    </span>
  );
}

/** Checkbox kolom proses di tabel "Material Flow Saat Ini" (2026-08-27,
 * instruksi eksplisit user) -- HANYA administrator (FULL_ACCESS) yg boleh
 * mengedit langsung dari tabel Master Data ini; user lain tetap lihat
 * FlowBadge read-only spt sebelumnya. Baris QC & Packing SENGAJA tidak
 * pernah bisa dilepas centangnya (wajib mutlak utk semua Material, sama
 * spt gerbang di MaterialFlowPanel.tsx / lib/stageGate.ts). */
function FlowCheckbox({
  checked,
  disabled,
  pending,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  pending?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled || pending}
      onChange={(e) => onToggle(e.target.checked)}
      style={{ cursor: disabled ? "not-allowed" : "pointer" }}
    />
  );
}

type Tab = "cooispi" | "tanki" | "mesin" | "employee" | "flow" | "partYamaha";

function ImportCard({
  title,
  description,
  onImport,
  isPending,
  result,
  error,
}: {
  title: string;
  description: string;
  onImport: (file: File, mode: "replace" | "append") => void;
  isPending: boolean;
  result: string;
  error: string;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<"replace" | "append">("replace");

  function handleFileChange(e: ChangeEvent<HTMLInputElement>) {
    setFile(e.target.files?.[0] ?? null);
  }

  return (
    <div className="panel">
      <div className="panel-header">{title}</div>
      <div className="panel-body">
        <p style={{ marginTop: 0, color: "var(--text-muted)", fontSize: "0.85rem" }}>{description}</p>
        <div className="field-grid">
          <div className="field">
            <label>File CSV / Excel (.csv, .xlsx)</label>
            <input type="file" accept=".csv,.xlsx,.xls" onChange={handleFileChange} />
          </div>
          <div className="field">
            <label>Mode Import</label>
            <select value={mode} onChange={(e) => setMode(e.target.value as "replace" | "append")}>
              <option value="replace">Ganti semua data lama</option>
              <option value="append">Tambahkan / update ke data yang ada</option>
            </select>
          </div>
        </div>
        {error && <p className="error-text">{error}</p>}
        {result && <p className="status-text">{result}</p>}
        <button
          className="btn"
          style={{ marginTop: 12 }}
          disabled={!file || isPending}
          onClick={() => file && onImport(file, mode)}
        >
          {isPending ? "Mengunggah..." : "Import Data"}
        </button>
      </div>
    </div>
  );
}

export default function MasterDataPage() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  /** Hanya administrator (FULL_ACCESS) yg boleh edit ceklis proses langsung
   * dari tabel Master Data ini (2026-08-27, instruksi eksplisit user) --
   * BEDA dari panel "Info Proses Material" (MaterialFlowPanel.tsx) yg
   * sengaja juga membolehkan akses INPUT, lihat requireWrite di
   * masterdata.routes.ts. Endpoint PUT yg dipakai di sini sama persis,
   * cuma UI di halaman ini yg dikunci lebih ketat. */
  const canEditFlow = user?.access === "FULL_ACCESS";
  /** Sama spt canEditFlow -- email dipakai fitur Notifikasi Order Macet, cuma
   * administrator (FULL_ACCESS) yg boleh mengedit langsung dari tabel ini
   * (karyawan sendiri juga bisa isi emailnya lewat Settings > Profil). */
  const canEditEmployee = user?.access === "FULL_ACCESS";
  /** Sama spt canEditFlow/canEditEmployee -- Type Tanki menentukan rute
   * produksi ke tanki fisik yg benar (2026-10-21, instruksi eksplisit user:
   * laporan lapangan tank TA.01800.014 salah tercatat SOLID padahal
   * METALLIC), jadi dikunci FULL_ACCESS sama spt endpoint-nya di server. */
  const canEditTankType = user?.access === "FULL_ACCESS";
  /** Sama spt canEditTankType dkk -- tombol Edit/Hapus/Add Code Mesin di
   * tabel ini dikunci FULL_ACCESS (2026-12-07, instruksi eksplisit user),
   * meski endpoint PUT /mesin/:code sendiri `requireWrite` (dipakai jg oleh
   * Dashboard > Mesin Monitoring utk koreksi Lokasi rutin oleh SPV) --
   * konsisten dgn gaya tab lain di Master Data yg dikunci lebih ketat drpd
   * izin minimum backend-nya. */
  const canEditMesin = user?.access === "FULL_ACCESS";
  const [tab, setTab] = useState<Tab>("cooispi");

  const [orderResult, setOrderResult] = useState("");
  const [orderError, setOrderError] = useState("");
  const [tankResult, setTankResult] = useState("");
  const [tankError, setTankError] = useState("");
  const [tankSearch, setTankSearch] = useState("");
  const [mesinResult, setMesinResult] = useState("");
  const [mesinError, setMesinError] = useState("");
  const [mesinSearch, setMesinSearch] = useState("");
  const [orderSearch, setOrderSearch] = useState("");
  const [employeeResult, setEmployeeResult] = useState("");
  const [employeeError, setEmployeeError] = useState("");
  const [employeeSearch, setEmployeeSearch] = useState("");
  const [flowResult, setFlowResult] = useState("");
  const [flowError, setFlowError] = useState("");
  const [flowSearch, setFlowSearch] = useState("");
  const [partYamahaResult, setPartYamahaResult] = useState("");
  const [partYamahaError, setPartYamahaError] = useState("");
  const [partYamahaSearch, setPartYamahaSearch] = useState("");

  const lastUpdatedQuery = useQuery({
    queryKey: ["master-last-updated"],
    queryFn: () => api.get<{ success: boolean; data: LastUpdated }>("/master-data/last-updated").then((r) => r.data),
  });

  const ordersQuery = useQuery({
    queryKey: ["master-orders", orderSearch],
    queryFn: () =>
      api
        .get<{ success: boolean; data: MasterOrderRow[]; total: number }>(`/master-data/orders?search=${encodeURIComponent(orderSearch)}`)
        .then((r) => r),
  });

  const tanksQuery = useQuery({
    queryKey: ["master-tanks-full", tankSearch],
    queryFn: () =>
      api
        .get<{ success: boolean; data: MasterTankRow[] }>(`/master-data/tanks/full?search=${encodeURIComponent(tankSearch)}`)
        .then((r) => r.data),
  });

  const partYamahaQuery = useQuery({
    queryKey: ["master-part-yamaha", partYamahaSearch],
    queryFn: () =>
      api
        .get<{ success: boolean; data: MasterPartYamahaRow[]; total: number }>(
          `/master-data/part-yamaha?search=${encodeURIComponent(partYamahaSearch)}`
        )
        .then((r) => r),
  });

  const mesinQuery = useQuery({
    queryKey: ["master-mesin-full", mesinSearch],
    queryFn: () =>
      api
        .get<{ success: boolean; data: MasterMesinRow[] }>(`/master-data/mesin/full?search=${encodeURIComponent(mesinSearch)}`)
        .then((r) => r.data),
  });

  const employeesQuery = useQuery({
    queryKey: ["master-employees", employeeSearch],
    queryFn: () =>
      api
        .get<{ success: boolean; data: MasterEmployeeRow[] }>(`/master-data/employees?search=${encodeURIComponent(employeeSearch)}`)
        .then((r) => r.data),
  });

  const importOrders = useMutation({
    mutationFn: (payload: { file: File; mode: string }) => {
      const formData = new FormData();
      formData.append("file", payload.file);
      formData.append("mode", payload.mode);
      return api.post<{ message: string }>("/master-data/orders/import", formData);
    },
    onSuccess: (res) => {
      setOrderResult(res.message);
      setOrderError("");
      queryClient.invalidateQueries({ queryKey: ["master-orders"] });
      queryClient.invalidateQueries({ queryKey: ["master-last-updated"] });
    },
    onError: (err) => {
      setOrderError(err instanceof ApiError ? err.message : "Gagal mengimpor data Order.");
      setOrderResult("");
    },
  });

  const importTanks = useMutation({
    mutationFn: (payload: { file: File; mode: string }) => {
      const formData = new FormData();
      formData.append("file", payload.file);
      formData.append("mode", payload.mode);
      return api.post<{ message: string }>("/master-data/tanks/import", formData);
    },
    onSuccess: (res) => {
      setTankResult(res.message);
      setTankError("");
      queryClient.invalidateQueries({ queryKey: ["master-tanks-full"] });
      queryClient.invalidateQueries({ queryKey: ["master-tanks"] });
      queryClient.invalidateQueries({ queryKey: ["master-last-updated"] });
    },
    onError: (err) => {
      setTankError(err instanceof ApiError ? err.message : "Gagal mengimpor Code Tanki.");
      setTankResult("");
    },
  });

  const importPartYamaha = useMutation({
    mutationFn: (payload: { file: File; mode: string }) => {
      const formData = new FormData();
      formData.append("file", payload.file);
      formData.append("mode", payload.mode);
      return api.post<{ message: string }>("/master-data/part-yamaha/import", formData);
    },
    onSuccess: (res) => {
      setPartYamahaResult(res.message);
      setPartYamahaError("");
      queryClient.invalidateQueries({ queryKey: ["master-part-yamaha"] });
      queryClient.invalidateQueries({ queryKey: ["master-last-updated"] });
    },
    onError: (err) => {
      setPartYamahaError(err instanceof ApiError ? err.message : "Gagal mengimpor Master Part Yamaha.");
      setPartYamahaResult("");
    },
  });

  const importMesin = useMutation({
    mutationFn: (payload: { file: File; mode: string }) => {
      const formData = new FormData();
      formData.append("file", payload.file);
      formData.append("mode", payload.mode);
      return api.post<{ message: string }>("/master-data/mesin/import", formData);
    },
    onSuccess: (res) => {
      setMesinResult(res.message);
      setMesinError("");
      queryClient.invalidateQueries({ queryKey: ["master-mesin-full"] });
      queryClient.invalidateQueries({ queryKey: ["master-last-updated"] });
    },
    onError: (err) => {
      setMesinError(err instanceof ApiError ? err.message : "Gagal mengimpor Code Mesin.");
      setMesinResult("");
    },
  });

  // Pop-up Edit, tombol Hapus, & pop-up Add Code Mesin baru (2026-12-07,
  // instruksi eksplisit user) -- endpoint POST/PUT/DELETE /master-data/mesin
  // SUDAH ADA sebelumnya (dipakai Dashboard > Mesin Monitoring), di sini
  // cuma disambungkan jg ke tabel Master Data, pola SAMA PERSIS dgn
  // Tanki/Data Karyawan di atas.
  const [mesinFieldError, setMesinFieldError] = useState("");
  const [editMesinCode, setEditMesinCode] = useState<string | null>(null);
  const [editMesinLokasi, setEditMesinLokasi] = useState("");
  const [editMesinError, setEditMesinError] = useState("");

  function startEditMesin(row: MasterMesinRow) {
    setEditMesinCode(row.code);
    setEditMesinLokasi(row.lokasi ?? "");
    setEditMesinError("");
  }

  const updateMesinMutation = useMutation({
    mutationFn: () =>
      api
        .put<{ success: boolean; data: MasterMesinRow }>(`/master-data/mesin/${encodeURIComponent(editMesinCode!)}`, {
          lokasi: editMesinLokasi.trim(),
        })
        .then((r) => r.data),
    onSuccess: (updatedRow) => {
      queryClient.setQueryData<MasterMesinRow[]>(["master-mesin-full", mesinSearch], (old) =>
        old?.map((r) => (r.code === updatedRow.code ? updatedRow : r))
      );
      setEditMesinCode(null);
    },
    onError: (err) => setEditMesinError(err instanceof ApiError ? err.message : "Gagal menyimpan Code Mesin."),
  });

  const deleteMesinMutation = useMutation({
    mutationFn: (code: string) => api.delete(`/master-data/mesin/${encodeURIComponent(code)}`),
    onSuccess: () => {
      setMesinFieldError("");
      queryClient.invalidateQueries({ queryKey: ["master-mesin-full"] });
    },
    onError: (err) => setMesinFieldError(err instanceof ApiError ? err.message : "Gagal menghapus Code Mesin."),
  });

  const [addMesinOpen, setAddMesinOpen] = useState(false);
  const [addMesinCode, setAddMesinCode] = useState("");
  const [addMesinLokasi, setAddMesinLokasi] = useState("");
  const [addMesinError, setAddMesinError] = useState("");

  const createMesinMutation = useMutation({
    mutationFn: () =>
      api
        .post<{ success: boolean; data: MasterMesinRow }>("/master-data/mesin", {
          code: addMesinCode.trim(),
          lokasi: addMesinLokasi.trim(),
        })
        .then((r) => r.data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["master-mesin-full"] });
      setAddMesinOpen(false);
      setAddMesinCode("");
      setAddMesinLokasi("");
    },
    onError: (err) => setAddMesinError(err instanceof ApiError ? err.message : "Gagal menambahkan Code Mesin."),
  });

  const flowQuery = useQuery({
    queryKey: ["master-material-flow", flowSearch],
    queryFn: () =>
      api
        .get<{ success: boolean; data: MaterialFlowRow[] }>(`/master-data/material-flow?search=${encodeURIComponent(flowSearch)}`)
        .then((r) => r.data),
  });

  const importEmployees = useMutation({
    mutationFn: (payload: { file: File; mode: string }) => {
      const formData = new FormData();
      formData.append("file", payload.file);
      formData.append("mode", payload.mode);
      return api.post<{ message: string }>("/master-data/employees/import", formData);
    },
    onSuccess: (res) => {
      setEmployeeResult(res.message);
      setEmployeeError("");
      queryClient.invalidateQueries({ queryKey: ["master-employees"] });
      queryClient.invalidateQueries({ queryKey: ["master-last-updated"] });
    },
    onError: (err) => {
      setEmployeeError(err instanceof ApiError ? err.message : "Gagal mengimpor data karyawan.");
      setEmployeeResult("");
    },
  });

  const importFlow = useMutation({
    mutationFn: (payload: { file: File; mode: string }) => {
      const formData = new FormData();
      formData.append("file", payload.file);
      formData.append("mode", payload.mode);
      return api.post<{ message: string }>("/master-data/material-flow/import", formData);
    },
    onSuccess: (res) => {
      setFlowResult(res.message);
      setFlowError("");
      queryClient.invalidateQueries({ queryKey: ["master-material-flow"] });
      queryClient.invalidateQueries({ queryKey: ["master-last-updated"] });
    },
    onError: (err) => {
      setFlowError(err instanceof ApiError ? err.message : "Gagal mengimpor Material Flow.");
      setFlowResult("");
    },
  });

  const [flowFieldError, setFlowFieldError] = useState("");
  const [pendingFlowCell, setPendingFlowCell] = useState<string | null>(null);

  const updateFlowField = useMutation({
    mutationFn: ({ materialNumber, field, value }: { materialNumber: string; field: keyof MaterialFlowRow; value: boolean }) =>
      api
        .put<{ success: boolean; data: MaterialFlowRow }>(`/master-data/material-flow/${encodeURIComponent(materialNumber)}`, {
          [field]: value,
        })
        .then((r) => r.data),
    onMutate: ({ materialNumber, field }) => {
      setFlowFieldError("");
      setPendingFlowCell(`${materialNumber}:${field}`);
    },
    onSuccess: (updatedRow, { materialNumber }) => {
      queryClient.setQueryData<MaterialFlowRow[]>(["master-material-flow", flowSearch], (old) =>
        old?.map((r) => (r.materialNumber === materialNumber ? updatedRow : r))
      );
    },
    onError: (err) => setFlowFieldError(err instanceof ApiError ? err.message : "Gagal menyimpan perubahan Material Flow."),
    onSettled: () => setPendingFlowCell(null),
  });

  /** QC & Packing (`mandatory`) SENGAJA tidak bisa dilepas centangnya, sama
   * spt gerbang MaterialFlowPanel.tsx -- wajib mutlak utk semua Material.
   * Non-admin tetap lihat FlowBadge read-only spt sebelumnya. */
  function renderFlowCell(row: MaterialFlowRow, field: keyof MaterialFlowRow, mandatory = false) {
    const value = Boolean(row[field]);
    if (!canEditFlow) return <FlowBadge on={value} />;
    return (
      <FlowCheckbox
        checked={value}
        disabled={mandatory}
        pending={pendingFlowCell === `${row.materialNumber}:${field}`}
        onToggle={(next) => updateFlowField.mutate({ materialNumber: row.materialNumber, field, value: next })}
      />
    );
  }

  const [employeeFieldError, setEmployeeFieldError] = useState("");

  // Pop-up Edit & tombol Hapus per baris Data Karyawan (2026-12-07, instruksi
  // eksplisit user) -- SEMUA kolom (Full Name/Organization/Job Position/
  // Departemen/Plant/Email) sekarang dikoreksi lewat 1 pop-up, pola SAMA
  // PERSIS dgn pop-up Edit User di UserManagementPage.tsx (klik "Edit" di
  // baris tabel -> isi form -> Simpan/Batal), GANTI dari input Email inline
  // per sel yg sebelumnya satu-satunya cara edit (EmailCell, SEKARANG sudah
  // tidak dipakai lagi).
  type EmployeeEditForm = { fullName: string; organization: string; jobPosition: string; departemen: string; plant: string; email: string };
  const emptyEmployeeEditForm: EmployeeEditForm = { fullName: "", organization: "", jobPosition: "", departemen: "", plant: "", email: "" };
  const [editEmployeeId, setEditEmployeeId] = useState<string | null>(null);
  const [editEmployeeForm, setEditEmployeeForm] = useState<EmployeeEditForm>(emptyEmployeeEditForm);
  const [editEmployeeError, setEditEmployeeError] = useState("");

  function startEditEmployee(row: MasterEmployeeRow) {
    setEditEmployeeId(row.employeeId);
    setEditEmployeeForm({
      fullName: row.fullName,
      organization: row.organization ?? "",
      jobPosition: row.jobPosition ?? "",
      departemen: row.departemen ?? "",
      plant: row.plant ?? "",
      email: row.email ?? "",
    });
    setEditEmployeeError("");
  }

  const updateEmployeeMutation = useMutation({
    mutationFn: () =>
      api
        .put<{ success: boolean; data: MasterEmployeeRow }>(`/master-data/employees/${encodeURIComponent(editEmployeeId!)}`, {
          fullName: editEmployeeForm.fullName.trim(),
          organization: editEmployeeForm.organization.trim(),
          jobPosition: editEmployeeForm.jobPosition.trim(),
          departemen: editEmployeeForm.departemen.trim(),
          plant: editEmployeeForm.plant.trim(),
          email: editEmployeeForm.email.trim(),
        })
        .then((r) => r.data),
    onSuccess: (updatedRow) => {
      queryClient.setQueryData<MasterEmployeeRow[]>(["master-employees", employeeSearch], (old) =>
        old?.map((r) => (r.employeeId === updatedRow.employeeId ? updatedRow : r))
      );
      setEditEmployeeId(null);
    },
    onError: (err) => setEditEmployeeError(err instanceof ApiError ? err.message : "Gagal menyimpan perubahan Data Karyawan."),
  });

  const deleteEmployeeMutation = useMutation({
    mutationFn: (employeeId: string) => api.delete(`/master-data/employees/${encodeURIComponent(employeeId)}`),
    onSuccess: () => {
      setEmployeeFieldError("");
      queryClient.invalidateQueries({ queryKey: ["master-employees"] });
    },
    onError: (err) => setEmployeeFieldError(err instanceof ApiError ? err.message : "Gagal menghapus data karyawan."),
  });

  // Pop-up "Add Karyawan Baru" (2026-12-07, instruksi eksplisit user) --
  // sebelumnya karyawan baru cuma bisa masuk lewat import ulang file Excel/CSV.
  type EmployeeAddForm = EmployeeEditForm & { employeeId: string };
  const [addEmployeeOpen, setAddEmployeeOpen] = useState(false);
  const [addEmployeeForm, setAddEmployeeForm] = useState<EmployeeAddForm>({ employeeId: "", ...emptyEmployeeEditForm });
  const [addEmployeeError, setAddEmployeeError] = useState("");

  const createEmployeeMutation = useMutation({
    mutationFn: () =>
      api.post<{ success: boolean; data: MasterEmployeeRow }>("/master-data/employees", {
        employeeId: addEmployeeForm.employeeId.trim(),
        fullName: addEmployeeForm.fullName.trim(),
        organization: addEmployeeForm.organization.trim(),
        jobPosition: addEmployeeForm.jobPosition.trim(),
        departemen: addEmployeeForm.departemen.trim(),
        plant: addEmployeeForm.plant.trim(),
        email: addEmployeeForm.email.trim(),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["master-employees"] });
      setAddEmployeeOpen(false);
      setAddEmployeeForm({ employeeId: "", ...emptyEmployeeEditForm });
    },
    onError: (err) => setAddEmployeeError(err instanceof ApiError ? err.message : "Gagal menambahkan karyawan baru."),
  });

  const [tankFieldError, setTankFieldError] = useState("");

  // Pop-up Edit, tombol Hapus, & pop-up Add Code Tanki baru (2026-12-07,
  // instruksi eksplisit user) -- GANTI dari TankTypeCell inline (cuma Type
  // Tanki) jadi 1 pop-up utk SEMUA kolom, pola SAMA PERSIS dgn Data Karyawan
  // di atas (`startEditEmployee`/`updateEmployeeMutation`/dst).
  type TankEditForm = { taTb: string; tankCapacity: string; newNumber: string; locationPlant: string; typeTanki: string };
  const emptyTankForm: TankEditForm = { taTb: "", tankCapacity: "", newNumber: "", locationPlant: "", typeTanki: "" };
  const [editTankCode, setEditTankCode] = useState<string | null>(null);
  const [editTankForm, setEditTankForm] = useState<TankEditForm>(emptyTankForm);
  const [editTankError, setEditTankError] = useState("");

  function startEditTank(row: MasterTankRow) {
    setEditTankCode(row.code);
    setEditTankForm({
      taTb: row.taTb ?? "",
      tankCapacity: row.tankCapacity ?? "",
      newNumber: row.newNumber ?? "",
      locationPlant: row.locationPlant ?? "",
      typeTanki: row.typeTanki ?? "",
    });
    setEditTankError("");
  }

  const updateTankMutation = useMutation({
    mutationFn: () =>
      api
        .put<{ success: boolean; data: MasterTankRow }>(`/master-data/tanks/${encodeURIComponent(editTankCode!)}`, {
          taTb: editTankForm.taTb.trim(),
          tankCapacity: editTankForm.tankCapacity.trim(),
          newNumber: editTankForm.newNumber.trim(),
          locationPlant: editTankForm.locationPlant.trim(),
          typeTanki: editTankForm.typeTanki.trim(),
        })
        .then((r) => r.data),
    onSuccess: (updatedRow) => {
      queryClient.setQueryData<MasterTankRow[]>(["master-tanks-full", tankSearch], (old) =>
        old?.map((r) => (r.code === updatedRow.code ? updatedRow : r))
      );
      setEditTankCode(null);
    },
    onError: (err) => setEditTankError(err instanceof ApiError ? err.message : "Gagal menyimpan Code Tanki."),
  });

  const deleteTankMutation = useMutation({
    mutationFn: (code: string) => api.delete(`/master-data/tanks/${encodeURIComponent(code)}`),
    onSuccess: () => {
      setTankFieldError("");
      queryClient.invalidateQueries({ queryKey: ["master-tanks-full"] });
    },
    onError: (err) => setTankFieldError(err instanceof ApiError ? err.message : "Gagal menghapus Code Tanki."),
  });

  const [addTankOpen, setAddTankOpen] = useState(false);
  const [addTankCode, setAddTankCode] = useState("");
  const [addTankForm, setAddTankForm] = useState<TankEditForm>(emptyTankForm);
  const [addTankError, setAddTankError] = useState("");

  const createTankMutation = useMutation({
    mutationFn: () =>
      api
        .post<{ success: boolean; data: MasterTankRow }>("/master-data/tanks", {
          code: addTankCode.trim(),
          taTb: addTankForm.taTb.trim(),
          tankCapacity: addTankForm.tankCapacity.trim(),
          newNumber: addTankForm.newNumber.trim(),
          locationPlant: addTankForm.locationPlant.trim(),
          typeTanki: addTankForm.typeTanki.trim(),
        })
        .then((r) => r.data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["master-tanks-full"] });
      setAddTankOpen(false);
      setAddTankCode("");
      setAddTankForm(emptyTankForm);
    },
    onError: (err) => setAddTankError(err instanceof ApiError ? err.message : "Gagal menambahkan Code Tanki."),
  });

  const tankTypeOptions = useMemo(
    () => Array.from(new Set((tanksQuery.data ?? []).map((r) => r.typeTanki).filter((v): v is string => Boolean(v)))).sort(),
    [tanksQuery.data]
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 8 }}>
        <button className={`btn ${tab === "cooispi" ? "" : "btn-outline"}`} onClick={() => setTab("cooispi")}>
          Master Data Cooispi
        </button>
        <button className={`btn ${tab === "tanki" ? "" : "btn-outline"}`} onClick={() => setTab("tanki")}>
          Master Data Tanki
        </button>
        <button className={`btn ${tab === "mesin" ? "" : "btn-outline"}`} onClick={() => setTab("mesin")}>
          Master Data Mesin
        </button>
        <button className={`btn ${tab === "employee" ? "" : "btn-outline"}`} onClick={() => setTab("employee")}>
          Employee Data
        </button>
        <button className={`btn ${tab === "flow" ? "" : "btn-outline"}`} onClick={() => setTab("flow")}>
          Material Flow Proses
        </button>
        <button className={`btn ${tab === "partYamaha" ? "" : "btn-outline"}`} onClick={() => setTab("partYamaha")}>
          Master Part Yamaha
        </button>
      </div>

      {tab === "cooispi" && (
        <>
          <ImportCard
            title="Referensi Order / PO (SAP-COOISPI)"
            description='File wajib punya kolom header "Order" (boleh juga Batch, Material Number, Material Description, Order Quantity, Plant). Dulu data ini dibaca dari Spreadsheet eksternal — sekarang cukup export dari sana ke CSV/Excel lalu upload di sini.'
            onImport={(file, mode) => importOrders.mutate({ file, mode })}
            isPending={importOrders.isPending}
            result={orderResult}
            error={orderError}
          />

          <div className="panel">
            <div className="panel-header">
              Data Order Saat Ini ({ordersQuery.data?.data.length ?? 0} ditampilkan dari {ordersQuery.data?.total ?? 0} total)
            </div>
            <div className="panel-body">
              <LastUpdatedNote value={lastUpdatedQuery.data?.cooispi} />
              <input
                placeholder="Cari nomor Order..."
                value={orderSearch}
                onChange={(e) => setOrderSearch(e.target.value)}
                style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
              />
              <DataTable
                rowKey={(r: MasterOrderRow) => r.order}
                exportFileName="master-order-cooispi"
                storageKey="master-order-cooispi"
                rows={ordersQuery.data?.data ?? []}
                freezeFirstColumn
                columns={ORDER_COLUMNS}
              />
            </div>
          </div>
        </>
      )}

      {tab === "tanki" && (
        <>
          <ImportCard
            title="Daftar Code Tanki"
            description='File wajib punya kolom header "Code Tanki" (boleh juga TA/TB, Tank Capacity, New Number, Location / Plant, Type Tanki). File lama 1-kolom polos tetap didukung.'
            onImport={(file, mode) => importTanks.mutate({ file, mode })}
            isPending={importTanks.isPending}
            result={tankResult}
            error={tankError}
          />

          <div className="panel">
            <div
              className="panel-header"
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
            >
              <span>Code Tanki Saat Ini ({tanksQuery.data?.length ?? 0} ditampilkan)</span>
              {canEditTankType && (
                <button
                  className="btn btn-success"
                  type="button"
                  onClick={() => {
                    setAddTankCode("");
                    setAddTankForm(emptyTankForm);
                    setAddTankError("");
                    setAddTankOpen(true);
                  }}
                >
                  + Add Code Tanki
                </button>
              )}
            </div>
            <div className="panel-body">
              <LastUpdatedNote value={lastUpdatedQuery.data?.tanki} />
              {tankFieldError && <p style={{ color: "var(--danger)", fontSize: "0.85rem" }}>{tankFieldError}</p>}
              <input
                placeholder="Cari Code Tanki..."
                value={tankSearch}
                onChange={(e) => setTankSearch(e.target.value)}
                style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
              />
              <datalist id="tank-type-options">
                {tankTypeOptions.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
              <DataTable
                rowKey={(r: MasterTankRow) => r.code}
                exportFileName="master-tanki"
                storageKey="master-tanki"
                rows={tanksQuery.data ?? []}
                freezeFirstColumn
                columns={[
                  { key: "code", label: "Code Tanki", render: (r) => r.code },
                  { key: "taTb", label: "TA/TB", render: (r) => r.taTb ?? "-" },
                  { key: "tankCapacity", label: "Tank Capacity", render: (r) => r.tankCapacity ?? "-" },
                  { key: "newNumber", label: "New Number", render: (r) => r.newNumber ?? "-" },
                  { key: "locationPlant", label: "Location / Plant", render: (r) => r.locationPlant ?? "-" },
                  { key: "typeTanki", label: "Type Tanki", render: (r) => r.typeTanki ?? "-" },
                  ...(canEditTankType
                    ? [
                        {
                          key: "actions",
                          label: "Aksi",
                          render: (r: MasterTankRow) => (
                            <div style={{ display: "flex", gap: 6 }}>
                              <button className="btn btn-outline" type="button" onClick={() => startEditTank(r)}>
                                Edit
                              </button>
                              <button
                                className="btn btn-danger"
                                type="button"
                                onClick={() => {
                                  if (confirm(`Hapus Code Tanki ${r.code}?`)) deleteTankMutation.mutate(r.code);
                                }}
                              >
                                Hapus
                              </button>
                            </div>
                          ),
                          csvValue: () => "",
                        },
                      ]
                    : []),
                ]}
              />
            </div>
          </div>

          {editTankCode && (
            <Modal title={`Edit Code Tanki — ${editTankCode}`} onClose={() => setEditTankCode(null)} width={560}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setEditTankError("");
                  updateTankMutation.mutate();
                }}
              >
                <div className="field-grid">
                  <div className="field">
                    <label>TA/TB</label>
                    <input value={editTankForm.taTb} onChange={(e) => setEditTankForm({ ...editTankForm, taTb: e.target.value })} />
                  </div>
                  <div className="field">
                    <label>Tank Capacity</label>
                    <input
                      value={editTankForm.tankCapacity}
                      onChange={(e) => setEditTankForm({ ...editTankForm, tankCapacity: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>New Number</label>
                    <input
                      value={editTankForm.newNumber}
                      onChange={(e) => setEditTankForm({ ...editTankForm, newNumber: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Location / Plant</label>
                    <input
                      value={editTankForm.locationPlant}
                      onChange={(e) => setEditTankForm({ ...editTankForm, locationPlant: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Type Tanki</label>
                    <input
                      list="tank-type-options"
                      value={editTankForm.typeTanki}
                      onChange={(e) => setEditTankForm({ ...editTankForm, typeTanki: e.target.value })}
                      required
                    />
                  </div>
                </div>

                {editTankError && <p className="error-text">{editTankError}</p>}

                <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
                  <button className="btn btn-success" type="submit" disabled={updateTankMutation.isPending}>
                    {updateTankMutation.isPending ? "Menyimpan..." : "Simpan Perubahan"}
                  </button>
                  <button className="btn btn-outline" type="button" onClick={() => setEditTankCode(null)}>
                    Batal
                  </button>
                </div>
              </form>
            </Modal>
          )}

          {addTankOpen && (
            <Modal title="Add Code Tanki Baru" onClose={() => setAddTankOpen(false)} width={560}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setAddTankError("");
                  createTankMutation.mutate();
                }}
              >
                <div className="field-grid">
                  <div className="field">
                    <label>Code Tanki</label>
                    <input value={addTankCode} onChange={(e) => setAddTankCode(e.target.value)} required />
                  </div>
                  <div className="field">
                    <label>TA/TB</label>
                    <input value={addTankForm.taTb} onChange={(e) => setAddTankForm({ ...addTankForm, taTb: e.target.value })} />
                  </div>
                  <div className="field">
                    <label>Tank Capacity</label>
                    <input
                      value={addTankForm.tankCapacity}
                      onChange={(e) => setAddTankForm({ ...addTankForm, tankCapacity: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>New Number</label>
                    <input
                      value={addTankForm.newNumber}
                      onChange={(e) => setAddTankForm({ ...addTankForm, newNumber: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Location / Plant</label>
                    <input
                      value={addTankForm.locationPlant}
                      onChange={(e) => setAddTankForm({ ...addTankForm, locationPlant: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Type Tanki</label>
                    <input
                      list="tank-type-options"
                      value={addTankForm.typeTanki}
                      onChange={(e) => setAddTankForm({ ...addTankForm, typeTanki: e.target.value })}
                      required
                    />
                  </div>
                </div>

                {addTankError && <p className="error-text">{addTankError}</p>}

                <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
                  <button className="btn btn-success" type="submit" disabled={createTankMutation.isPending}>
                    {createTankMutation.isPending ? "Menyimpan..." : "Tambah Code Tanki"}
                  </button>
                  <button className="btn btn-outline" type="button" onClick={() => setAddTankOpen(false)}>
                    Batal
                  </button>
                </div>
              </form>
            </Modal>
          )}
        </>
      )}

      {tab === "mesin" && (
        <>
          <ImportCard
            title="Daftar Code Mesin"
            description='File wajib punya kolom header "Code Mesin Milling" (boleh juga Lokasi). Dipakai Dashboard > Mesin Monitoring.'
            onImport={(file, mode) => importMesin.mutate({ file, mode })}
            isPending={importMesin.isPending}
            result={mesinResult}
            error={mesinError}
          />

          <div className="panel">
            <div
              className="panel-header"
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
            >
              <span>Code Mesin Saat Ini ({mesinQuery.data?.length ?? 0} ditampilkan)</span>
              {canEditMesin && (
                <button
                  className="btn btn-success"
                  type="button"
                  onClick={() => {
                    setAddMesinCode("");
                    setAddMesinLokasi("");
                    setAddMesinError("");
                    setAddMesinOpen(true);
                  }}
                >
                  + Add Code Mesin
                </button>
              )}
            </div>
            <div className="panel-body">
              <LastUpdatedNote value={lastUpdatedQuery.data?.mesin} />
              {mesinFieldError && <p style={{ color: "var(--danger)", fontSize: "0.85rem" }}>{mesinFieldError}</p>}
              <input
                placeholder="Cari Code Mesin..."
                value={mesinSearch}
                onChange={(e) => setMesinSearch(e.target.value)}
                style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
              />
              <DataTable
                rowKey={(r: MasterMesinRow) => r.code}
                exportFileName="master-mesin"
                storageKey="master-mesin"
                rows={mesinQuery.data ?? []}
                freezeFirstColumn
                columns={[
                  { key: "code", label: "Code Mesin", render: (r) => r.code },
                  { key: "lokasi", label: "Lokasi", render: (r) => r.lokasi ?? "-" },
                  ...(canEditMesin
                    ? [
                        {
                          key: "actions",
                          label: "Aksi",
                          render: (r: MasterMesinRow) => (
                            <div style={{ display: "flex", gap: 6 }}>
                              <button className="btn btn-outline" type="button" onClick={() => startEditMesin(r)}>
                                Edit
                              </button>
                              <button
                                className="btn btn-danger"
                                type="button"
                                onClick={() => {
                                  if (confirm(`Hapus Code Mesin ${r.code}?`)) deleteMesinMutation.mutate(r.code);
                                }}
                              >
                                Hapus
                              </button>
                            </div>
                          ),
                          csvValue: () => "",
                        },
                      ]
                    : []),
                ]}
              />
            </div>
          </div>

          {editMesinCode && (
            <Modal title={`Edit Code Mesin — ${editMesinCode}`} onClose={() => setEditMesinCode(null)} width={480}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setEditMesinError("");
                  updateMesinMutation.mutate();
                }}
              >
                <div className="field">
                  <label>Lokasi</label>
                  <input value={editMesinLokasi} onChange={(e) => setEditMesinLokasi(e.target.value)} />
                </div>

                {editMesinError && <p className="error-text">{editMesinError}</p>}

                <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
                  <button className="btn btn-success" type="submit" disabled={updateMesinMutation.isPending}>
                    {updateMesinMutation.isPending ? "Menyimpan..." : "Simpan Perubahan"}
                  </button>
                  <button className="btn btn-outline" type="button" onClick={() => setEditMesinCode(null)}>
                    Batal
                  </button>
                </div>
              </form>
            </Modal>
          )}

          {addMesinOpen && (
            <Modal title="Add Code Mesin Baru" onClose={() => setAddMesinOpen(false)} width={480}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setAddMesinError("");
                  createMesinMutation.mutate();
                }}
              >
                <div className="field-grid">
                  <div className="field">
                    <label>Code Mesin</label>
                    <input value={addMesinCode} onChange={(e) => setAddMesinCode(e.target.value)} required />
                  </div>
                  <div className="field">
                    <label>Lokasi</label>
                    <input value={addMesinLokasi} onChange={(e) => setAddMesinLokasi(e.target.value)} />
                  </div>
                </div>

                {addMesinError && <p className="error-text">{addMesinError}</p>}

                <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
                  <button className="btn btn-success" type="submit" disabled={createMesinMutation.isPending}>
                    {createMesinMutation.isPending ? "Menyimpan..." : "Tambah Code Mesin"}
                  </button>
                  <button className="btn btn-outline" type="button" onClick={() => setAddMesinOpen(false)}>
                    Batal
                  </button>
                </div>
              </form>
            </Modal>
          )}
        </>
      )}

      {tab === "employee" && (
        <>
          <ImportCard
            title="Data Karyawan"
            description='File wajib punya kolom header "Employee ID" dan "Full Name" (boleh juga Organization, Job Position, Departemen, Plant) -- format export HR standar, tinggal export CSV/Excel lalu upload di sini.'
            onImport={(file, mode) => importEmployees.mutate({ file, mode })}
            isPending={importEmployees.isPending}
            result={employeeResult}
            error={employeeError}
          />

          <div className="panel">
            <div
              className="panel-header"
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}
            >
              <span>Data Karyawan Saat Ini ({employeesQuery.data?.length ?? 0} ditampilkan)</span>
              {canEditEmployee && (
                <button
                  className="btn btn-success"
                  type="button"
                  onClick={() => {
                    setAddEmployeeForm({ employeeId: "", ...emptyEmployeeEditForm });
                    setAddEmployeeError("");
                    setAddEmployeeOpen(true);
                  }}
                >
                  + Add Karyawan
                </button>
              )}
            </div>
            <div className="panel-body">
              <LastUpdatedNote value={lastUpdatedQuery.data?.employee} />
              {canEditEmployee && (
                <p style={{ margin: "0 0 12px", fontSize: "0.85rem", color: "var(--text-muted)" }}>
                  Kolom Email dipakai fitur Notifikasi Order Macet (Developer Tools) -- karyawan yang sudah isi email
                  &amp; mengaktifkan notifikasinya sendiri (menu Settings &gt; Notifikasi) otomatis jadi penerima
                  untuk departemennya.
                </p>
              )}
              {employeeFieldError && <p style={{ color: "var(--danger)", fontSize: "0.85rem" }}>{employeeFieldError}</p>}
              <input
                placeholder="Cari Employee ID atau Nama..."
                value={employeeSearch}
                onChange={(e) => setEmployeeSearch(e.target.value)}
                style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
              />
              <DataTable
                rowKey={(r: MasterEmployeeRow) => r.employeeId}
                exportFileName="master-employee"
                storageKey="master-employee"
                rows={employeesQuery.data ?? []}
                freezeFirstColumn
                columns={[
                  { key: "employeeId", label: "Employee ID", render: (r) => r.employeeId },
                  { key: "fullName", label: "Full Name", render: (r) => r.fullName },
                  { key: "organization", label: "Organization", render: (r) => r.organization ?? "-" },
                  { key: "jobPosition", label: "Job Position", render: (r) => r.jobPosition ?? "-" },
                  { key: "departemen", label: "Departemen", render: (r) => r.departemen ?? "-" },
                  { key: "plant", label: "Plant", render: (r) => r.plant ?? "-" },
                  { key: "email", label: "Email", render: (r) => r.email ?? "-" },
                  ...(canEditEmployee
                    ? [
                        {
                          key: "actions",
                          label: "Aksi",
                          render: (r: MasterEmployeeRow) => (
                            <div style={{ display: "flex", gap: 6 }}>
                              <button className="btn btn-outline" type="button" onClick={() => startEditEmployee(r)}>
                                Edit
                              </button>
                              <button
                                className="btn btn-danger"
                                type="button"
                                onClick={() => {
                                  if (confirm(`Hapus data karyawan ${r.fullName} (${r.employeeId})?`)) {
                                    deleteEmployeeMutation.mutate(r.employeeId);
                                  }
                                }}
                              >
                                Hapus
                              </button>
                            </div>
                          ),
                          csvValue: () => "",
                        },
                      ]
                    : []),
                ]}
              />
            </div>
          </div>

          {editEmployeeId && (
            <Modal title={`Edit Data Karyawan — NIK ${editEmployeeId}`} onClose={() => setEditEmployeeId(null)} width={640}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setEditEmployeeError("");
                  updateEmployeeMutation.mutate();
                }}
              >
                <div className="field-grid">
                  <div className="field">
                    <label>Full Name</label>
                    <input
                      value={editEmployeeForm.fullName}
                      onChange={(e) => setEditEmployeeForm({ ...editEmployeeForm, fullName: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field">
                    <label>Organization</label>
                    <input
                      value={editEmployeeForm.organization}
                      onChange={(e) => setEditEmployeeForm({ ...editEmployeeForm, organization: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Job Position</label>
                    <input
                      value={editEmployeeForm.jobPosition}
                      onChange={(e) => setEditEmployeeForm({ ...editEmployeeForm, jobPosition: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Departemen</label>
                    <input
                      value={editEmployeeForm.departemen}
                      onChange={(e) => setEditEmployeeForm({ ...editEmployeeForm, departemen: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Plant</label>
                    <input
                      value={editEmployeeForm.plant}
                      onChange={(e) => setEditEmployeeForm({ ...editEmployeeForm, plant: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Email</label>
                    <input
                      type="email"
                      value={editEmployeeForm.email}
                      onChange={(e) => setEditEmployeeForm({ ...editEmployeeForm, email: e.target.value })}
                    />
                  </div>
                </div>

                {editEmployeeError && <p className="error-text">{editEmployeeError}</p>}

                <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
                  <button className="btn btn-success" type="submit" disabled={updateEmployeeMutation.isPending}>
                    {updateEmployeeMutation.isPending ? "Menyimpan..." : "Simpan Perubahan"}
                  </button>
                  <button className="btn btn-outline" type="button" onClick={() => setEditEmployeeId(null)}>
                    Batal
                  </button>
                </div>
              </form>
            </Modal>
          )}

          {addEmployeeOpen && (
            <Modal title="Add Karyawan Baru" onClose={() => setAddEmployeeOpen(false)} width={640}>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  setAddEmployeeError("");
                  createEmployeeMutation.mutate();
                }}
              >
                <div className="field-grid">
                  <div className="field">
                    <label>Employee ID (NIK)</label>
                    <input
                      value={addEmployeeForm.employeeId}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, employeeId: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field">
                    <label>Full Name</label>
                    <input
                      value={addEmployeeForm.fullName}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, fullName: e.target.value })}
                      required
                    />
                  </div>
                  <div className="field">
                    <label>Organization</label>
                    <input
                      value={addEmployeeForm.organization}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, organization: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Job Position</label>
                    <input
                      value={addEmployeeForm.jobPosition}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, jobPosition: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Departemen</label>
                    <input
                      value={addEmployeeForm.departemen}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, departemen: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Plant</label>
                    <input
                      value={addEmployeeForm.plant}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, plant: e.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label>Email</label>
                    <input
                      type="email"
                      value={addEmployeeForm.email}
                      onChange={(e) => setAddEmployeeForm({ ...addEmployeeForm, email: e.target.value })}
                    />
                  </div>
                </div>

                {addEmployeeError && <p className="error-text">{addEmployeeError}</p>}

                <div style={{ marginTop: 14, display: "flex", gap: 10 }}>
                  <button className="btn btn-success" type="submit" disabled={createEmployeeMutation.isPending}>
                    {createEmployeeMutation.isPending ? "Menyimpan..." : "Tambah Karyawan"}
                  </button>
                  <button className="btn btn-outline" type="button" onClick={() => setAddEmployeeOpen(false)}>
                    Batal
                  </button>
                </div>
              </form>
            </Modal>
          )}
        </>
      )}

      {tab === "flow" && (
        <>
          <ImportCard
            title="Material Flow Proses"
            description='File wajib punya kolom header "Material Code" (boleh juga Material, Premix, Milling, Aftermix, Colour Matching, QC, Approval, Packing). Menentukan tahap mana yang WAJIB dilalui tiap Material -- dipakai sistem utk mengunci urutan input Proses.'
            onImport={(file, mode) => importFlow.mutate({ file, mode })}
            isPending={importFlow.isPending}
            result={flowResult}
            error={flowError}
          />

          <div className="panel">
            <div className="panel-header">Material Flow Saat Ini ({flowQuery.data?.length ?? 0} ditampilkan)</div>
            <div className="panel-body">
              <LastUpdatedNote value={lastUpdatedQuery.data?.flow} />
              {canEditFlow ? (
                <p style={{ margin: "0 0 12px", fontSize: "0.85rem", color: "var(--text-muted)" }}>
                  Anda login sebagai administrator (Full Access) -- ceklis kolom proses di bawah bisa langsung diedit.
                  QC &amp; Packing selalu wajib, tidak bisa dilepas centangnya.
                </p>
              ) : (
                <p style={{ margin: "0 0 12px", fontSize: "0.85rem", color: "var(--text-muted)" }}>
                  Ceklis kolom proses di bawah hanya bisa diedit oleh administrator (Full Access).
                </p>
              )}
              {flowFieldError && <p className="error-text">{flowFieldError}</p>}
              <input
                placeholder="Cari Material Number / Description..."
                value={flowSearch}
                onChange={(e) => setFlowSearch(e.target.value)}
                style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
              />
              <DataTable
                rowKey={(r: MaterialFlowRow) => r.materialNumber}
                exportFileName="master-material-flow"
                storageKey="master-material-flow"
                rows={flowQuery.data ?? []}
                freezeFirstColumn
                columns={[
                  { key: "materialNumber", label: "Material Number", render: (r) => r.materialNumber },
                  { key: "materialDescription", label: "Material Description", render: (r) => r.materialDescription ?? "-" },
                  {
                    key: "premixRequired",
                    label: "Premix",
                    render: (r) => renderFlowCell(r, "premixRequired"),
                    csvValue: (r) => (r.premixRequired ? "1" : "0"),
                  },
                  {
                    key: "millingRequired",
                    label: "Milling",
                    render: (r) => renderFlowCell(r, "millingRequired"),
                    csvValue: (r) => (r.millingRequired ? "1" : "0"),
                  },
                  {
                    key: "aftermixRequired",
                    label: "Aftermix",
                    render: (r) => renderFlowCell(r, "aftermixRequired"),
                    csvValue: (r) => (r.aftermixRequired ? "1" : "0"),
                  },
                  {
                    key: "colourMatchingRequired",
                    label: "Colour Matching",
                    render: (r) => renderFlowCell(r, "colourMatchingRequired"),
                    csvValue: (r) => (r.colourMatchingRequired ? "1" : "0"),
                  },
                  {
                    key: "qcRequired",
                    label: "QC",
                    render: (r) => renderFlowCell(r, "qcRequired", true),
                    csvValue: (r) => (r.qcRequired ? "1" : "0"),
                  },
                  {
                    key: "approvalRequired",
                    label: "Approval",
                    render: (r) => renderFlowCell(r, "approvalRequired"),
                    csvValue: (r) => (r.approvalRequired ? "1" : "0"),
                  },
                  {
                    key: "packingRequired",
                    label: "Packing",
                    render: (r) => renderFlowCell(r, "packingRequired", true),
                    csvValue: (r) => (r.packingRequired ? "1" : "0"),
                  },
                ]}
              />
            </div>
          </div>
        </>
      )}

      {tab === "partYamaha" && (
        <>
          <ImportCard
            title="Master Part Yamaha"
            description='File wajib punya kolom Material Number -- nama header-nya cukup MENGANDUNG "CODE SAP" atau "Material Number" (contoh: "CODE SAP", "Material Number (Code SAP)"), dicocokkan ke Material Number di Referensi Order/PO. Kolom "Item No." dan "Item Name" opsional. Dipakai menu Label Entry FG untuk mencari Item No. Yamaha & membuat QR Code Yamaha dari Material Number Order.'
            onImport={(file, mode) => importPartYamaha.mutate({ file, mode })}
            isPending={importPartYamaha.isPending}
            result={partYamahaResult}
            error={partYamahaError}
          />

          <div className="panel">
            <div className="panel-header">
              Data Part Yamaha Saat Ini ({partYamahaQuery.data?.data.length ?? 0} ditampilkan dari {partYamahaQuery.data?.total ?? 0} total)
            </div>
            <div className="panel-body">
              <LastUpdatedNote value={lastUpdatedQuery.data?.partYamaha} />
              <input
                placeholder="Cari Material Number / Item No. / Item Name..."
                value={partYamahaSearch}
                onChange={(e) => setPartYamahaSearch(e.target.value)}
                style={{ marginBottom: 12, padding: 8, width: "100%", maxWidth: 320, border: "1px solid var(--border)", borderRadius: 4 }}
              />
              <DataTable
                rowKey={(r: MasterPartYamahaRow) => r.id}
                exportFileName="master-part-yamaha"
                storageKey="master-part-yamaha"
                rows={partYamahaQuery.data?.data ?? []}
                freezeFirstColumn
                columns={[
                  { key: "materialNumber", label: "Material Number (Code SAP)", render: (r) => r.materialNumber },
                  { key: "itemNoYamaha", label: "Item No. Yamaha", render: (r) => r.itemNoYamaha },
                  { key: "itemName", label: "Item Name", render: (r) => r.itemName },
                ]}
              />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
