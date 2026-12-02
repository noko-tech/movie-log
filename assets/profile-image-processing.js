// Standalone, local-only processing. This module does not upload or persist data.
export const IMAGE_LIMITS = Object.freeze({
  inputBytes: 2 * 1024 * 1024,
  outputBytes: 2 * 1024 * 1024,
  longEdge: 512,
  // Check compressed-file dimensions before asking the browser to decode it.
  pixels: 40_000_000,
  dimension: 16_384,
  timeoutMs: 10_000,
});

const messages = Object.freeze({
  INVALID_FILE: "画像ファイルを選択してください。",
  EMPTY_FILE: "空のファイルは使用できません。",
  TOO_LARGE: "画像は2MiB（2,097,152バイト）以下にしてください。",
  UNSUPPORTED_FORMAT: "JPG・PNG・WebPの静止画を選択してください。",
  HEIC_UNSUPPORTED: "HEIC・HEIFは直接使用できません。JPGまたはPNGに変換してから選択してください。",
  FORMAT_MISMATCH: "画像の拡張子・種類・内容が一致しません。元の画像を書き出し直してください。",
  BROKEN_IMAGE: "画像を読み込めませんでした。別の画像を選択してください。",
  ANIMATED_IMAGE: "アニメーション画像は使用できません。静止画を選択してください。",
  DIMENSIONS_TOO_LARGE: "画像の縦横サイズが大きすぎます。あらかじめ小さくしてから選択してください。",
  TIMEOUT: "画像処理に時間がかかっています。小さい画像でお試しください。",
  CANCELLED: "画像の選択を取り消しました。",
  INVALID_ADJUSTMENT: "画像の表示範囲を調整し直してください。",
  IMAGE_NOT_READY: "画像を選択してから調整してください。",
  PROCESSING_FAILED: "画像を処理できませんでした。別の画像を選択してください。",
});

export class ProfileImageError extends Error {
  constructor(code) {
    super(messages[code] || messages.PROCESSING_FAILED);
    this.name = "ProfileImageError";
    this.code = Object.hasOwn(messages, code) ? code : "PROCESSING_FAILED";
  }
}

const fail = code => { throw new ProfileImageError(code); };
const checkAbort = signal => { if (signal?.aborted) fail("CANCELLED"); };
const ascii = (bytes, offset, length) =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function checkDimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1)
    fail("BROKEN_IMAGE");
  if (width > IMAGE_LIMITS.dimension || height > IMAGE_LIMITS.dimension || width * height > IMAGE_LIMITS.pixels)
    fail("DIMENSIONS_TOO_LARGE");
}

function pngDimensions(bytes) {
  const data = view(bytes);
  if (bytes.length < 33 || data.getUint32(8) !== 13 || ascii(bytes, 12, 4) !== "IHDR")
    fail("BROKEN_IMAGE");
  const size = { width: data.getUint32(16), height: data.getUint32(20) };
  let offset = 8, imageData = false;
  const compressionHeader = [];
  while (offset + 12 <= bytes.length) {
    const length = data.getUint32(offset), type = ascii(bytes, offset + 4, 4);
    const end = offset + 12 + length;
    if (end > bytes.length) fail("BROKEN_IMAGE");
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== data.getUint32(end - 4))
      fail("BROKEN_IMAGE");
    if (type === "acTL") fail("ANIMATED_IMAGE");
    if (type === "IDAT") {
      imageData = true;
      for (let p = offset + 8; p < end - 4 && compressionHeader.length < 2; p++)
        compressionHeader.push(bytes[p]);
    }
    if (type === "IEND") {
      if (length !== 0 || end !== bytes.length || !imageData) fail("BROKEN_IMAGE");
      const [cmf, flg] = compressionHeader;
      if (compressionHeader.length < 2 || (cmf & 15) !== 8 || (cmf >> 4) > 7 ||
        ((cmf << 8) | flg) % 31 !== 0 || (flg & 32)) fail("BROKEN_IMAGE");
      return size;
    }
    offset = end;
  }
  fail("BROKEN_IMAGE");
}

function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9)
    fail("BROKEN_IMAGE");
  const data = view(bytes);
  const frames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xff) fail("BROKEN_IMAGE");
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > bytes.length) fail("BROKEN_IMAGE");
    if (frames.has(marker)) {
      if (length < 8) fail("BROKEN_IMAGE");
      return { width: data.getUint16(offset + 5), height: data.getUint16(offset + 3) };
    }
    offset += length;
  }
  fail("BROKEN_IMAGE");
}

function webpDimensions(bytes) {
  const data = view(bytes);
  if (bytes.length < 20 || data.getUint32(4, true) + 8 !== bytes.length) fail("BROKEN_IMAGE");
  let offset = 12, size, imageData = false;
  while (offset + 8 <= bytes.length) {
    const type = ascii(bytes, offset, 4), length = data.getUint32(offset + 4, true);
    const p = offset + 8, end = p + length + (length % 2);
    if (end > bytes.length) fail("BROKEN_IMAGE");
    if (type === "ANIM" || type === "ANMF") fail("ANIMATED_IMAGE");
    if (type === "VP8X") {
      if (length !== 10) fail("BROKEN_IMAGE");
      if (bytes[p] & 2) fail("ANIMATED_IMAGE");
      const u24 = n => bytes[n] | (bytes[n + 1] << 8) | (bytes[n + 2] << 16);
      size = { width: 1 + u24(p + 4), height: 1 + u24(p + 7) };
    } else if (type === "VP8 ") {
      if (length < 10 || ascii(bytes, p + 3, 3) !== "\x9d\x01\x2a") fail("BROKEN_IMAGE");
      imageData = true;
      size ||= { width: data.getUint16(p + 6, true) & 0x3fff, height: data.getUint16(p + 8, true) & 0x3fff };
    } else if (type === "VP8L") {
      if (length < 5 || bytes[p] !== 0x2f) fail("BROKEN_IMAGE");
      imageData = true;
      size ||= { width: 1 + (bytes[p + 1] | ((bytes[p + 2] & 0x3f) << 8)),
        height: 1 + ((bytes[p + 2] >> 6) | (bytes[p + 3] << 2) | ((bytes[p + 4] & 0xf) << 10)) };
    }
    offset = end;
  }
  if (offset !== bytes.length || !imageData || !size) fail("BROKEN_IMAGE");
  return size;
}

function isHeif(bytes) {
  if (ascii(bytes, 4, 4) !== "ftyp") return false;
  const end = Math.min(bytes.length, view(bytes).getUint32(0), 128);
  const brands = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]);
  for (let offset = 8; offset + 4 <= end; offset += 4) {
    if (offset !== 12 && brands.has(ascii(bytes, offset, 4))) return true;
  }
  return false;
}

export async function inspectImageFile(file, { signal } = {}) {
  checkAbort(signal);
  if (!(file instanceof Blob) || typeof file.name !== "string") fail("INVALID_FILE");
  if (file.size === 0) fail("EMPTY_FILE");
  if (file.size > IMAGE_LIMITS.inputBytes) fail("TOO_LARGE");
  const bytes = new Uint8Array(await file.arrayBuffer());
  checkAbort(signal);
  const extension = file.name.split(".").at(-1).toLowerCase();
  const mime = file.type.toLowerCase();
  if (["heic", "heif"].includes(extension) || /^image\/hei[cf](?:-sequence)?$/.test(mime) || isHeif(bytes))
    fail("HEIC_UNSUPPORTED");
  const extensions = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
  if (!Object.hasOwn(extensions, extension)) fail("UNSUPPORTED_FORMAT");
  let type, dimensions;
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)) {
    type = "image/png"; dimensions = pngDimensions(bytes);
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    type = "image/jpeg"; dimensions = jpegDimensions(bytes);
  } else if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    type = "image/webp"; dimensions = webpDimensions(bytes);
  } else fail("BROKEN_IMAGE");
  if (type !== extensions[extension] || (mime && mime !== type)) fail("FORMAT_MISMATCH");
  checkDimensions(dimensions.width, dimensions.height);
  return { type, ...dimensions };
}

function loadImage(image, url, signal) {
  return new Promise((resolve, reject) => {
    let timer, settled = false;
    const finish = code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      image.onload = image.onerror = null;
      if (code) reject(new ProfileImageError(code)); else resolve();
    };
    const aborted = () => finish("CANCELLED");
    image.onload = async () => {
      try { await image.decode(); finish(); }
      catch (_) { finish("BROKEN_IMAGE"); }
    };
    image.onerror = () => finish("BROKEN_IMAGE");
    signal?.addEventListener("abort", aborted, { once: true });
    timer = setTimeout(() => finish("TIMEOUT"), IMAGE_LIMITS.timeoutMs);
    if (signal?.aborted) { aborted(); return; }
    image.src = url;
  });
}

function encodePng(canvas, signal) {
  return new Promise((resolve, reject) => {
    let timer, settled = false;
    const finish = (code, blob) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      if (code) reject(new ProfileImageError(code)); else resolve(blob);
    };
    const aborted = () => finish("CANCELLED");
    signal?.addEventListener("abort", aborted, { once: true });
    timer = setTimeout(() => finish("TIMEOUT"), IMAGE_LIMITS.timeoutMs);
    if (signal?.aborted) { aborted(); return; }
    try {
      canvas.toBlob(blob => finish(blob ? null : "PROCESSING_FAILED", blob), "image/png");
    } catch (_) { finish("PROCESSING_FAILED"); }
  });
}

async function removePngMetadata(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer()), data = view(bytes);
  // Canvas serializers differ: WebKit can add text metadata of its own.
  // Keep image/alpha and color interpretation, discard EXIF, text and time.
  const keep = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND", "sRGB", "gAMA", "cHRM", "iCCP", "sBIT"]);
  const parts = [bytes.subarray(0, 8)];
  let offset = 8;
  pngDimensions(bytes); // Check structure, CRCs and compression header first.
  while (offset + 12 <= bytes.length) {
    const end = offset + 12 + data.getUint32(offset);
    if (keep.has(ascii(bytes, offset + 4, 4))) parts.push(bytes.subarray(offset, end));
    offset = end;
  }
  return new Blob(parts, { type: "image/png" });
}

// Keep a validated full-resolution source until cropping is finished. The
// caller must dispose it on replacement, reset or leaving the page.
export async function openProfileImage(file, { signal } = {}) {
  let url, image;
  const dispose = () => {
    if (image) { image.onload = image.onerror = null; image.removeAttribute("src"); }
    if (url) { URL.revokeObjectURL(url); url = null; }
  };
  try {
    const info = await inspectImageFile(file, { signal });
    checkAbort(signal);
    image = new Image();
    url = URL.createObjectURL(file);
    await loadImage(image, url, signal);
    checkAbort(signal);
    // Modern browsers apply JPEG EXIF orientation when decoding <img>.
    const originalWidth = image.naturalWidth, originalHeight = image.naturalHeight;
    checkDimensions(originalWidth, originalHeight);
    if (!((originalWidth === info.width && originalHeight === info.height) ||
      (originalWidth === info.height && originalHeight === info.width))) fail("BROKEN_IMAGE");
    return { image, url, width: originalWidth, height: originalHeight, sourceType: info.type, dispose };
  } catch (error) {
    dispose();
    if (error instanceof ProfileImageError) throw error;
    throw new ProfileImageError(signal?.aborted ? "CANCELLED" : "PROCESSING_FAILED");
  }
}

async function serializeProfileCanvas(canvas, signal) {
  const encoded = await encodePng(canvas, signal);
  checkAbort(signal);
  if (encoded.type !== "image/png" || encoded.size === 0 || encoded.size > IMAGE_LIMITS.outputBytes)
    fail("PROCESSING_FAILED");
  const blob = await removePngMetadata(encoded);
  checkAbort(signal);
  if (blob.type !== "image/png" || blob.size === 0 || blob.size > IMAGE_LIMITS.outputBytes)
    fail("PROCESSING_FAILED");
  return blob;
}

function profileContext(canvas) {
  const context = canvas.getContext("2d");
  if (!context) fail("PROCESSING_FAILED");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  return context;
}

export async function processProfileImage(file, { signal } = {}) {
  let source, canvas;
  try {
    source = await openProfileImage(file, { signal });
    const originalWidth = source.width, originalHeight = source.height;
    const scale = Math.min(1, IMAGE_LIMITS.longEdge / Math.max(originalWidth, originalHeight));
    const width = Math.max(1, Math.round(originalWidth * scale));
    const height = Math.max(1, Math.round(originalHeight * scale));
    canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    // Keep alpha; no white fill, crop, stretch, filename or original metadata.
    profileContext(canvas).drawImage(source.image, 0, 0, width, height);
    const blob = await serializeProfileCanvas(canvas, signal);
    return { blob, width, height, originalWidth, originalHeight, sourceType: source.sourceType };
  } catch (error) {
    if (error instanceof ProfileImageError) throw error;
    // Do not expose filenames, raw decoder errors or file contents.
    throw new ProfileImageError(signal?.aborted ? "CANCELLED" : "PROCESSING_FAILED");
  } finally {
    source?.dispose();
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}

export const CROP_LIMITS = Object.freeze({ minZoom: 1, maxZoom: 4, outputSize: 512 });
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function normalizeCrop(crop) {
  if (!crop || ![crop.zoom, crop.centerX, crop.centerY].every(Number.isFinite))
    fail("INVALID_ADJUSTMENT");
  checkDimensions(crop.width, crop.height);
  const zoom = clamp(crop.zoom, CROP_LIMITS.minZoom, CROP_LIMITS.maxZoom);
  const size = Math.min(crop.width, crop.height) / zoom;
  return { width: crop.width, height: crop.height, zoom,
    centerX: clamp(crop.centerX, size / 2, crop.width - size / 2),
    centerY: clamp(crop.centerY, size / 2, crop.height - size / 2) };
}

export function createCrop(width, height) {
  return normalizeCrop({ width, height, zoom: 1, centerX: width / 2, centerY: height / 2 });
}

export function setCropZoom(crop, zoom) {
  return normalizeCrop({ ...normalizeCrop(crop), zoom });
}

// Deltas are fractions of the square preview's width, independent of its CSS
// size/DPR. Moving right/down moves the image, so the source center moves back.
export function panCrop(crop, deltaX, deltaY) {
  if (![deltaX, deltaY].every(Number.isFinite)) fail("INVALID_ADJUSTMENT");
  const current = normalizeCrop(crop), size = Math.min(current.width, current.height) / current.zoom;
  return normalizeCrop({ ...current, centerX: current.centerX - deltaX * size,
    centerY: current.centerY - deltaY * size });
}

export function resetCrop(crop) {
  const current = normalizeCrop(crop);
  return createCrop(current.width, current.height);
}

// This is the shared source rectangle for both the CSS preview and PNG export.
export function getCropRect(crop) {
  const current = normalizeCrop(crop), size = Math.min(current.width, current.height) / current.zoom;
  return { x: clamp(current.centerX - size / 2, 0, current.width - size),
    y: clamp(current.centerY - size / 2, 0, current.height - size), size };
}

export async function cropProfileImage(source, crop, { signal } = {}) {
  let canvas;
  try {
    checkAbort(signal);
    const rect = getCropRect(crop);
    if (!source?.image || source.width !== crop.width || source.height !== crop.height ||
      source.image.naturalWidth !== crop.width || source.image.naturalHeight !== crop.height)
      fail("IMAGE_NOT_READY");
    canvas = document.createElement("canvas");
    canvas.width = canvas.height = CROP_LIMITS.outputSize;
    profileContext(canvas).drawImage(source.image, rect.x, rect.y, rect.size, rect.size,
      0, 0, CROP_LIMITS.outputSize, CROP_LIMITS.outputSize);
    const blob = await serializeProfileCanvas(canvas, signal);
    return { blob, width: CROP_LIMITS.outputSize, height: CROP_LIMITS.outputSize };
  } catch (error) {
    if (error instanceof ProfileImageError) throw error;
    throw new ProfileImageError(signal?.aborted ? "CANCELLED" : "PROCESSING_FAILED");
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}
