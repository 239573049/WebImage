import { imageExtensionForMime, imageExtensionFromUrl, sniffBase64ImageMime } from "@/lib/image-format";
import type { StoredImage, StoredReferenceImage } from "@/store/image-conversations";

/** 图片数据的解码、下载与格式化（浏览器侧）。 */

/** 优先用原生 Uint8Array.fromBase64（不经过中间字符串，快一个数量级），不支持时回退到 atob */
function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const native = (Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (typeof native === "function") {
    try {
      return native.call(Uint8Array, base64);
    } catch {
      // 极少数格式不被原生实现接受时，退回到更宽松的 atob
    }
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// blob: URL 缓存，避免把几 MB 的 base64 直接塞进 DOM
const blobUrlCache = new Map<string, string>();

export function getStoredImageSrc(image: StoredImage) {
  if (!image.b64_json) {
    return image.url || "";
  }
  let url = blobUrlCache.get(image.b64_json);
  if (!url) {
    url = URL.createObjectURL(
      new Blob([base64ToBytes(image.b64_json)], { type: sniffBase64ImageMime(image.b64_json) }),
    );
    blobUrlCache.set(image.b64_json, url);
  }
  return url;
}

// 加载完成后记下的自然尺寸。放在模块级：切换版本或打开灯箱时能直接取到
const naturalSizes = new Map<string, [number, number]>();

export const getNaturalSize = (imageId: string) => naturalSizes.get(imageId);
export const rememberNaturalSize = (imageId: string, size: [number, number]) => void naturalSizes.set(imageId, size);

export function formatDimensions(size: [number, number] | undefined | null) {
  return size ? `${size[0]} × ${size[1]}` : "";
}

export function formatDuration(ms: number) {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** 只靠长度和末尾填充位估算字节数，不复制这个几 MB 的字符串 */
export function formatBase64Size(base64: string | undefined) {
  if (!base64) return "";
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const bytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

export type LightboxItem = {
  id: string;
  src: string;
  sizeLabel?: string;
  dimensions?: string;
  fileExtension?: string;
};

/** src 用惰性 getter：只有真正翻到这一张才解码，点开一张不会把整版（可能上百张）全部解码 */
export function toLightboxItem(image: StoredImage): LightboxItem {
  return {
    id: image.id,
    get src() {
      return getStoredImageSrc(image);
    },
    sizeLabel: formatBase64Size(image.b64_json) || undefined,
    dimensions: formatDimensions(getNaturalSize(image.id)) || undefined,
    fileExtension: image.b64_json
      ? imageExtensionForMime(sniffBase64ImageMime(image.b64_json))
      : imageExtensionFromUrl(image.url),
  };
}

async function readImageBlob(image: StoredImage) {
  if (image.b64_json) {
    return new Blob([base64ToBytes(image.b64_json)], { type: sniffBase64ImageMime(image.b64_json) });
  }
  const response = await fetch(image.url || "");
  if (!response.ok) {
    throw new Error(`读取图片失败 (${response.status})`);
  }
  return response.blob();
}

export async function downloadStoredImage(image: StoredImage, name: string) {
  let blob: Blob;
  try {
    blob = await readImageBlob(image);
  } catch (error) {
    // 跨域存储不允许 fetch 时，退回到新窗口打开，由用户自行保存
    if (image.url) {
      window.open(image.url, "_blank", "noopener,noreferrer");
      return;
    }
    throw error;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name}.${imageExtensionForMime(blob.type, imageExtensionFromUrl(image.url))}`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取参考图失败"));
    reader.readAsDataURL(file);
  });
}

export async function fileToReference(file: File): Promise<StoredReferenceImage> {
  return { name: file.name, type: file.type || "image/png", dataUrl: await readFileAsDataUrl(file) };
}

export function referenceToFile(image: StoredReferenceImage, fallbackName: string) {
  const [header, content] = image.dataUrl.split(",", 2);
  const type = image.type || header.match(/data:(.*?);base64/)?.[1] || "image/png";
  return new File([base64ToBytes(content || "")], image.name || fallbackName, { type });
}

export async function storedImageToReference(image: StoredImage): Promise<StoredReferenceImage> {
  const blob = await readImageBlob(image);
  const type = blob.type || "image/png";
  return fileToReference(new File([blob], `result-${Date.now()}.${imageExtensionForMime(type)}`, { type }));
}

const imageFileNamePattern = /\.(avif|bmp|gif|heic|heif|ico|jpe?g|png|svg|tiff?|webp)$/i;

export function pickImageFiles(files: Iterable<File>) {
  return Array.from(files).filter(
    (file) => file.type.startsWith("image/") || (!file.type && imageFileNamePattern.test(file.name)),
  );
}
