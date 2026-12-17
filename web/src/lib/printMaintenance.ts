import { COMPANY_LOGO_DATA_URI } from "./companyLogo";

export interface PrintMaintenanceData {
  noDok: string | null;
  codeTanki: string;
  description: string;
  reportedBy: string;
  priority: string | null;
  technician: string | null;
  scheduledDate: string | null;
  start: string | null;
  finish: string | null;
  remark: string | null;
  department: string | null;
  iuPlant: string | null;
  location: string | null;
  componentSubAsset: string | null;
  category: string | null;
  problemTitle: string | null;
  impact: string | null;
  failureType: string | null;
  productionStop: boolean | null;
  failureStart: string | null;
  failureMode: string | null;
  runningHourAtFailure: string | null;
  /** Status Job ("Pending"/"Dijadwalkan"/"Dikerjakan"/"Selesai"), dihitung di
   * pemanggil (MaintenanceFormPage.tsx) dgn logika SAMA PERSIS dgn
   * `computeStatus` di maintenance.routes.ts. */
  status: string;
}

function esc(v: string | undefined | null): string {
  return String(v ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
}

/** 3 pilihan "Category" PERSIS sama dgn MAINTENANCE_CATEGORY_OPTIONS di
 * MaintenanceFormPage.tsx (minus "Lain-lain", yg jadi fallback/catch-all di
 * bawah) -- checkbox "Kategori Masalah" mencocokkan `data.category` scr EXACT
 * MATCH ke salah satu dari 3 ini; selain itu (termasuk "Lain-lain" sendiri,
 * kosong, atau nilai lama sebelum field ini di-lock jadi <select>) jatuh ke
 * checkbox "Lain-lain" (2026-12-15, user menanyakan kenapa tidak ada yg
 * tercentang -- root cause: dulu field Category pakai daftar generik yg
 * tidak cocok ke checkbox manapun). */
const CATEGORY_FIXED_OPTIONS = [
  "Perbaikan mesin/alat produksi/lingkungan kerja/infrastruktur",
  "Pembuatan alat baru/infrastruktur baru",
  "Penggantian sarana mesin/alat produksi/lingkungan kerja",
];

function checkbox(checked: boolean): string {
  return `<span class="chk">${checked ? "&#10003;" : ""}</span>`;
}

/** "15 Dec 2026" -- format tanggal ala form CMMS lama (2026-12-15, instruksi
 * eksplisit user: samakan print preview dgn PDF referensi CMMS). */
function formatDateShort(value: string | Date | null | undefined): string {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/** Tanggal Job dibuat, diambil dari format "MTN-YYYYMMDD-NNNN" No Dok --
 * BUKAN field tersendiri (sistem kita tidak punya "Tanggal Permohonan"
 * terpisah dari timestamp pembuatan Job). "-" kalau Job belum tersimpan
 * (noDok masih null) atau formatnya tidak dikenali. */
function parseNoDokDate(noDok: string | null): string {
  const m = noDok ? /^MTN-(\d{4})(\d{2})(\d{2})-/.exec(noDok) : null;
  if (!m) return "-";
  return formatDateShort(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
}

/**
 * Cetak Form Maintenance (2026-09-22, instruksi eksplisit user) -- HANYA
 * dipanggil SETELAH Job-nya tersimpan (No Dok baru ada begitu server
 * membuatnya di POST /maintenance, lihat generateNoDok di
 * maintenance.routes.ts), beda dari Check Sheet yg boleh cetak draft belum
 * disimpan. Pola window.open + document.write sama persis dgn
 * openCheckSheetPrintWindow di printCheckSheet.ts.
 */
/**
 * Print preview disamakan dgn PDF referensi "Form Permintaan Perbaikan"
 * sistem CMMS lama (2026-12-15, instruksi eksplisit user, lihat PDF "Form
 * Permintaan Perbaikan - MWO-20261215-0003.pdf"). Struktur section DITIRU
 * APA ADANYA (1 tabel besar bergaris, section-bar hitam-putih per bagian) --
 * instruksi eksplisit user via AskUserQuestion: bagian yg sistem kita TIDAK
 * PUNYA datanya sama sekali (approval chain Spv/Ass-Mgr Dept + tanda tangan,
 * SLA/Lead Time/Downtime/Repair time, checkbox 4 kategori masalah, No.
 * Dok/Revisi form QMS) TETAP digambar tapi diisi placeholder "-"/"Belum
 * diisi" (BUKAN dihilangkan) supaya paling mirip secara visual. Label section
 * (Asset/Main Asset/Urgency/dst) dipertahankan sama persis dgn PDF utk
 * kemiripan visual, TAPI nilainya tetap dari field KITA sendiri (lihat
 * mapping di komentar `handlePrint` MaintenanceFormPage.tsx) -- bukan
 * fabrikasi data yg kita sendiri tidak punya.
 */
export function openMaintenancePrintWindow(data: PrintMaintenanceData) {
  const printedAt = formatDateShort(new Date());
  const jobDate = parseNoDokDate(data.noDok);
  const failureCombined = data.failureType || data.failureMode ? `${esc(data.failureType) || "-"} / ${esc(data.failureMode) || "-"}` : "-";
  const categoryIdx = CATEGORY_FIXED_OPTIONS.indexOf(data.category || "");
  const isLainLain = categoryIdx === -1;

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Form Maintenance - ${esc(data.noDok)}</title><style>
@page{size:A4;margin:10mm;}
body{font-family:"Segoe UI",Arial,Helvetica,sans-serif;font-size:11px;color:#000;margin:0;}
.print-page{max-width:210mm;margin:0 auto;transform-origin:top left;}
table.main{width:100%;border-collapse:collapse;table-layout:fixed;}
table.main > tbody > tr > td{border:1px solid #000;padding:6px 8px;vertical-align:top;overflow-wrap:break-word;}
.bar{text-align:center;font-weight:700;font-size:11.5px;background:#f2f2f2;padding:4px 6px;}
.hdr-cell{border:none !important;padding:0 !important;}
.hdr-row{display:flex;align-items:center;gap:10px;}
.hdr-logo{height:40px;width:auto;object-fit:contain;flex:0 0 auto;}
.hdr-title{flex:1;text-align:center;font-size:18px;font-weight:800;letter-spacing:.4px;}
.hdr-box{flex:0 0 150px;font-size:9.5px;line-height:1.5;border:1px solid #000;padding:5px 7px;}
.hdr-box b{display:inline-block;width:46px;}
.label{font-weight:700;}
.kv table{width:100%;border-collapse:collapse;}
.kv td{border:none;padding:1px 0;font-size:11px;}
.kv td.k{width:34%;white-space:nowrap;}
.kv td.sep{width:10px;}
.chk{display:inline-flex;align-items:center;justify-content:center;width:10px;height:10px;border:1px solid #000;margin-right:4px;vertical-align:middle;font-size:9px;line-height:1;}
.center{text-align:center;}
.muted{color:#555;}
.sub-title{font-weight:700;text-align:center;border-bottom:1px solid #000;padding-bottom:3px;margin-bottom:5px;}
.flow table{width:100%;border-collapse:collapse;}
.flow th,.flow td{border:1px solid #000;padding:3px 6px;font-size:10px;text-align:center;}
</style></head><body>
<div class="print-page">
<table class="main"><tbody>

<tr>
<td colspan="3" class="hdr-cell">
<div class="hdr-row" style="border-bottom:2px solid #000;padding:6px 8px;">
<img class="hdr-logo" src="${COMPANY_LOGO_DATA_URI}" alt="Logo" />
<div class="hdr-title">FORM PERMINTAAN PERBAIKAN</div>
<div class="hdr-box"><b>No. Dok</b>: -<br/><b>Revisi</b>: -<br/><b>Tanggal</b>: ${printedAt}<br/><b>Hal.</b>: 1 of 1</div>
</div>
</td>
</tr>

<tr>
<td style="width:40%"><span class="label">Kepada</span> : -<br/><span class="label">CC</span> : -</td>
<td class="center" style="width:30%"><span class="label">Tanggal</span><br/>${jobDate}</td>
<td class="center"><span class="label">No.</span><br/>${esc(data.noDok) || "-"}</td>
</tr>

<tr><td colspan="3" class="bar">Kategori Masalah</td></tr>
<tr>
<td colspan="2">
${checkbox(categoryIdx === 0)}Perbaikan mesin/alat produksi/lingkungan kerja/infrastruktur&nbsp;&nbsp;&nbsp;
${checkbox(categoryIdx === 1)}Pembuatan alat baru/infrastruktur baru<br/>
${checkbox(categoryIdx === 2)}Penggantian sarana mesin/alat produksi/lingkungan kerja&nbsp;&nbsp;&nbsp;
${checkbox(isLainLain)}Lain-lain: ${isLainLain ? esc(data.category) || "-" : "-"}
</td>
<td><span class="label">Lokasi</span><br/>${esc(data.location) || "-"}</td>
</tr>

<tr><td colspan="3" class="bar">Uraian Masalah (diisi oleh pemohon)</td></tr>
<tr>
<td colspan="2">
<b>${esc(data.problemTitle) || "-"}</b><br/>
${esc(data.description).replace(/\n/g, "<br/>")}
<div class="kv" style="margin-top:6px"><table>
<tr><td class="k">Asset</td><td class="sep">:</td><td>${esc(data.codeTanki)}</td></tr>
<tr><td class="k">Main Asset</td><td class="sep">:</td><td>${esc(data.componentSubAsset) || "-"}</td></tr>
<tr><td class="k">IU Plant</td><td class="sep">:</td><td>${esc(data.iuPlant) || "-"}</td></tr>
<tr><td class="k">Urgency</td><td class="sep">:</td><td>${esc(data.priority) || "-"}</td></tr>
<tr><td class="k">Failure</td><td class="sep">:</td><td>${failureCombined}</td></tr>
<tr><td class="k">Production Stop</td><td class="sep">:</td><td>${data.productionStop ? "Yes" : "No"}</td></tr>
<tr><td class="k">Impact</td><td class="sep">:</td><td>${esc(data.impact) || "-"}</td></tr>
</table></div>
</td>
<td style="width:22%">
<span class="label">Dept. Pemohon</span><br/>${esc(data.department) || "-"}<br/><br/>
<span class="label">Spv Dept.</span><br/>-<br/><br/>
<span class="label">Ass/Mgr Dept.</span><br/>-<br/><br/>
<span class="label">Maintenance</span><br/>${esc(data.technician) || "-"}
</td>
</tr>

<tr><td colspan="3" class="bar">Tindakan Perbaikan (diisi oleh maintenance)</td></tr>
<tr>
<td style="width:33%">
<div class="sub-title">Penyebab Masalah</div>
Belum diisi
</td>
<td colspan="2">
<div class="sub-title">Perbaikan</div>
${esc(data.remark) || "Belum diisi"}
<div style="margin-top:8px;font-size:10.5px">
<b>Pelaksanaan:</b> - - -<br/>
<b>Status:</b> ${esc(data.status)} &nbsp;&nbsp; <b>Downtime:</b> - menit &nbsp;&nbsp; <b>Repair:</b> - menit
</div>
</td>
</tr>

<tr><td colspan="3" class="bar">Saran Untuk Pencegahan</td></tr>
<tr><td colspan="3" style="min-height:2.2cm">Belum diisi</td></tr>

<tr>
<td style="width:34%">
<b>Pemohon:</b> ${esc(data.reportedBy)}<br/>
<b>Lead Time:</b> - &nbsp;&nbsp; <b>SLA:</b> -<br/>
<span class="muted" style="font-size:9px">Form ini dicetak dari Websiteapp NPI &mdash; Menu Maintenance.</span>
</td>
<td class="center" style="width:33%">
<span class="label">Alur Work Order</span><br/><br/>
Dept. Pemohon &rarr; Maintenance
</td>
<td class="flow"><table>
<tr><th>Tanggal</th><th>Pelaksana</th><th>Mengetahui</th></tr>
<tr><td>-</td><td>-</td><td>-</td></tr>
</table></td>
</tr>

</tbody></table>
</div>
<script>
window.onload = function () {
  setTimeout(function () {
    var page = document.querySelector('.print-page');
    if (page) {
      var MM_TO_PX = 3.7795275591, PAGE_MARGIN_MM = 10, maxH = (297 - PAGE_MARGIN_MM * 2) * MM_TO_PX;
      page.style.zoom = 1;
      var actualH = page.scrollHeight;
      if (actualH > maxH) {
        page.style.zoom = String(Math.max(0.4, maxH / actualH));
      }
    }
    window.print();
  }, 300);
};
</script>
</body></html>`;

  const printWindow = window.open("", "_blank");
  if (!printWindow) {
    alert("Popup diblokir browser. Izinkan popup untuk situs ini supaya bisa mencetak.");
    return;
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}
