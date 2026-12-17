/** Shared by the composer and the server before a request is admitted. */
export const MAX_IMAGE_BYTES = 8_000_000;
export const MAX_IMAGES = 8;
export const UPLOAD_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export function imageUploadError(files: Pick<File, "type" | "size">[]): string | undefined {
  if (files.length > MAX_IMAGES) return "每条消息最多附 8 张图片";
  if (files.some(file => !UPLOAD_TYPES.includes(file.type))) return "请选择 PNG、JPEG、WebP 或 GIF 图片";
  if (files.some(file => !file.size)) return "图片文件为空";
  if (files.reduce((size, file) => size + file.size, 0) > MAX_IMAGE_BYTES) return "每条消息的图片合计最多 8 MB";
}
