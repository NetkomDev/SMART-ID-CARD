export function stripInvisible(value: string): string {
  return value
    .replace(/\u00A0/g, " ")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
}

export function cleanNisnInput(value: string): string {
  return stripInvisible(value)
    .trim()
    .replace(/[\s.-]/g, "");
}

export function cleanFullNameInput(value: string): string {
  return stripInvisible(value).normalize("NFKC").trim().replace(/\s+/g, " ");
}

export function normalizeGuardianName(value: string): string {
  return cleanFullNameInput(value).toLowerCase();
}

export function normalizeWhatsApp(value: string): string {
  const cleaned = stripInvisible(value)
    .trim()
    .replace(/[\s().-]/g, "");
  let local = "";
  if (cleaned.startsWith("+620")) local = cleaned.slice(4);
  else if (cleaned.startsWith("+62")) local = cleaned.slice(3);
  else if (cleaned.startsWith("620")) local = cleaned.slice(3);
  else if (cleaned.startsWith("62")) local = cleaned.slice(2);
  else if (cleaned.startsWith("0")) local = cleaned.slice(1);
  else if (cleaned.startsWith("8")) local = cleaned;

  if (!/^8\d{8,11}$/.test(local)) {
    throw new Error(
      "Gunakan nomor WhatsApp Indonesia yang valid, misalnya 081234567890.",
    );
  }
  return `+62${local}`;
}

export function getLocalTodayIso(now = new Date()): string {
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}
