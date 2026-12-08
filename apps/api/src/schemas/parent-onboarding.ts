import { z } from "zod";

export function stripInvisible(value: string): string {
  return value
    .replace(/\u00A0/g, " ")
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
}

export function cleanNisnInput(value: string): string {
  return stripInvisible(value).trim().replace(/[\s.-]/g, "");
}

export function cleanFullNameInput(value: string): string {
  return stripInvisible(value).normalize("NFKC").trim().replace(/\s+/g, " ");
}

export function normalizeGuardianName(value: string): string {
  return cleanFullNameInput(value).toLowerCase();
}

export function normalizeWhatsApp(value: string): string {
  const cleaned = stripInvisible(value).trim().replace(/[\s().-]/g, "");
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

const phone = z
  .string()
  .max(60, "Nomor WhatsApp terlalu panjang.")
  .transform((value, ctx) => {
    try {
      return normalizeWhatsApp(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });

const maxServerIsoDate = () =>
  new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);

export const parentEnrollmentSchema = z
  .object({
    token: z
      .string()
      .trim()
      .regex(
        /^[a-f0-9]{64}$/,
        "Sesi Kode QR pendaftaran tidak valid. Silakan pindai ulang QR Portal Orang Tua dari sekolah.",
      ),
    nisn: z
      .string()
      .transform(cleanNisnInput)
      .pipe(
        z
          .string()
          .regex(
            /^\d{4,20}$/,
            "NISN anak harus berupa 4 hingga 20 digit angka.",
          ),
      ),
    date_of_birth: z.iso
      .date("Tanggal lahir anak wajib diisi dengan format tanggal yang benar.")
      .refine(
        (val) => val <= maxServerIsoDate(),
        "Tanggal lahir anak tidak boleh berada di masa depan.",
      ),
    full_name: z
      .string()
      .transform(cleanFullNameInput)
      .pipe(
        z
          .string()
          .min(3, "Nama lengkap orang tua/wali minimal 3 karakter.")
          .max(200, "Nama lengkap orang tua/wali maksimal 200 karakter."),
      ),
    phone,
  })
  .strict();

export const parentRecoverySchema = z
  .object({
    token: z
      .string()
      .trim()
      .regex(
        /^[a-f0-9]{64}$/,
        "Kode QR pemulihan tidak valid. Minta QR baru kepada admin sekolah.",
      ),
  })
  .strict();
