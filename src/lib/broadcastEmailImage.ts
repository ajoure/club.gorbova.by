export const BROADCAST_EMAIL_IMAGE_BUCKET = "broadcast-email-images";
export const BROADCAST_EMAIL_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const BROADCAST_EMAIL_IMAGE_ACCEPT = ".png,.jpg,.jpeg,.gif,.webp,image/png,image/jpeg,image/gif,image/webp";

/** Durable anonymous image URL; never a public-bucket or expiring signed URL. */
export function broadcastEmailImageUrl(path: string, apiBase: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/.test(path)) {
    throw new Error("Недопустимый путь картинки.");
  }
  let base: URL;
  try { base = new URL(apiBase); }
  catch { throw new Error("Недоступен адрес хранилища."); }
  if (base.protocol !== "https:" || base.username || base.password) throw new Error("Недоступен адрес хранилища.");
  const url = new URL("/functions/v1/broadcast-email-image", base.origin);
  url.searchParams.set("image", path);
  return url.href;
}

const formats = {
  "image/png": { extensions: ["png"], extension: "png" },
  "image/jpeg": { extensions: ["jpg", "jpeg"], extension: "jpg" },
  "image/gif": { extensions: ["gif"], extension: "gif" },
  "image/webp": { extensions: ["webp"], extension: "webp" },
} as const;

/** Never trust the filename or browser-provided MIME alone. SVG is deliberately excluded. */
export async function validateBroadcastEmailImage(file: File): Promise<{ contentType: string; extension: string }> {
  if (!file.size || file.size > BROADCAST_EMAIL_IMAGE_MAX_BYTES) {
    throw new Error("Выберите непустую картинку размером до 5 МБ.");
  }
  const format = formats[file.type as keyof typeof formats];
  const extension = file.name.split(".").pop()?.toLowerCase();
  if (!format || !extension || !(format.extensions as readonly string[]).includes(extension)) {
    throw new Error("Допустимы только PNG, JPG, GIF и WebP. Тип файла должен соответствовать расширению.");
  }
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const startsWith = (...signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  const matches = file.type === "image/png" ? startsWith(137, 80, 78, 71, 13, 10, 26, 10)
    : file.type === "image/jpeg" ? startsWith(255, 216, 255)
    : file.type === "image/gif" ? ["GIF87a", "GIF89a"].includes(ascii(0, 6))
    : ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  if (!matches) throw new Error("Содержимое файла не соответствует формату картинки.");
  return { contentType: file.type, extension: format.extension };
}

/** Decode locally as well, so corrupt files do not become unusable email links. */
export async function decodeBroadcastEmailImage(file: File): Promise<void> {
  const url = URL.createObjectURL(file);
  try {
    await new Promise<void>((resolve, reject) => {
      const image = new Image();
      image.onload = () => image.naturalWidth && image.naturalHeight
        ? resolve() : reject(new Error("Не удалось прочитать картинку."));
      image.onerror = () => reject(new Error("Картинка повреждена или её формат не поддерживается."));
      image.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
