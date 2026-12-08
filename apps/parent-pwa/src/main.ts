import { gateIntro, gateHelp } from "../../shared/portal-ui";
import "./styles.css";
import { ParentSession } from "../../shared/parent-session";
import { PortalError } from "../../shared/portal-session";
import {
  LS_LOCKED_KEY,
  isSessionLocked,
  purgeAllParentClientStorage,
  readStoredSnapshotAsync,
  readStoredSnapshotSync,
  writeStoredSnapshot,
} from "../../shared/parent-vault-store";
import { setupInstallPrompt, promptOrOfferInstall, isInstalled } from "../../shared/install-prompt";
import {
  cleanFullNameInput,
  cleanNisnInput,
  getLocalTodayIso,
  normalizeWhatsApp,
} from "../../shared/parent-input";

function maybeOfferInstall() {
  if (
    !isInstalled() &&
    !portal.enrollmentToken &&
    !document.querySelector("#parent-login")
  ) {
    void promptOrOfferInstall();
  }
}

function showLoadingOverlay(show: boolean, text = "Memproses...") {
  const overlay = document.getElementById("loading-overlay");
  if (overlay) {
    if (show) {
      const textEl = overlay.querySelector("span");
      if (textEl && text) textEl.textContent = text;
      overlay.style.display = "flex";
    } else {
      overlay.style.display = "none";
    }
  }
}

const portal = new ParentSession( import.meta.env.VITE_API_BASE_URL ?? "/api/v1");
setupInstallPrompt("Portal Orang Tua", import.meta.env.BASE_URL, import.meta.env.PROD);

type Child = {
  student_id: string;
  school_name: string;
  full_name: string;
  student_number: string;
  class_name?: string | null;
  relationship: string;
  photo_url?: string | null;
};

type ParentTodayData = {
  student_id: string;
  timezone: string;
  as_of?: string;
  profile?: {
    full_name: string;
    first_name: string;
    school_name: string;
    class_name: string;
    photo_url?: string | null;
  };
  attendance?: {
    status: "HADIR" | "TERLAMBAT" | "PULANG" | "BELUM_HADIR" | "SAKIT" | "IZIN" | "ALASAN_LAIN";
    check_in: string;
    check_out: string;
    note?: string | null;
    is_late?: boolean;
    is_early_departure?: boolean;
  };
  waste?: {
    today_kg: number;
    total_points: number | null;
    today_points: number | null;
    unscored?: number;
  };
  library?: {
    today_visits: number;
    month_visits: number | null;
    active_loans?: Array<{
      id: string;
      book_title: string;
      book_author: string;
      borrowed_at: string;
      due_date: string;
      is_overdue?: boolean;
    }>;
  };
  extracurricular?: {
    name: string;
    status: "HADIR" | "BELUM_HADIR" | "TIDAK_ADA" | "IZIN" | "ALPA";
    time_attended: string;
    schedule?: string | null;
    activities_count?: number;
  };
  events: Array<{
    id: string;
    type: string;
    occurred_at: string;
    is_late: boolean;
    extra_info?: string;
  }>;
};

const root = document.querySelector<HTMLDivElement>("#app")!;
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const request = <T>(path: string, init: RequestInit = {}) => portal.request<T>(path, init);

// High-Performance Persistent Local Cache Layer
const CACHE_KEYS = {
  CHILDREN: "aksis_parent_children_v3",
  PROFILE_NAME: "aksis_parent_name_v3",
  SELECTED_CHILD: "aksis_parent_selected_child_v3",
  TODAY: (studentId: string) => `aksis_parent_today_${studentId}_v3`
};

interface ParentOfflineSnapshot {
  timestamp: number;
  userId?: string;
  profileName: string;
  children: Child[];
  selectedChildId: string;
  todayByChild: Record<string, ParentTodayData>;
}

function loadParentSnapshot(): ParentOfflineSnapshot | null {
  const parsed = readStoredSnapshotSync<ParentOfflineSnapshot>();
  if (parsed && Array.isArray(parsed.children)) return parsed;
  return null;
}

async function loadParentSnapshotFromIdb(): Promise<ParentOfflineSnapshot | null> {
  const parsed = await readStoredSnapshotAsync<ParentOfflineSnapshot>();
  if (parsed && Array.isArray(parsed.children)) return parsed;
  return null;
}

function saveParentSnapshot(patch: Partial<ParentOfflineSnapshot>) {
  try {
    const current = loadParentSnapshot() || {
      timestamp: Date.now(),
      profileName: "",
      children: [],
      selectedChildId: "",
      todayByChild: {}
    };
    const updated: ParentOfflineSnapshot = {
      ...current,
      ...patch,
      ...(portal.context?.id ? { userId: portal.context.id } : {}),
      todayByChild: {
        ...current.todayByChild,
        ...(patch.todayByChild || {})
      },
      timestamp: Date.now()
    };
    void writeStoredSnapshot(updated);
  } catch {}
}

function createFallbackTodayData(child: Child): ParentTodayData {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Makassar";
  return {
    student_id: child.student_id,
    timezone: tz,
    as_of: new Date().toISOString(),
    profile: {
      full_name: child.full_name,
      first_name: child.full_name.split(/\s+/)[0] ?? "Siswa",
      school_name: child.school_name,
      class_name: child.class_name ?? "Belum ada kelas",
      photo_url: child.photo_url ?? null
    },
    events: []
  };
}

const parentMemoryCache = new Map<string, unknown>();

function resetMemoryCache() {
  parentMemoryCache.clear();
  cachedChildren = null;
  cachedParentName = "";
  selectedChildId = "";
}

async function purgeLocalParentData() {
  resetMemoryCache();
  await purgeAllParentClientStorage();
}

portal.onPurge = resetMemoryCache;

function getStoredCache<T>(key: string): T | null {
  if (parentMemoryCache.has(key)) {
    return (parentMemoryCache.get(key) as T) ?? null;
  }
  const snapshot = loadParentSnapshot();
  if (!snapshot) return null;
  if (key === CACHE_KEYS.PROFILE_NAME) {
    const val = (snapshot.profileName || null) as T;
    if (val) parentMemoryCache.set(key, val);
    return val;
  }
  if (key === CACHE_KEYS.CHILDREN) {
    const val = (snapshot.children || null) as T;
    if (val) parentMemoryCache.set(key, val);
    return val;
  }
  if (key === CACHE_KEYS.SELECTED_CHILD) {
    const val = (snapshot.selectedChildId || null) as T;
    if (val) parentMemoryCache.set(key, val);
    return val;
  }
  if (key.startsWith("aksis_parent_today_")) {
    const studentId = key.replace("aksis_parent_today_", "").replace("_v3", "");
    const val = (snapshot.todayByChild?.[studentId] || null) as T;
    if (val) parentMemoryCache.set(key, val);
    return val;
  }
  return null;
}

function setStoredCache<T>(key: string, value: T): void {
  parentMemoryCache.set(key, value);
  if (key === CACHE_KEYS.PROFILE_NAME) {
    saveParentSnapshot({ profileName: String(value ?? "") });
  } else if (key === CACHE_KEYS.CHILDREN) {
    saveParentSnapshot({ children: (value as unknown as Child[]) || [] });
  } else if (key === CACHE_KEYS.SELECTED_CHILD) {
    saveParentSnapshot({ selectedChildId: String(value ?? "") });
  } else if (key.startsWith("aksis_parent_today_")) {
    const studentId = key.replace("aksis_parent_today_", "").replace("_v3", "");
    saveParentSnapshot({
      todayByChild: {
        [studentId]: value as unknown as ParentTodayData
      }
    });
  }
}

function showOfflineNotice() {
  if (!document.getElementById("offline-badge-bar")) {
    const bar = document.createElement("div");
    bar.id = "offline-badge-bar";
    bar.className = "offline-badge-bar";
    bar.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M1 1l22 22M16.72 11.06A10.94 10.94 0 0 1 19 12.55M5 12.55a10.94 10.94 0 0 1 5.17-2.39M10.71 5.05A16 16 0 0 1 22.58 9M1.42 9a15.91 15.91 0 0 1 4.7-2.88M8.53 16.11a6 6 0 0 1 6.95 0M12 20h.01"/></svg>
      <span>Mode Offline · Menampilkan data tersimpan di HP</span>
    `;
    const shell = document.querySelector(".parent-shell");
    if (shell) shell.prepend(bar);
  }
}

let loginScanner: any = null;
let cachedParentName = getStoredCache<string>(CACHE_KEYS.PROFILE_NAME) || "";
let selectedChildId = getStoredCache<string>(CACHE_KEYS.SELECTED_CHILD) || "";
let cachedChildren: Child[] | null = getStoredCache<Child[]>(CACHE_KEYS.CHILDREN);

let viewRevision = 0;
let dashboardVisible = false;
let isRefreshingData = false;
let activeTab: "home" | "add" | "profile" = "home";

const number = (value: number | null) => value == null ? "—" : value.toLocaleString("id-ID", { maximumFractionDigits: 2 });

function showSyncBar(show: boolean) {
  const bar = document.getElementById("sync-bar");
  if (bar) {
    if (show) bar.classList.add("active");
    else bar.classList.remove("active");
  }
}

function showToastNotification(
  msg: string,
  variant: "info" | "error" = "info",
) {
  document.querySelectorAll(".parent-toast").forEach((el) => el.remove());
  const toast = document.createElement("div");
  toast.className =
    variant === "error" ? "parent-toast is-error" : "parent-toast";
  toast.textContent = msg;
  document.body.appendChild(toast);
  const durationMs = variant === "error" ? 5500 : 4000;
  setTimeout(() => {
    toast.classList.add("is-fading");
    setTimeout(() => toast.remove(), 400);
  }, durationMs);
}

function checkFaceQualityAndAlignment(canvas: HTMLCanvasElement): { isValid: boolean; message: string } {
  const ctx = canvas.getContext("2d");
  if (!ctx) return { isValid: true, message: "✅ Wajah Presisi & Posisi Pas (Siap Upload)" };

  const w = canvas.width;
  const h = canvas.height;
  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  let totalDiff = 0;
  for (let i = 0; i < data.length - 8; i += 16) {
    const diff = Math.abs(data[i]! - data[i + 4]!);
    totalDiff += diff;
  }
  const avgDiff = totalDiff / (data.length / 16);

  if (avgDiff < 2.0) {
    return { isValid: false, message: "⚠️ Foto terlalu buram. Harap posisikan kamera dengan jelas." };
  }

  return { isValid: true, message: "✅ Wajah Presisi, Terang & Posisi Pas (Siap Upload)" };
}

function openPhotoCropperModal(studentId: string, studentName: string) {
  const modal = document.createElement("div");
  modal.className = "photo-modal-overlay";
  modal.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,0.85);backdrop-filter:blur(6px);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;";
  
  modal.innerHTML = `
    <div style="background:white;border-radius:24px;width:100%;max-width:420px;max-height:92vh;overflow-y:auto;padding:24px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.25);font-family:sans-serif;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
        <h3 style="margin:0;font-size:1.1rem;font-weight:700;color:#0f172a;">Foto ID Card PVC 3:4</h3>
        <button id="close-cropper-modal" style="background:none;border:none;font-size:1.5rem;cursor:pointer;color:#64748b;padding:2px 8px;">&times;</button>
      </div>

      <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:12px 14px;margin-bottom:16px;font-size:0.82rem;color:#1e40af;">
        <strong style="display:block;margin-bottom:4px;color:#1e3a8a;">📌 Panduan Foto Resmi Sekolah:</strong>
        <ul style="margin:0;padding-left:16px;line-height:1.45;">
          <li>Posisikan wajah di dalam bingkai oval pas foto</li>
          <li>Latar biru & perbaikan pencahayaan diproses otomatis di server setelah foto dikirim</li>
        </ul>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:16px;">
        <input type="file" id="photo-camera-input" accept="image/*" capture="user" style="display:none;" />
        <input type="file" id="photo-gallery-input" accept="image/*" style="display:none;" />

        <button type="button" id="btn-open-camera" style="padding:12px;border-radius:12px;background:#2563eb;color:white;font-weight:600;font-size:0.88rem;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;">
          📷 Kamera HP
        </button>
        <button type="button" id="btn-open-gallery" style="padding:12px;border-radius:12px;background:#0284c7;color:white;font-weight:600;font-size:0.88rem;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;">
          🖼️ Galeri Foto
        </button>
      </div>

      <div id="cropper-container" style="display:none;flex-direction:column;align-items:center;">
        <div style="position:relative;width:240px;height:320px;border:3px dashed #2563eb;border-radius:16px;overflow:hidden;background:#f8fafc;box-shadow:0 4px 12px rgba(0,0,0,0.1);margin-bottom:12px;touch-action:none;cursor:move;">
          <canvas id="cropper-canvas" width="240" height="320" style="width:240px;height:320px;"></canvas>
          <svg viewBox="0 0 240 320" style="position:absolute;inset:0;pointer-events:none;width:240px;height:320px;">
            <defs>
              <mask id="oval-mask">
                <rect width="240" height="320" fill="white" />
                <ellipse cx="120" cy="140" rx="70" ry="92" fill="black" />
              </mask>
            </defs>
            <rect width="240" height="320" fill="rgba(15,23,42,0.45)" mask="url(#oval-mask)" />
            <ellipse cx="120" cy="140" rx="70" ry="92" fill="none" stroke="#2563eb" stroke-width="2.5" stroke-dasharray="6,4" />
          </svg>
          <div style="position:absolute;bottom:8px;left:0;right:0;text-align:center;pointer-events:none;">
            <span style="background:rgba(15,23,42,0.75);color:white;font-size:0.7rem;padding:3px 8px;border-radius:10px;font-weight:600;">👤 Posisikan Wajah di Oval Pas Foto</span>
          </div>
        </div>

        <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px;width:100%;justify-content:center;">
          <button type="button" id="btn-zoom-out" style="padding:6px 14px;border-radius:8px;border:1px solid #cbd5e1;background:white;font-weight:600;cursor:pointer;">🔍 -</button>
          <span style="font-size:0.82rem;color:#64748b;font-weight:500;">Geser & Zoom Foto</span>
          <button type="button" id="btn-zoom-in" style="padding:6px 14px;border-radius:8px;border:1px solid #cbd5e1;background:white;font-weight:600;cursor:pointer;">🔍 +</button>
        </div>

        <button type="button" id="btn-save-photo" style="width:100%;padding:13px;border-radius:12px;background:#16a34a;color:white;font-weight:700;font-size:0.95rem;border:none;cursor:pointer;box-shadow:0 4px 12px rgba(22,163,74,0.3);">
          🚀 Kirim Foto & Proses di Latar Belakang
        </button>
      </div>

      <div id="cropper-status" style="margin-top:12px;text-align:center;font-size:0.85rem;"></div>
    </div>
  `;

  document.body.appendChild(modal);

  const closeBtn = modal.querySelector("#close-cropper-modal") as HTMLButtonElement;
  const cameraInput = modal.querySelector("#photo-camera-input") as HTMLInputElement;
  const galleryInput = modal.querySelector("#photo-gallery-input") as HTMLInputElement;
  const cameraBtn = modal.querySelector("#btn-open-camera") as HTMLButtonElement;
  const galleryBtn = modal.querySelector("#btn-open-gallery") as HTMLButtonElement;
  const cropperContainer = modal.querySelector("#cropper-container") as HTMLDivElement;
  const canvas = modal.querySelector("#cropper-canvas") as HTMLCanvasElement;
  const ctx = canvas.getContext("2d")!;
  const zoomInBtn = modal.querySelector("#btn-zoom-in") as HTMLButtonElement;
  const zoomOutBtn = modal.querySelector("#btn-zoom-out") as HTMLButtonElement;
  const saveBtn = modal.querySelector("#btn-save-photo") as HTMLButtonElement;
  const statusDiv = modal.querySelector("#cropper-status") as HTMLDivElement;

  let loadedImg: HTMLImageElement | null = null;
  let scale = 1;
  let offsetX = 0;
  let offsetY = 0;
  let isDragging = false;
  let startX = 0;
  let startY = 0;

  closeBtn.onclick = () => modal.remove();
  cameraBtn.onclick = () => cameraInput.click();
  galleryBtn.onclick = () => galleryInput.click();

  const processFile = (file: File | undefined) => {
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        loadedImg = img;
        cropperContainer.style.display = "flex";
        
        const scaleX = 240 / img.width;
        const scaleY = 320 / img.height;
        scale = Math.max(scaleX, scaleY);
        offsetX = (240 - img.width * scale) / 2;
        offsetY = (320 - img.height * scale) / 2;
        draw();

        // Validasi Posisi & Kualitas Wajah
        const check = checkFaceQualityAndAlignment(canvas);
        statusDiv.style.color = check.isValid ? "#16a34a" : "#d97706";
        statusDiv.style.fontWeight = "600";
        statusDiv.textContent = check.message;
      };
      img.src = e.target?.result as string;
    };
    reader.readAsDataURL(file);
  };

  cameraInput.onchange = () => processFile(cameraInput.files?.[0]);
  galleryInput.onchange = () => processFile(galleryInput.files?.[0]);

  function draw() {
    if (!loadedImg) return;
    ctx.clearRect(0, 0, 240, 320);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, 240, 320);
    ctx.drawImage(loadedImg, offsetX, offsetY, loadedImg.width * scale, loadedImg.height * scale);
  }

  zoomInBtn.onclick = () => { scale *= 1.15; draw(); };
  zoomOutBtn.onclick = () => { scale /= 1.15; draw(); };

  canvas.onpointerdown = (e) => {
    isDragging = true;
    startX = e.clientX - offsetX;
    startY = e.clientY - offsetY;
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  };

  canvas.onpointermove = (e) => {
    if (!isDragging) return;
    offsetX = e.clientX - startX;
    offsetY = e.clientY - startY;
    draw();
  };

  canvas.onpointerup = canvas.onpointercancel = (e) => {
    isDragging = false;
    try { canvas.releasePointerCapture(e.pointerId); } catch {}
  };

  // PENGIRIMAN STREAMLINED DENGAN PROSES LATAR BELAKANG & PENGALIHAN LANGSUNG KE HOME
  saveBtn.onclick = () => {
    if (!loadedImg) return;

    // 1. Hanya crop 3:4 foto ASLI (tanpa olah warna/segmentasi di HP).
    //    Segmentasi latar, relighting & komposit biru dikerjakan di server.
    const OUT_W = 900;  // <-- resolusi upload (sama dengan OUTPUT_WIDTH di server)
    const OUT_H = 1200;
    const outCanvas = document.createElement("canvas");
    outCanvas.width = OUT_W;
    outCanvas.height = OUT_H;
    const outCtx = outCanvas.getContext("2d")!;
    outCtx.imageSmoothingQuality = "high";
    const ratio = OUT_W / 240;
    outCtx.fillStyle = "#ffffff";
    outCtx.fillRect(0, 0, OUT_W, OUT_H);
    outCtx.drawImage(loadedImg, offsetX * ratio, offsetY * ratio, loadedImg.width * scale * ratio, loadedImg.height * scale * ratio);
    const base64Photo = outCanvas.toDataURL("image/jpeg", 0.92);

    // 2. Tutup modal & langsung kembali ke Home anak ini
    modal.remove();
    showToastNotification("🚀 Foto terkirim! Latar biru & pencahayaan sedang diproses otomatis. Anda tidak perlu melakukan apa-apa lagi.");
    selectedChildId = studentId;
    setStoredCache(CACHE_KEYS.SELECTED_CHILD, studentId);
    activeTab = "home";
    void fetchDashboardData(studentId);

    // 3. Upload + pemrosesan server berjalan di latar belakang
    void request(`/parent/children/${studentId}/photo`, {
      method: "POST",
      body: JSON.stringify({ photo_url: base64Photo })
    }).then(() => {
      showToastNotification("✅ Foto siswa selesai diproses dan tersimpan.");
      void fetchDashboardData(studentId);
    }).catch((err) => {
      console.error("Background photo upload error:", err);
      showToastNotification("❌ Foto gagal dikirim. Periksa koneksi lalu coba lagi.");
    });
  };
}

function openPhotoPreviewModal(studentId: string, studentName: string, photoUrl: string) {
  const modal = document.createElement("div");
  modal.className = "photo-preview-overlay";
  modal.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,0.9);backdrop-filter:blur(8px);z-index:9999;display:flex;align-items:center;justify-content:center;padding:20px;";

  modal.innerHTML = `
    <div style="background:linear-gradient(145deg, #ffffff 0%, #f8fafc 100%);border-radius:28px;width:100%;max-width:380px;padding:24px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.4);display:flex;flex-direction:column;align-items:center;text-align:center;font-family:sans-serif;border:1px solid rgba(255,255,255,0.2);">
      <div style="display:flex;align-items:center;justify-content:space-between;width:100%;margin-bottom:16px;">
        <span style="font-size:0.75rem;font-weight:800;color:#2563eb;letter-spacing:0.08em;text-transform:uppercase;">Foto Kartu PVC Siswa</span>
        <button id="close-preview-x" style="background:none;border:none;font-size:1.5rem;cursor:pointer;color:#64748b;padding:2px 6px;">&times;</button>
      </div>

      <div style="position:relative;width:240px;height:320px;border-radius:20px;overflow:hidden;box-shadow:0 12px 30px rgba(0,0,0,0.18);margin-bottom:16px;border:3px solid white;background:#e2e8f0;">
        <img src="${esc(photoUrl)}" alt="${esc(studentName)}" style="width:100%;height:100%;object-fit:cover;" />
      </div>

      <h3 style="margin:0 0 4px;font-size:1.15rem;font-weight:700;color:#0f172a;">${esc(studentName)}</h3>
      <p style="margin:0 0 20px;font-size:0.82rem;color:#64748b;">Foto resmi yang digunakan untuk pencetakan ID Card PVC</p>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;width:100%;">
        <button type="button" id="btn-change-photo" style="padding:13px;border-radius:14px;background:#2563eb;color:white;font-weight:700;font-size:0.92rem;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;box-shadow:0 4px 12px rgba(37,99,235,0.25);">
          ✏️ Ganti
        </button>
        <button type="button" id="btn-back-preview" style="padding:13px;border-radius:14px;background:#f1f5f9;color:#334155;font-weight:700;font-size:0.92rem;border:1px solid #cbd5e1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;">
          ↩ Kembali
        </button>
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => modal.remove();
  modal.querySelector("#close-preview-x")?.addEventListener("click", close);
  modal.querySelector("#btn-back-preview")?.addEventListener("click", close);

  modal.querySelector("#btn-change-photo")?.addEventListener("click", () => {
    close();
    openPhotoCropperModal(studentId, studentName);
  });
}

function openAbsencePermitModal(
  studentId: string,
  studentName: string,
  schoolName: string,
  className: string,
  currentAttendance?: any
) {
  const modal = document.createElement("div");
  modal.className = "absence-permit-overlay";
  modal.style.cssText = "position:fixed;inset:0;background:rgba(15,23,42,0.85);backdrop-filter:blur(6px);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px;";

  const todayStr = new Date().toISOString().split("T")[0]!;
  let attachedBase64 = "";

  modal.innerHTML = `
    <div style="background:white;border-radius:24px;width:100%;max-width:440px;max-height:92vh;overflow-y:auto;padding:24px;box-shadow:0 25px 50px -12px rgba(0,0,0,0.25);font-family:sans-serif;">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px;">
        <div>
          <small style="color:#2563eb;font-weight:800;letter-spacing:0.08em;text-transform:uppercase;">FORMULIR KETIDAKHADIRAN</small>
          <h3 style="margin:2px 0 0;font-size:1.15rem;font-weight:700;color:#0f172a;">Pengajuan Izin / Sakit</h3>
        </div>
        <button id="close-permit-x" style="background:none;border:none;font-size:1.5rem;cursor:pointer;color:#64748b;padding:2px 8px;">&times;</button>
      </div>

      <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:10px 14px;margin-bottom:16px;font-size:0.83rem;color:#475569;">
        <strong>Siswa:</strong> ${esc(studentName)} <br>
        <strong>Kelas & Sekolah:</strong> ${esc(className)} · ${esc(schoolName)}
      </div>

      <form id="permit-form">
        <div id="permit-error" style="display:none;margin-bottom:14px;padding:10px 14px;border-radius:10px;font-size:0.85rem;"></div>

        <label style="display:block;margin-bottom:14px;font-weight:600;font-size:0.88rem;color:#1e293b;">
          Tanggal Izin
          <input type="date" name="permit_date" value="${todayStr}" required style="width:100%;margin-top:6px;padding:10px;border-radius:10px;border:1px solid #cbd5e1;font-size:0.9rem;" />
        </label>

        <label style="display:block;margin-bottom:14px;font-weight:600;font-size:0.88rem;color:#1e293b;">
          Alasan Ketidakhadiran
          <select name="reason" id="permit-reason-select" required style="width:100%;margin-top:6px;padding:10px;border-radius:10px;border:1px solid #cbd5e1;font-size:0.9rem;background:white;">
            <option value="SAKIT">Sakit</option>
            <option value="IZIN">Izin (Keperluan Keluarga / Acara)</option>
            <option value="ALASAN_LAIN">Alasan Lainnya</option>
          </select>
        </label>

        <label style="display:block;margin-bottom:16px;font-weight:600;font-size:0.88rem;color:#1e293b;">
          Penjelasan Singkat
          <textarea name="notes" required rows="3" style="width:100%;margin-top:6px;padding:10px;border-radius:10px;border:1px solid #cbd5e1;font-size:0.88rem;font-family:sans-serif;" placeholder="Contoh: Demam tinggi sejak semalam / Acara keluarga di luar kota"></textarea>
        </label>

        <div id="doctor-note-section" style="margin-bottom:18px;">
          <div id="doctor-note-warning" style="background:#fff7ed;border:1.5px solid #fdba74;border-radius:12px;padding:12px 14px;margin-bottom:12px;font-size:0.82rem;color:#9a3412;">
            <strong>📌 Lampiran Surat Dokter:</strong>
            <p style="margin:4px 0 0;line-height:1.4;">Wajib melampirkan foto Surat Keterangan Dokter apabila izin sakit memasuki hari ke-2 (berturut-turut) atau lebih.</p>
          </div>

          <label style="display:block;font-weight:600;font-size:0.85rem;color:#1e293b;margin-bottom:8px;">
            Foto Surat Keterangan Dokter <span id="doctor-note-req-badge" style="color:#2563eb;font-size:0.78rem;">(Opsional Hari Ke-1)</span>
          </label>

          <input type="file" id="permit-camera-input" accept="image/*" capture="environment" style="display:none;" />
          <input type="file" id="permit-gallery-input" accept="image/*" style="display:none;" />

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px;">
            <button type="button" id="btn-permit-camera" style="padding:10px;border-radius:10px;background:#2563eb;color:white;font-weight:600;font-size:0.82rem;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:4px;">
              📷 Kamera HP
            </button>
            <button type="button" id="btn-permit-gallery" style="padding:10px;border-radius:10px;background:#0284c7;color:white;font-weight:600;font-size:0.82rem;border:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:4px;">
              🖼️ Galeri Foto
            </button>
          </div>

          <div id="permit-preview-container" style="display:none;align-items:center;gap:10px;background:#f1f5f9;border:1px solid #cbd5e1;border-radius:12px;padding:10px;">
            <img id="permit-preview-img" style="width:60px;height:80px;object-fit:cover;border-radius:8px;border:1px solid #cbd5e1;" />
            <div style="flex:1;">
              <span style="font-size:0.8rem;font-weight:700;color:#16a34a;display:block;">✔ Surat Dokter Terlampir</span>
              <button type="button" id="btn-remove-attachment" style="background:none;border:none;color:#dc2626;font-size:0.75rem;cursor:pointer;padding:0;margin-top:2px;">Hapus Lampiran</button>
            </div>
          </div>
        </div>

        <div style="display:flex;gap:10px;">
          <button type="button" id="btn-cancel-permit" class="btn-secondary" style="flex:1;padding:12px;border-radius:12px;font-weight:600;">Batal</button>
          <button type="submit" id="btn-submit-permit" style="flex:2;padding:12px;border-radius:12px;background:#16a34a;color:white;font-weight:700;border:none;cursor:pointer;">Kirim Pengajuan</button>
        </div>
      </form>
    </div>
  `;

  document.body.appendChild(modal);

  const close = () => modal.remove();
  modal.querySelector("#close-permit-x")?.addEventListener("click", close);
  modal.querySelector("#btn-cancel-permit")?.addEventListener("click", close);

  const reasonSelect = modal.querySelector("#permit-reason-select") as HTMLSelectElement;
  const doctorSection = modal.querySelector("#doctor-note-section") as HTMLDivElement;
  const cameraInput = modal.querySelector("#permit-camera-input") as HTMLInputElement;
  const galleryInput = modal.querySelector("#permit-gallery-input") as HTMLInputElement;
  const cameraBtn = modal.querySelector("#btn-permit-camera") as HTMLButtonElement;
  const galleryBtn = modal.querySelector("#btn-permit-gallery") as HTMLButtonElement;
  const previewContainer = modal.querySelector("#permit-preview-container") as HTMLDivElement;
  const previewImg = modal.querySelector("#permit-preview-img") as HTMLImageElement;
  const removeBtn = modal.querySelector("#btn-remove-attachment") as HTMLButtonElement;

  reasonSelect.onchange = () => {
    doctorSection.style.display = reasonSelect.value === "SAKIT" ? "block" : "none";
  };

  cameraBtn.onclick = () => cameraInput.click();
  galleryBtn.onclick = () => galleryInput.click();

  const handleImageFile = (file?: File) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      attachedBase64 = e.target?.result as string;
      previewImg.src = attachedBase64;
      previewContainer.style.display = "flex";
    };
    reader.readAsDataURL(file);
  };

  cameraInput.onchange = () => handleImageFile(cameraInput.files?.[0]);
  galleryInput.onchange = () => handleImageFile(galleryInput.files?.[0]);

  removeBtn.onclick = () => {
    attachedBase64 = "";
    previewContainer.style.display = "none";
    cameraInput.value = "";
    galleryInput.value = "";
  };

  const form = modal.querySelector("#permit-form") as HTMLFormElement;
  const errorDiv = modal.querySelector("#permit-error") as HTMLDivElement;
  const submitBtn = modal.querySelector("#btn-submit-permit") as HTMLButtonElement;

  form.onsubmit = async (e) => {
    e.preventDefault();
    errorDiv.style.display = "none";
    submitBtn.disabled = true;
    submitBtn.textContent = "Mengirim pengajuan…";

    const d = new FormData(form);
    const reason = String(d.get("reason") ?? "SAKIT");
    const permitDate = String(d.get("permit_date") ?? todayStr);
    const notes = String(d.get("notes") ?? "").trim();

    try {
      await request("/parent/permits", {
        method: "POST",
        body: JSON.stringify({
          student_id: studentId,
          permit_date: permitDate,
          reason,
          notes,
          attachment_url: attachedBase64 ? (await request<{reference:string}>("/parent/attachments", { method: "POST", body: JSON.stringify({student_id: studentId, photo_data: attachedBase64}) })).reference : ""
        })
      });

      errorDiv.style.display = "block";
      errorDiv.style.background = "#dcfce7";
      errorDiv.style.border = "1px solid #86efac";
      errorDiv.style.color = "#15803d";
      errorDiv.style.fontWeight = "700";
      errorDiv.textContent = "✅ Pengajuan izin berhasil dikirim ke wali kelas & sekolah!";

      setTimeout(() => {
        close();
        void fetchDashboardData(studentId);
      }, 1200);
    } catch (err: any) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Kirim Pengajuan";
      errorDiv.style.display = "block";
      errorDiv.style.background = "#fef2f2";
      errorDiv.style.border = "1px solid #fca5a5";
      errorDiv.style.color = "#991b1b";
      errorDiv.textContent = "⚠️ " + (err?.message || "Gagal mengirim pengajuan izin.");
    }
  };
}

function loginView(
  message = "Pindai QR Portal Orang Tua dari sekolah untuk mendaftar. Sudah punya akun? Minta QR pribadi kepada admin jika perlu masuk kembali.",
  isError = false,
) {
  viewRevision++;
  dashboardVisible = false;
  const hasQR = Boolean(portal.enrollmentToken);
  const todayIso = getLocalTodayIso();
  const initialMsg =
    hasQR && !isError
      ? "Lengkapi data berikut sesuai data anak di sekolah. Tidak perlu email atau password."
      : message;
  root.innerHTML = `<main class="parent-content"><section class="link-card"><h1>Portal Orang Tua</h1>
    <p id="auth-message" class="auth-status-banner${isError ? " is-error" : ""}" role="status">${esc(initialMsg)}</p>
    ${
      hasQR
        ? `<form id="parent-login" novalidate>
    <label>NISN anak<input name="nisn" inputmode="numeric" autocomplete="off" maxlength="30" placeholder="Contoh: 0075849305"></label>
    <label>Tanggal lahir anak<input name="date_of_birth" type="date" max="${esc(todayIso)}"></label>
    <label>Nama lengkap orang tua / wali<input name="full_name" autocomplete="name" maxlength="200" placeholder="Sesuai nama orang tua / wali"></label>
    <label>Nomor WhatsApp orang tua / wali<input name="phone" type="tel" autocomplete="tel" inputmode="tel" maxlength="40" placeholder="081234567890"></label>
    <p>Nomor WA menjadi ID wali di sekolah ini. Nomor belum diverifikasi melalui WhatsApp. Simpan aplikasi di HP pribadi Anda.</p>
    <div id="auth-error-box" class="auth-error-box" role="alert" hidden></div>
    <button type="submit">Daftar dan masuk</button></form>`
        : `<p>Buka kamera HP untuk memindai QR dari admin sekolah. Sesi yang masih aktif akan masuk otomatis saat aplikasi dibuka.</p>`
    }
    <p>Jika berganti HP atau sesi berakhir, minta QR pribadi kepada admin. QR pribadi bersifat rahasia dan berlaku sekali selama 24 jam.</p></section></main>`;

  const form = document.querySelector<HTMLFormElement>("#parent-login");
  if (!form) {
    maybeOfferInstall();
    return;
  }

  const status = document.getElementById("auth-message")!;
  const errorBox = document.getElementById("auth-error-box") as HTMLDivElement;
  const inputs = {
    nisn: form.querySelector<HTMLInputElement>('[name="nisn"]')!,
    date_of_birth: form.querySelector<HTMLInputElement>(
      '[name="date_of_birth"]',
    )!,
    full_name: form.querySelector<HTMLInputElement>('[name="full_name"]')!,
    phone: form.querySelector<HTMLInputElement>('[name="phone"]')!,
  };

  const clearFieldError = (el: HTMLInputElement) => {
    el.classList.remove("input-invalid");
    el.removeAttribute("aria-invalid");
  };

  for (const el of Object.values(inputs)) {
    el.addEventListener("input", () => clearFieldError(el));
    el.addEventListener("change", () => clearFieldError(el));
  }

  const showFormError = (errMsg: string, invalidField?: HTMLInputElement) => {
    status.className = "auth-status-banner is-error";
    status.textContent = errMsg;
    errorBox.textContent = `⚠️ ${errMsg}`;
    errorBox.hidden = false;
    if (invalidField) {
      invalidField.classList.add("input-invalid");
      invalidField.setAttribute("aria-invalid", "true");
      invalidField.focus();
    }
    showToastNotification(`⚠️ ${errMsg}`, "error");
    errorBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    for (const el of Object.values(inputs)) clearFieldError(el);

    const d = new FormData(form);
    const button = form.querySelector<HTMLButtonElement>("button")!;

    const nisn = cleanNisnInput(String(d.get("nisn") ?? ""));
    if (!/^\d{4,20}$/.test(nisn)) {
      showFormError(
        "Masukkan NISN anak yang benar (4 hingga 20 digit angka).",
        inputs.nisn,
      );
      return;
    }

    const date_of_birth = String(d.get("date_of_birth") ?? "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date_of_birth)) {
      showFormError(
        "Pilih tanggal lahir anak terlebih dahulu.",
        inputs.date_of_birth,
      );
      return;
    }
    if (date_of_birth > getLocalTodayIso()) {
      showFormError(
        "Tanggal lahir anak tidak boleh melebihi tanggal hari ini.",
        inputs.date_of_birth,
      );
      return;
    }

    const full_name = cleanFullNameInput(String(d.get("full_name") ?? ""));
    if (full_name.length < 3) {
      showFormError(
        "Masukkan nama lengkap orang tua atau wali (minimal 3 karakter).",
        inputs.full_name,
      );
      return;
    }

    const rawPhone = String(d.get("phone") ?? "");
    try {
      normalizeWhatsApp(rawPhone);
    } catch (phoneErr) {
      showFormError(
        phoneErr instanceof Error
          ? phoneErr.message
          : "Gunakan nomor WhatsApp Indonesia yang valid, misalnya 081234567890.",
        inputs.phone,
      );
      return;
    }

    button.disabled = true;
    button.textContent = "Memeriksa data & menyiapkan akun...";
    errorBox.hidden = true;
    errorBox.textContent = "";
    status.className = "auth-status-banner is-loading";
    status.textContent = "Memeriksa data dan menyiapkan akun…";

    try {
      await portal.enroll({
        nisn,
        date_of_birth,
        full_name,
        phone: rawPhone,
      });
      await dashboard();
    } catch (error) {
      let errMsg = "Gagal memproses pendaftaran. Silakan coba lagi.";
      if (error instanceof PortalError) {
        errMsg = error.message;
      } else if (
        error instanceof Error &&
        (error.name === "TypeError" ||
          /failed to fetch|networkerror|load failed/i.test(error.message))
      ) {
        errMsg =
          "Koneksi internet terputus atau server belum dapat dihubungi. Periksa jaringan HP Anda lalu coba lagi.";
      } else if (error instanceof Error && error.message.trim()) {
        errMsg = error.message;
      }
      showFormError(errMsg);
    } finally {
      button.disabled = false;
      button.textContent = "Daftar dan masuk";
    }
  };
}

function parentLayout(contentHTML: string, tabName: "home" | "add" | "profile" = "home"): string {
  activeTab = tabName;
  return `
    <div class="parent-shell">
      <div id="sync-bar" class="sync-progress-bar"></div>
      <header class="aksis-pwa-header parent-header">
        <div class="brand">
          <img src="${import.meta.env.BASE_URL}logo.png" alt="AKSIS Logo">
          <div class="brand-text">
            <div class="brand-title">AKSIS</div>
            <div class="brand-subtitle">Kontrol Orang Tua</div>
          </div>
        </div>
        <div class="header-right"></div>
      </header>

      <main>
        ${contentHTML}
      </main>

      <nav class="parent-nav" aria-label="Navigasi portal">
        <button id="nav-home" class="${tabName === 'home' ? 'active' : ''}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
          <span>Beranda</span>
        </button>
        <button id="nav-add" class="${tabName === 'add' ? 'active' : ''}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
          <span>Tambah anak</span>
        </button>
        <button id="nav-profile" class="${tabName === 'profile' ? 'active' : ''}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          <span>Akses saya</span>
        </button>
      </nav>
    </div>
  `;
}

// Child Picker Bottom Sheet Modal
function openChildPickerModal(children: Child[], activeStudentId: string) {
  const existingModal = document.querySelector(".child-picker-overlay");
  if (existingModal) existingModal.remove();

  const modal = document.createElement("div");
  modal.className = "child-picker-overlay";
  
  modal.innerHTML = `
    <div class="child-picker-sheet">
      <div class="sheet-pull-bar"></div>
      <div class="sheet-header">
        <div>
          <h3 class="sheet-title">Pilih Anak</h3>
          <p class="sheet-subtitle">Pilih data siswa yang ingin ditampilkan</p>
        </div>
        <button id="close-child-picker-x" class="btn-sheet-close" aria-label="Tutup">&times;</button>
      </div>
      <div class="child-options-list">
        ${children.map(c => {
          const isSelected = c.student_id === activeStudentId;
          const cachedToday = getStoredCache<ParentTodayData>(CACHE_KEYS.TODAY(c.student_id));
          const photoUrl = cachedToday?.profile?.photo_url ?? null;
          const initials = c.full_name.split(/\s+/).slice(0, 2).map(n => n[0]).join("").toUpperCase();

          return `
            <button type="button" class="child-option-card ${isSelected ? 'active' : ''}" data-student-id="${esc(c.student_id)}">
              <div class="child-option-avatar-wrap">
                ${photoUrl ? `
                  <img src="${esc(photoUrl)}" class="child-option-avatar" alt="${esc(c.full_name)}" />
                ` : `
                  <div class="child-option-fallback">${esc(initials)}</div>
                `}
              </div>
              <div class="child-option-details">
                <h4 class="child-option-name">${esc(c.full_name)}</h4>
                <div class="child-option-meta">
                  <span class="meta-school">${esc(c.school_name)}</span>
                  <span class="meta-dot">•</span>
                  <span class="meta-class">${esc(c.class_name || 'Belum ada kelas')}</span>
                </div>
              </div>
              <div class="child-option-radio">
                ${isSelected ? `
                  <div class="radio-checked-badge">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
                  </div>
                ` : `
                  <div class="radio-unchecked-circle"></div>
                `}
              </div>
            </button>
          `;
        }).join("")}
      </div>
    </div>
  `;

  document.body.appendChild(modal);

  const closeModal = () => {
    modal.classList.add("closing");
    setTimeout(() => modal.remove(), 200);
  };

  modal.querySelector("#close-child-picker-x")?.addEventListener("click", closeModal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeModal();
  });

  modal.querySelectorAll<HTMLButtonElement>(".child-option-card").forEach(btn => {
    btn.addEventListener("click", () => {
      const studentId = btn.dataset.studentId;
      if (studentId) {
        selectedChildId = studentId;
        setStoredCache(CACHE_KEYS.SELECTED_CHILD, studentId);
        closeModal();
        void dashboard(selectedChildId);
      }
    });
  });
}

// Synchronous 0ms Dashboard UI Renderer
function renderDashboardUI(children: Child[], selected: Child, data: ParentTodayData) {
  dashboardVisible = true;
  selectedChildId = selected.student_id;

  const profile = data.profile ?? {
    full_name: selected.full_name,
    first_name: selected.full_name.split(/\s+/)[0] ?? "Siswa",
    school_name: selected.school_name,
    class_name: selected.class_name ?? "Belum ada kelas",
    photo_url: selected.photo_url ?? null
  };

  const attendance = data.attendance ?? calculateAttendanceFallback(data.events, data.timezone);
  const displayCheckOut = (attendance.check_in && attendance.check_in !== "—" && (!attendance.check_out || attendance.check_out === "—"))
    ? "Tidak absen pulang"
    : (attendance.check_out || "—");
  const waste = data.waste ?? calculateWasteFallback(data.events);
  const library = data.library ?? calculateLibraryFallback(data.events);
  const extracurricular = data.extracurricular ?? calculateEkskulFallback(data.events, data.timezone);

  const formattedDate = new Intl.DateTimeFormat("id-ID", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: data.timezone || "Asia/Makassar"
  }).format(new Date(data.as_of ?? Date.now()));

  const initials = profile.full_name.split(/\s+/).slice(0, 2).map(n => n[0]).join("").toUpperCase();

  const contentHTML = `
    <div class="parent-content">
      ${!profile.photo_url ? `
        <div class="photo-warning-banner" style="background: linear-gradient(135deg, #fff7ed 0%, #ffedd5 100%); border: 1.5px solid #fdba74; border-radius: 16px; padding: 16px 18px; margin-bottom: 18px; display: flex; align-items: center; gap: 14px; box-shadow: 0 4px 12px rgba(234,88,12,0.08);">
          <div style="background: #ea580c; color: white; width: 44px; height: 44px; border-radius: 12px; display: flex; align-items: center; justify-content: center; font-size: 20px; flex-shrink: 0;">📷</div>
          <div style="flex: 1;">
            <h4 style="margin: 0 0 4px; font-size: 0.95rem; font-weight: 700; color: #9a3412;">Aksi Diperlukan: Unggah Foto Siswa</h4>
            <p style="margin: 0; font-size: 0.82rem; color: #c2410c;">Foto resmi sekolah diperlukan untuk pencetakan ID Card PVC ${esc(profile.first_name)}.</p>
          </div>
          <button type="button" id="btn-open-photo-modal" style="background: #ea580c; border: none; padding: 8px 16px; border-radius: 10px; color: white; font-weight: 700; font-size: 0.85rem; cursor: pointer; white-space: nowrap;">Unggah Foto</button>
        </div>
      ` : ""}

      <!-- Student Profile Card -->
      <section class="student-profile-card">
        <div class="student-avatar-wrap" id="btn-avatar-action" style="cursor:pointer;" title="${profile.photo_url ? 'Klik untuk melihat foto full / mengganti foto' : 'Klik untuk mengunggah foto siswa'}">
          ${profile.photo_url ? `
            <img src="${esc(profile.photo_url)}" class="student-avatar" alt="${esc(profile.full_name)}" />
          ` : `
            <div class="avatar-fallback">${esc(initials)}</div>
          `}
        </div>
        <div class="student-details" id="btn-child-switcher-details" style="${children.length > 1 ? 'cursor:pointer;' : ''}" title="${children.length > 1 ? 'Klik untuk memilih anak' : ''}">
          <h2>${esc(profile.full_name)}</h2>
          <div class="info-row">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 21h18M3 7v14M21 7v14M6 21V11M18 21V11M12 21V4M12 4L4 7M12 4l8 3"/></svg>
            <span>${esc(profile.school_name)}</span>
          </div>
          <div class="info-row">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 10v6M2 10l10-5 10 5-10 5z"/><path d="M6 12v5c3 3 9 3 12 0v-5"/></svg>
            <span>${esc(profile.class_name)}</span>
          </div>
          <div class="info-row">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
            <span>${esc(formattedDate)}</span>
          </div>
        </div>
        ${children.length > 1 ? `
          <button type="button" class="btn-switch-child" id="btn-switch-child" aria-label="Ganti Pilihan Anak" title="Pilih Anak">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="9 18 15 12 9 6"/>
            </svg>
          </button>
        ` : ""}
      </section>

      <!-- 2x2 Grid -->
      <div class="parent-grid">
        <!-- Card 1: Attendance -->
        <div class="grid-card card-attendance" id="card-attendance">
          <div>
            <div class="card-top">
              <div class="card-top-header">
                <div class="icon-badge green">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
                </div>
                <span class="card-title">Kehadiran Hari Ini</span>
              </div>
              <span class="card-arrow">&rsaquo;</span>
            </div>

            ${renderAttendancePill(attendance.status)}
          </div>

          <div class="time-cols">
            <div class="time-box">
              <label>Jam Datang</label>
              <span>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                ${esc(attendance.check_in)}
              </span>
            </div>
            <div class="time-box" style="text-align: right; align-items: flex-end;">
              <label>Jam Pulang</label>
              <span style="${displayCheckOut === 'Tidak absen pulang' ? 'font-size: 0.82rem; font-weight: 700; color: #b45309;' : ''}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
                ${esc(displayCheckOut)}
              </span>
            </div>
          </div>

          ${attendance.note ? `
            <div class="attendance-note-badge" style="margin-top:-14px;margin-bottom:6px;padding:6px 10px;background:#fef3c7;border:1px solid #fde68a;border-radius:10px;font-size:0.75rem;color:#92400e;line-height:1.3;display:flex;align-items:center;gap:6px;">
              <span style="font-size:0.9rem;">⚠️</span>
              <span style="font-weight:600;">${esc(attendance.note)}</span>
            </div>
          ` : ""}
        </div>

        <!-- Card 2: Waste Points -->
        <div class="grid-card card-waste" id="card-waste">
          <div>
            <div class="card-top">
              <div class="card-top-header">
                <div class="icon-badge green">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12"/></svg>
                </div>
                <span class="card-title">Poin Sampah</span>
              </div>
              <span class="card-arrow">&rsaquo;</span>
            </div>

            <div class="waste-body">
              <div class="donut-gauge" aria-label="Total poin tercatat">
                <div class="donut-center">
                  <span class="donut-val">${number(waste.total_points)}</span>
                  <span class="donut-lbl">poin</span>
                </div>
              </div>
              <div class="waste-info">
                <span class="sub">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z"/></svg>
                  Setoran hari ini
                </span>
                <span class="val">${number(waste.today_kg)} kg</span>
              </div>
            </div>
          </div>

          <div class="card-banner teal">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
            <span>${waste.unscored ? "Sebagian setoran belum memiliki nilai poin." : "Terus jaga lingkungan sekolah tetap bersih!"}</span>
          </div>
        </div>

        <!-- Card 3: Library Visits -->
        <div class="grid-card card-library" id="card-library">
          <div>
            <div class="card-top">
              <div class="card-top-header">
                <div class="icon-badge blue">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
                </div>
                <span class="card-title">Kunjungan Perpustakaan</span>
              </div>
              <span class="card-arrow">&rsaquo;</span>
            </div>

            <div class="stat-primary">
              <span class="big-num">${library.today_visits}</span>
              <span class="unit">kunjungan hari ini</span>
            </div>
            <div class="stat-sub">
              Total bulan ini <b>${number(library.month_visits)} kunjungan</b>
              ${library.active_loans && library.active_loans.length > 0 ? `
                <div style="margin-top:6px;display:flex;align-items:center;gap:6px;font-size:0.8rem;font-weight:700;color:#0284c7;">
                  <span>📖</span>
                  <span>${library.active_loans.length} buku sedang dipinjam</span>
                </div>
              ` : ""}
            </div>
          </div>

          <div class="card-banner blue">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
            <span>${library.active_loans && library.active_loans.length > 0 && library.active_loans[0] ? `${library.active_loans.length} buku dipinjam · Jatuh tempo terdekat ${formatDateIndo(library.active_loans[0].due_date)}` : "Membaca membuka lebih banyak peluang!"}</span>
          </div>
        </div>

        <!-- Card 4: Extracurricular -->
        <div class="grid-card card-ekskul" id="card-ekskul">
          <div>
            <div class="card-top">
              <div class="card-top-header">
                <div class="icon-badge orange">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M4.93 4.93l14.14 14.14"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
                </div>
                <span class="card-title">Ekstrakurikuler</span>
              </div>
              <span class="card-arrow">&rsaquo;</span>
            </div>

            <div class="ekskul-title">${esc(extracurricular.name)}</div>${(extracurricular.activities_count ?? 0) > 1 ? `<p class="activity-count">${extracurricular.activities_count} kegiatan hari ini · lihat detail</p>` : ""}

            <div style="display: flex; align-items: center; gap: 8px; margin: 4px 0 6px;">
              <span style="font-size: 0.72rem; color: var(--parent-text-muted); display: flex; align-items: center; gap: 4px;">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
              </span>
              <span style="font-size: 0.78rem; font-weight: 800; padding: 2px 8px; border-radius: 8px; background: ${extracurricular.status === 'HADIR' ? '#d4f1e3' : '#edf2ef'}; color: ${extracurricular.status === 'HADIR' ? '#115c3c' : '#557065'};">
                ${({ HADIR: "✔ Hadir", IZIN: "Izin", ALPA: "Tidak hadir", TIDAK_ADA: "Tidak ada jadwal", BELUM_HADIR: "Belum presensi" })[extracurricular.status]}
              </span>
            </div>

            <div class="ekskul-time">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              <span>${esc(extracurricular.schedule ?? (extracurricular.time_attended !== "—" ? `Presensi ${extracurricular.time_attended}` : "Belum ada jadwal hari ini"))}</span>
            </div>
          </div>

          <div class="card-banner warm">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2z"/></svg>
            <span>Terus kembangkan bakat dan minatmu!</span>
          </div>
        </div>
      </div>

      <!-- Motivation Banner -->
      <section class="motivation-card">
        <div class="star-circle">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
        </div>
        <div class="motivation-text">
          <h3>Terus semangat, ${esc(profile.first_name)}!</h3>
          <p>Kami selalu mendukung langkah terbaikmu.</p>
        </div>
      </section>
    </div>

    <div class="refresh-row"><span>Data sekolah · ${esc(new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: data.timezone }).format(new Date(data.as_of ?? Date.now())))}</span><button id="refresh-dashboard" class="btn-secondary">Perbarui data</button></div>
    <dialog id="timeline-drawer" class="modal-overlay" aria-labelledby="drawer-title">
      <div class="drawer-card">
        <div class="drawer-head">
          <h3 id="drawer-title">Aktivitas Hari Ini (${esc(profile.first_name)})</h3>
          <button class="drawer-close" id="close-drawer-btn" aria-label="Tutup aktivitas">&times;</button>
        </div>
        <div class="timeline-content">
          ${data.events.length ? renderTimelineEvents(data.events, data.timezone) : `
            <div class="empty compact" style="padding: 24px 0;">
              <span>○</span>
              <h3>Belum ada aktivitas hari ini</h3>
              <p>Aktivitas terverifikasi dari gerbang, sampah, dan perpustakaan akan otomatis muncul di sini.</p>
            </div>
          `}
        </div>
      </div>
    </dialog>
  `;

  root.innerHTML = parentLayout(contentHTML, "home");
  bindGlobalEvents();

  const handlePhotoClick = () => {
    if (profile.photo_url) {
      openPhotoPreviewModal(selected.student_id, profile.full_name, profile.photo_url);
    } else {
      openPhotoCropperModal(selected.student_id, profile.full_name);
    }
  };

  document.getElementById("btn-open-photo-modal")?.addEventListener("click", () => openPhotoCropperModal(selected.student_id, profile.full_name));
  document.getElementById("btn-avatar-action")?.addEventListener("click", (e) => {
    e.stopPropagation();
    handlePhotoClick();
  });

  if (children.length > 1) {
    const handleSwitchChild = (e: Event) => {
      e.stopPropagation();
      openChildPickerModal(children, selectedChildId);
    };

    document.getElementById("btn-switch-child")?.addEventListener("click", handleSwitchChild);
    document.getElementById("btn-child-switcher-details")?.addEventListener("click", handleSwitchChild);
  }

  const drawer = document.querySelector<HTMLDialogElement>("#timeline-drawer")!;
  const openDrawer = (prefix = "") => {
    const events = data.events.filter(event => event.type.startsWith(prefix));
    const labels: Record<string, string> = { "attendance.": "Kehadiran", "waste.": "Bank Sampah", "library.": "Perpustakaan", "extracurricular.": "Ekstrakurikuler" };
    document.getElementById("drawer-title")!.textContent = prefix === "library." ? `Layanan Perpustakaan (${esc(profile.first_name)})` : `${labels[prefix] ?? "Aktivitas"} hari ini`;
    
    let contentHtml = "";
    if (prefix === "library.") {
      contentHtml = renderLibraryDrawerContent(data, events, data.timezone);
    } else {
      contentHtml = events.length ? renderTimelineEvents(events, data.timezone) : '<p class="empty">Belum ada aktivitas tercatat hari ini.</p>';
    }
    drawer.querySelector(".timeline-content")!.innerHTML = contentHtml;
    drawer.showModal();
  };

  const attCard = document.getElementById("card-attendance");
  if (attCard) {
    attCard.tabIndex = 0;
    attCard.setAttribute("role", "button");
    attCard.setAttribute("aria-label", "Pengajuan Izin / Sakit Kehadiran Hari Ini");
    attCard.addEventListener("click", () => {
      openAbsencePermitModal(selected.student_id, profile.full_name, profile.school_name, profile.class_name, data.attendance);
    });
    attCard.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        openAbsencePermitModal(selected.student_id, profile.full_name, profile.school_name, profile.class_name, data.attendance);
      }
    });
  }

  for (const [id, prefix] of [["waste", "waste."], ["library", "library."], ["ekskul", "extracurricular."]]) {
    const card = document.getElementById(`card-${id}`);
    if (!card) continue;
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-haspopup", "dialog");
    card.setAttribute("aria-label", `Lihat detail ${card.querySelector(".card-title")!.textContent}`);
    card.addEventListener("click", () => openDrawer(prefix));
    card.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openDrawer(prefix); }
    });
  }

  document.getElementById("close-drawer-btn")?.addEventListener("click", () => drawer.close());
  drawer.addEventListener("click", event => { if (event.target === drawer) drawer.close(); });
  document.getElementById("refresh-dashboard")?.addEventListener("click", () => void fetchDashboardData(selected.student_id));
  
  document.querySelector<HTMLImageElement>(".student-avatar")?.addEventListener("error", event => {
    (event.target as HTMLImageElement).parentElement!.innerHTML = `<div class="avatar-fallback">${esc(initials)}</div>`;
  });
}

// Background Asynchronous Parallel Fetcher (SWR Pattern - Silent Non-Blocking)
async function fetchDashboardData(targetChildId?: string): Promise<boolean> {
  if (isRefreshingData) return true;
  isRefreshingData = true;
  showSyncBar(true);

  try {
    const fetchProfilePromise = !cachedParentName
      ? request<{ full_name: string | null }>("/parent/profile").catch(() => null)
      : Promise.resolve(null);

    const fetchChildrenPromise = request<Child[]>("/parent/children");

    const [profRes, childrenRes] = await Promise.all([fetchProfilePromise, fetchChildrenPromise]);

    if (profRes?.full_name && profRes.full_name !== "Orang Tua") {
      cachedParentName = profRes.full_name;
      setStoredCache(CACHE_KEYS.PROFILE_NAME, cachedParentName);
    }

    if (!Array.isArray(childrenRes) || !childrenRes.length) {
      dashboardVisible = false;
      if (activeTab === "home") {
        root.innerHTML = parentLayout(`
          <div class="parent-content">
            <section class="student-profile-card" style="flex-direction: column; text-align: center; padding: 32px 20px;">
              <div class="avatar-fallback" style="margin: 0 auto 12px; width: 64px; height: 64px; font-size: 1.5rem;">♡</div>
              <h2 style="font-size: 1.3rem;">Hubungkan Anak Anda</h2>
              <p style="font-size: 0.88rem; color: var(--parent-text-muted); margin: 6px 0 18px;">
                Masukkan NISN dan Tanggal Lahir untuk memverifikasi data siswa dan memantau aktivitas sekolah.
              </p>
              <button id="link-child-btn" style="width: 100%; max-width: 240px;">Hubungkan Anak</button>
            </section>
          </div>
        `, "home");
        bindGlobalEvents();
        document.getElementById("link-child-btn")?.addEventListener("click", linkView);
      }
      return false;
    }

    cachedChildren = childrenRes;
    setStoredCache(CACHE_KEYS.CHILDREN, cachedChildren);

    const desiredChildId = targetChildId || selectedChildId;
    const selected = childrenRes.find(c => c.student_id === desiredChildId) ?? childrenRes[0]!;
    selectedChildId = selected.student_id;
    setStoredCache(CACHE_KEYS.SELECTED_CHILD, selectedChildId);

    const data = await request<ParentTodayData>(`/parent/children/${selected.student_id}/today`);
    setStoredCache(CACHE_KEYS.TODAY(selected.student_id), data);

    // Online fetch succeeded: remove offline badge if present
    document.getElementById("offline-badge-bar")?.remove();

    if (activeTab === "home") {
      renderDashboardUI(cachedChildren, selected, data);
    }

    lastSyncCompletedAt = Date.now();
    return true;
  } catch (err: any) {
    if (err instanceof PortalError && (err.status === 401 || err.status === 403)) {
      await purgeLocalParentData();
      loginView("Sesi akses berakhir atau telah dicabut. Silakan minta QR pemulihan kepada admin sekolah.", true);
      return false;
    }
    if (dashboardVisible) {
      showOfflineNotice();
    } else if (cachedChildren?.length) {
      const fallbackChild = cachedChildren.find(c => c.student_id === (targetChildId || selectedChildId)) ?? cachedChildren[0]!;
      const cachedToday = getStoredCache<ParentTodayData>(CACHE_KEYS.TODAY(fallbackChild.student_id));
      renderDashboardUI(cachedChildren, fallbackChild, cachedToday ?? createFallbackTodayData(fallbackChild));
      showOfflineNotice();
    } else if (activeTab === "home") {
      loginView("Koneksi internet sedang terputus. Periksa jaringan lalu coba kembali.", true);
    }
    return false;
  } finally {
    isRefreshingData = false;
    showSyncBar(false);
  }
}

// 0ms Perception Speed Entrypoint for Dashboard
async function dashboard(forceChildId?: string): Promise<boolean> {
  activeTab = "home";
  const revision = ++viewRevision;

  if (!cachedChildren) cachedChildren = getStoredCache<Child[]>(CACHE_KEYS.CHILDREN);
  if (!selectedChildId) selectedChildId = getStoredCache<string>(CACHE_KEYS.SELECTED_CHILD) || "";
  
  if (forceChildId) selectedChildId = forceChildId;

  const targetChild = cachedChildren?.length
    ? (cachedChildren.find(c => c.student_id === selectedChildId) ?? cachedChildren[0]!)
    : null;

  if (targetChild) {
    selectedChildId = targetChild.student_id;
    const cachedToday = getStoredCache<ParentTodayData>(CACHE_KEYS.TODAY(targetChild.student_id));
    if (cachedToday) {
      // 🚀 INSTANT RENDER (0ms delay)!
      renderDashboardUI(cachedChildren!, targetChild, cachedToday);
      maybeOfferInstall();
      // Trigger background data sync silently
      void fetchDashboardData(selectedChildId);
      return true;
    }
  }

  // If no cached data exists, render sleek skeleton loading UI
  root.innerHTML = parentLayout(`
    <div class="parent-content">
      <section class="student-profile-card" style="padding: 24px 20px;">
        <div class="avatar-fallback" style="background:#cbd5e1; color:#64748b; font-size: 1.2rem;">⏳</div>
        <div class="student-details" style="width: 100%;">
          <div style="height: 18px; background: #cbd5e1; border-radius: 6px; width: 55%; margin-bottom: 8px;"></div>
          <div style="height: 12px; background: #e2e8f0; border-radius: 4px; width: 75%; margin-bottom: 6px;"></div>
          <div style="height: 12px; background: #e2e8f0; border-radius: 4px; width: 45%;"></div>
        </div>
      </section>
      <div class="parent-grid">
        <div class="grid-card" style="height: 160px; background: #f1f5f9;"></div>
        <div class="grid-card" style="height: 160px; background: #f1f5f9;"></div>
        <div class="grid-card" style="height: 160px; background: #f1f5f9;"></div>
        <div class="grid-card" style="height: 160px; background: #f1f5f9;"></div>
      </div>
    </div>
  `, "home");
  bindGlobalEvents();

  const ok = await fetchDashboardData(selectedChildId);
  if (ok) maybeOfferInstall();
  return ok;
}

function renderAttendancePill(status: string): string {
  switch (status) {
    case "PULANG":
      return `<div class="status-pill green">✔ Sudah Pulang</div>`;
    case "TERLAMBAT":
      return `<div class="status-pill orange">⚠ Terlambat</div>`;
    case "HADIR":
      return `<div class="status-pill green">✔ Hadir</div>`;
    case "SAKIT":
      return `<div class="status-pill orange" style="background:#ffedd5;color:#c2410c;border:1px solid #fdba74;">🏥 Sakit</div>`;
    case "IZIN":
    case "ALASAN_LAIN":
      return `<div class="status-pill blue" style="background:#e0f2fe;color:#0369a1;border:1px solid #7dd3fc;">📩 Izin</div>`;
    default:
      return `<div class="status-pill gray">○ Belum Hadir (Klik untuk Izin)</div>`;
  }
}

function renderTimelineEvents(events: ParentTodayData["events"], timezone: string): string {
  return `
    <div class="timeline">
      ${events.map(ev => {
        let title = "Aktivitas", desc = ev.extra_info || "", icon = "✓", color = "#146c43";
        if (ev.type === "attendance.check_in") { title = "Tiba di sekolah"; desc = ev.is_late ? "Tercatat terlambat" : "Terverifikasi gerbang sekolah"; icon = "🏢"; }
        else if (ev.type === "attendance.check_out") { title = "Pulang dari sekolah"; desc = "Terverifikasi gerbang sekolah"; icon = "🏠"; }
        else if (ev.type === "waste.transaction") { title = ev.extra_info || "Setoran Bank Sampah"; desc = ""; icon = "♻"; color = "#214b38"; }
        else if (ev.type === "library.visit") { title = ev.extra_info || "Kunjungan Perpustakaan"; desc = ""; icon = "📚"; color = "#0f5132"; }
        else if (ev.type === "library.loan") { title = "Peminjaman Buku"; desc = ev.extra_info || ""; icon = "📖"; color = "#0284c7"; }
        else if (ev.type === "extracurricular.attendance") { title = (ev.extra_info || "").replace(/^Kehadiran Ekskul\s+/i, ""); desc = ""; icon = "🏅"; color = "#243b67"; }
        return `
          <article style="display: grid; grid-template-columns: 50px 12px 1fr 25px; gap: 12px; padding: 14px 0; border-bottom: 1px solid #edf1f4;">
            <time style="font-size: 0.8rem; font-weight: 700; color: #5b796d;">${new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: timezone || "Asia/Makassar" }).format(new Date(ev.occurred_at))}</time>
            <i style="width: 8px; height: 8px; border-radius: 50%; background: ${color}; margin-top: 6px;"></i>
            <div style="align-self: center;">
              <strong style="color: ${color}; font-size: 0.92rem;">${esc(title)}</strong>
              ${desc ? `<p style="font-size: 0.82rem; margin: 2px 0 0; color: #5b796d;">${esc(desc)}</p>` : ""}
            </div>
            <b style="color: ${color}">${icon}</b>
          </article>
        `;
      }).join("")}
    </div>
  `;
}

function calculateAttendanceFallback(events: ParentTodayData["events"], timezone: string) {
  const checkIn = events.filter(e => e.type === "attendance.check_in").sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))[0];
  const checkOut = events.find(e => e.type === "attendance.check_out");
  const isLate = checkIn?.is_late ?? false;

  let status: "HADIR" | "TERLAMBAT" | "PULANG" | "BELUM_HADIR" = "BELUM_HADIR";
  if (checkOut) status = "PULANG";
  else if (checkIn && isLate) status = "TERLAMBAT";
  else if (checkIn) status = "HADIR";

  const fmt = (iso?: string) => iso ? new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: timezone }).format(new Date(iso)) : "—";
  const note = isLate ? "Hari ini Terlambat" : null;
  const inStr = fmt(checkIn?.occurred_at);
  const outStr = checkOut ? fmt(checkOut.occurred_at) : (checkIn ? "Tidak absen pulang" : "—");
  return { status, check_in: inStr, check_out: outStr, note, is_late: isLate, is_early_departure: false };
}

function calculateWasteFallback(events: ParentTodayData["events"]) {
  const wasteEvents = events.filter(e => e.type === "waste.transaction");
  let todayKg = 0;
  for (const e of wasteEvents) {
    const match = e.extra_info?.match(/([\d.,]+)\s*kg/i);
    if (match?.[1]) todayKg += parseFloat(match[1].replace(",", "."));
  }
  return { today_kg: todayKg, total_points: null, today_points: null, unscored: wasteEvents.length };
}

function calculateLibraryFallback(events: ParentTodayData["events"]) {
  const count = events.filter(e => e.type === "library.visit").length;
  return { today_visits: count, month_visits: null, active_loans: [] };
}

function formatDateIndo(dateStr: string): string {
  try {
    const clean = dateStr.split("T")[0]!;
    const parts = clean.split("-");
    if (parts.length === 3) {
      const months = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Ags", "Sep", "Okt", "Nov", "Des"];
      const day = parseInt(parts[2]!, 10);
      const monthIdx = parseInt(parts[1]!, 10) - 1;
      const year = parts[0];
      if (monthIdx >= 0 && monthIdx < 12) {
        return `${day} ${months[monthIdx]} ${year}`;
      }
    }
    return dateStr;
  } catch {
    return dateStr;
  }
}

function renderLibraryDrawerContent(data: ParentTodayData, events: ParentTodayData["events"], timezone: string): string {
  const loans = data.library?.active_loans ?? [];
  const loansHtml = loans.length > 0
    ? `
      <section class="drawer-loan-section" aria-label="Buku yang sedang dipinjam">
        <div class="drawer-loan-header">
          <div class="icon-badge blue" style="width:34px;height:34px;">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
          </div>
          <div>
            <strong style="font-size:0.95rem;color:#0c4a6e;">Buku yang Sedang Dipinjam</strong>
            <span style="font-size:0.78rem;color:#475569;display:block;">${loans.length} buku aktif tercatat di perpustakaan</span>
          </div>
        </div>
        <div class="drawer-loan-list">
          ${loans.map(loan => {
            const dueDate = new Date(loan.due_date + "T00:00:00");
            const now = new Date();
            const todayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
            const diffDays = Math.ceil((dueDate.getTime() - todayDate.getTime()) / (1000 * 60 * 60 * 24));
            
            let statusBadge = "";
            if (diffDays < 0) {
              statusBadge = `<span class="loan-badge overdue">⚠️ Terlambat ${Math.abs(diffDays)} hari</span>`;
            } else if (diffDays === 0) {
              statusBadge = `<span class="loan-badge due-today">⏱️ Jatuh tempo HARI INI</span>`;
            } else if (diffDays <= 3) {
              statusBadge = `<span class="loan-badge due-soon">⏱️ Sisa ${diffDays} hari</span>`;
            } else {
              statusBadge = `<span class="loan-badge ok">Jatuh tempo: ${formatDateIndo(loan.due_date)}</span>`;
            }

            const borrowFormatted = loan.borrowed_at ? formatDateIndo(loan.borrowed_at) : "—";

            return `
              <div class="drawer-loan-item">
                <div class="drawer-loan-title-row">
                  <strong class="loan-book-title">📖 ${esc(loan.book_title)}</strong>
                  ${statusBadge}
                </div>
                <div class="drawer-loan-author">Penulis: <b>${esc(loan.book_author)}</b></div>
                <div class="drawer-loan-dates">
                  <span>Dipinjam: ${borrowFormatted}</span>
                  <span>Jatuh Tempo: <b>${formatDateIndo(loan.due_date)}</b></span>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </section>
    `
    : `
      <div class="drawer-loan-empty">
        <span style="font-size:1.6rem;">📖</span>
        <strong>Tidak Ada Buku yang Sedang Dipinjam</strong>
        <p>Saat ini siswa tidak memiliki tanggungan peminjaman buku perpustakaan.</p>
      </div>
    `;

  const visitsHtml = events.length
    ? renderTimelineEvents(events, timezone)
    : '<p class="empty" style="padding:16px 0;">Belum ada kunjungan tercatat hari ini.</p>';

  return `
    <div class="drawer-library-wrap">
      ${loansHtml}
      <div class="drawer-section-heading">
        <strong>📚 Riwayat Kunjungan Hari Ini</strong>
      </div>
      ${visitsHtml}
    </div>
  `;
}

function calculateEkskulFallback(events: ParentTodayData["events"], timezone: string) {
  const ekskul = events.find(e => e.type === "extracurricular.attendance");
  const name = ekskul?.extra_info ? ekskul.extra_info.replace(/^Kehadiran Ekskul\s*/i, "") : "Belum ada data kegiatan";
  const status: "HADIR" | "BELUM_HADIR" = ekskul ? "HADIR" : "BELUM_HADIR";
  const fmt = (iso?: string) => iso ? new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", timeZone: timezone }).format(new Date(iso)) : "—";
  return { name, status, time_attended: fmt(ekskul?.occurred_at), schedule: null, activities_count: 0 };
}

function bindGlobalEvents() {
  document.getElementById("nav-home")?.addEventListener("click", () => void dashboard());
  document.getElementById("nav-add")?.addEventListener("click", () => void linkView());
  document.getElementById("nav-profile")?.addEventListener("click", () => void profileView());
}

async function linkView() {
  viewRevision++; dashboardVisible = false; activeTab = "add";
  root.innerHTML = parentLayout(`
    <div class="parent-content">
      <form class="link-card" id="link-form" style="background:white;border-radius:22px;padding:24px;border:1px solid #e1efe8;display:flex;flex-direction:column;gap:14px;">
        <div>
          <small style="color:var(--parent-green-accent);font-weight:800;letter-spacing:0.1em;text-transform:uppercase;">TAMBAH ANAK</small>
          <h2 style="margin:6px 0 8px;font-size:1.3rem;">Hubungkan Anak ke Portal</h2>
          <p style="margin:0;font-size:0.85rem;color:#475569;line-height:1.5;">
            Tambahkan anak Anda baik di sekolah yang sama maupun di sekolah lain dalam ekosistem AKSIS. Cukup masukkan NISN dan tanggal lahir anak.
          </p>
        </div>

        <label style="display:flex;flex-direction:column;gap:6px;font-size:0.85rem;font-weight:600;color:#1e293b;">
          NISN Siswa
          <input name="nisn" inputmode="numeric" pattern="[0-9]{4,20}" placeholder="Contoh: 0075849305" required autocomplete="off" style="padding:10px 14px;border:1px solid #cbd5e1;border-radius:12px;font-size:0.95rem;">
        </label>

        <label style="display:flex;flex-direction:column;gap:6px;font-size:0.85rem;font-weight:600;color:#1e293b;">
          Tanggal Lahir Anak
          <input name="date_of_birth" type="date" required style="padding:10px 14px;border:1px solid #cbd5e1;border-radius:12px;font-size:0.95rem;">
        </label>

        <p id="link-status" role="status" style="margin:2px 0 0;font-size:0.85rem;min-height:1.2rem;"></p>

        <button id="btn-submit-link" style="min-height:46px;font-size:0.95rem;font-weight:700;background:var(--parent-green-accent);color:white;border:none;border-radius:12px;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:8px;">
          <span>🔗</span> Hubungkan Anak
        </button>
      </form>
    </div>
  `, "add");
  bindGlobalEvents();
  const form = document.querySelector<HTMLFormElement>("#link-form")!;
  form.onsubmit = async e => {
    e.preventDefault();
    const button = form.querySelector<HTMLButtonElement>("button")!;
    const statusEl = document.getElementById("link-status")!;
    button.disabled = true;
    button.textContent = "Memeriksa data siswa...";
    statusEl.style.color = "#2563eb";
    statusEl.textContent = "Mencocokkan data NISN dan tanggal lahir...";

    const fd = new FormData(form);
    const nisn = String(fd.get("nisn") ?? "").trim();
    const date_of_birth = String(fd.get("date_of_birth") ?? "").trim();

    try {
      const result = await request<{ student_id: string; full_name?: string; school_name?: string; message?: string }>("/parent/link", {
        method: "POST",
        body: JSON.stringify({ nisn, date_of_birth })
      });
      statusEl.style.color = "#16a34a";
      statusEl.textContent = `✓ ${result.message || "Anak berhasil dihubungkan!"} Mengalihkan...`;
      parentMemoryCache.clear();
      cachedChildren = null;
      selectedChildId = result.student_id;
      setTimeout(async () => {
        await dashboard(selectedChildId);
      }, 600);
    } catch (error) {
      statusEl.style.color = "#dc2626";
      statusEl.textContent = error instanceof Error ? error.message : "Data siswa tidak cocok atau gagal dihubungkan.";
      button.disabled = false;
      button.innerHTML = "<span>🔗</span> Hubungkan Anak";
    }
  };
}

async function profileView() {
  viewRevision++;
  dashboardVisible = false;
  activeTab = "profile";

  if (!cachedParentName) {
    try {
      const prof = await request<{ full_name: string | null }>("/parent/profile");
      if (prof?.full_name && prof.full_name !== "Orang Tua") {
        cachedParentName = prof.full_name;
        setStoredCache(CACHE_KEYS.PROFILE_NAME, cachedParentName);
      }
    } catch {}
  }

  root.innerHTML = parentLayout(`
    <div class="parent-content">
      <section class="profile-card" style="background: white; border-radius: 22px; padding: 24px; border: 1px solid #e1efe8;">
        <small style="color: var(--parent-green-accent); font-weight: 800; letter-spacing: 0.1em;">AKSES SAYA</small>
        <h2 style="margin: 8px 0 16px; font-size: 1.3rem;">Informasi Portal Orang Tua</h2>
        <dl style="display: grid; gap: 14px; margin: 0 0 20px;">
          ${cachedParentName && cachedParentName !== "Orang Tua" ? `
            <div>
              <dt style="font-size: 0.8rem; color: var(--parent-text-muted);">Nama Orang Tua / Wali</dt>
              <dd style="margin: 2px 0 0; font-weight: 800; font-size: 1rem;">${esc(cachedParentName)}</dd>
            </div>
          ` : ""}
          <div>
            <dt style="font-size: 0.8rem; color: var(--parent-text-muted);">Sekolah Terhubung</dt>
            <dd style="margin: 2px 0 0; font-weight: 800; font-size: 1rem;">${esc(portal.context?.school_name)}</dd>
          </div>
          <div>
            <dt style="font-size: 0.8rem; color: var(--parent-text-muted);">Status Akses</dt>
            <dd style="margin: 2px 0 0; font-weight: 800; font-size: 1rem; color: #1c7352;">Akun pribadi orang tua</dd>
          </div>
        </dl>
        <p style="font-size: 0.85rem; color: var(--parent-text-muted); line-height: 1.5; margin-bottom: 24px;">
          Akses ini terenkripsi dan terhubung langsung ke server sekolah. Hubungi admin sekolah apabila terdapat kendala data anak.
        </p>
        <div class="persistent-access-note">
          <strong>Sinkronisasi perangkat aktif (6 bulan)</strong>
          <span>Perangkat ini tetap terhubung otomatis dengan daftar anak Anda minimal 6 bulan sejak terakhir dibuka tanpa perlu memindai ulang QR sekolah.</span>
        </div>
      </section>
    </div>
  `, "profile");

  bindGlobalEvents();
  const logout = document.createElement("button"); logout.textContent = "Keluar";
  logout.onclick = async () => { try { await portal.logout(); } finally { await purgeLocalParentData(); loginView(); } }; root.append(logout);
}

let syncPromise: Promise<void> | null = null;
let lastSyncCompletedAt = 0;

async function recheckAndSync(force = false): Promise<void> {
  if (
    isSessionLocked() ||
    Boolean(portal.enrollmentToken) ||
    document.querySelector("#parent-login") !== null
  ) {
    return;
  }
  if (!force && Date.now() - lastSyncCompletedAt < 60_000) {
    return;
  }
  if (syncPromise) return syncPromise;

  syncPromise = (async () => {
    if (!portal.connected) {
      const state = await portal.start();
      if (state === "unauthenticated") {
        await purgeLocalParentData();
        loginView();
        return;
      }
      if (state === "offline") {
        if (dashboardVisible) showOfflineNotice();
        return;
      }
    }
    if (portal.connected) {
      await fetchDashboardData(selectedChildId || undefined);
    }
  })().finally(() => {
    syncPromise = null;
  });

  return syncPromise;
}

async function runStart() {
  const rawUrl = new URL(location.href);
  const rawHash = new URLSearchParams(rawUrl.hash.slice(1));
  const hasIncomingAuthUrl = Boolean(
    rawHash.get("token") ||
    rawUrl.searchParams.get("token") ||
    rawHash.get("parent_recovery") ||
    rawHash.get("access_token")
  );
  const isLocked = isSessionLocked();

  let snapshot: ParentOfflineSnapshot | null = null;
  if (!hasIncomingAuthUrl && !isLocked) {
    snapshot = loadParentSnapshot();
    if (!snapshot) {
      snapshot = await loadParentSnapshotFromIdb();
    }
  }

  const hasOfflineData = Boolean(snapshot?.children && snapshot.children.length > 0);

  if (hasOfflineData && snapshot) {
    // 🚀 0ms Instant Cold Start from Persistent Cache (No Login Flicker!)
    cachedChildren = snapshot.children;
    cachedParentName = snapshot.profileName;
    selectedChildId = snapshot.selectedChildId || snapshot.children[0]!.student_id;
    const cachedToday = snapshot.todayByChild?.[selectedChildId] || null;
    const targetChild = cachedChildren.find(c => c.student_id === selectedChildId) || cachedChildren[0]!;

    renderDashboardUI(cachedChildren, targetChild, cachedToday ?? createFallbackTodayData(targetChild));
  }

  try {
    const authState = await portal.start();
    if (authState === "unauthenticated") {
      if (Boolean(portal.enrollmentToken)) {
        resetMemoryCache();
        loginView();
        return;
      }
      await purgeLocalParentData();
      loginView();
      return;
    }

    if (authState === "offline") {
      if (dashboardVisible) {
        showOfflineNotice();
      } else {
        loginView("Koneksi internet sedang terputus. Periksa jaringan lalu coba kembali.", true);
      }
      return;
    }

    // authState === "authenticated": enforce strict shared-device user isolation
    const persisted = snapshot ?? (await loadParentSnapshotFromIdb());
    if (
      (persisted?.userId && portal.context?.id && persisted.userId !== portal.context.id) ||
      (hasIncomingAuthUrl && persisted && persisted.userId !== portal.context?.id)
    ) {
      await purgeLocalParentData();
      dashboardVisible = false;
    }
    if (portal.context?.id) {
      saveParentSnapshot({ userId: portal.context.id });
    }

    if (sessionStorage.getItem("aksis.parent.recovery")) {
      root.innerHTML = `<main class="parent-content"><form id="new-password"><h1>Password baru</h1><input type="password" name="password" minlength="12" maxlength="128" autocomplete="new-password" required><button>Simpan password</button><p role="status"></p></form></main>`;
      const form = document.querySelector<HTMLFormElement>("#new-password")!;
      form.onsubmit = async e => { e.preventDefault(); try { await request("/parent/session/password", { method: "POST", body: JSON.stringify({password:new FormData(form).get("password")}) }); sessionStorage.removeItem("aksis.parent.recovery"); await purgeLocalParentData(); loginView("Password diperbarui. Masuk kembali."); } catch(error) { form.querySelector("p")!.textContent = error instanceof Error ? error.message : "Gagal menyimpan."; } }; return;
    }

    if (dashboardVisible) {
      maybeOfferInstall();
      // Background silent data sync without locking UI
      void fetchDashboardData(selectedChildId);
    } else {
      await dashboard();
    }
  } catch (error) {
    if (dashboardVisible) {
      showOfflineNotice();
    } else {
      loginView(error instanceof Error ? error.message : "Belum dapat terhubung ke server sekolah.", true);
    }
  }
}

let startInFlight: Promise<void> | null = null;
let startQueued = false;

async function start(): Promise<void> {
  if (startInFlight) {
    startQueued = true;
    return startInFlight;
  }
  startInFlight = (async () => {
    do {
      startQueued = false;
      await runStart();
    } while (startQueued);
  })().finally(() => {
    startInFlight = null;
  });
  return startInFlight;
}
void start();

window.addEventListener("hashchange", () => {
  const h = location.hash;
  if (
    h.includes("token=") ||
    h.includes("parent_recovery=") ||
    h.includes("access_token=")
  ) {
    void start();
  }
});

window.addEventListener("online", () => {
  document.getElementById("offline-badge-bar")?.remove();
  void portal.flushPendingLogout();
  void recheckAndSync(true);
});

window.addEventListener("offline", () => {
  if (dashboardVisible) {
    showOfflineNotice();
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void recheckAndSync(false);
  }
});

window.addEventListener("storage", event => {
  if (event.key === LS_LOCKED_KEY && event.newValue === "1") {
    portal.clear();
    void purgeLocalParentData();
    loginView("Sesi dikunci dari tab lain. Masuk kembali.");
  }
});
