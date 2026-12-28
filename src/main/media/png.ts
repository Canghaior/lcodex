import { crc32, deflateSync, inflateSync } from "node:zlib";
import { MAX_PNG } from "../../shared/media.js";

function check(value: unknown): asserts value {
  if (!value) throw Error("MEDIA_PNG_INVALID");
}
function chunk(name: string, data: Buffer) {
  const result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length);
  result.write(name, 4, "ascii");
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}

// The renderer rasterizes the user's crop first. At the IPC / API boundaries
// accept only bounded, non-interlaced RGB(A) pixels without animation or metadata.
export function cleanPng(encoded: string, generated = false) {
  check(typeof encoded === "string" && encoded.length <= MAX_PNG * 4 / 3);
  const source = Buffer.from(encoded, "base64");
  check(source.toString("base64") === encoded && source.length >= 57 &&
    source.subarray(0, 8).toString("hex") === "89504e470d0a1a0a");
  let offset = 8, ended = false;
  const parts: Buffer[] = [];
  let header: Buffer | undefined;
  for (let count = 0; offset < source.length; count++) {
    check(!ended && count < 2048 && offset + 12 <= source.length);
    const length = source.readUInt32BE(offset), end = offset + 8 + length;
    check(end + 4 <= source.length && crc32(source.subarray(offset + 4, end)) === source.readUInt32BE(end));
    const name = source.toString("latin1", offset + 4, offset + 8);
    const data = source.subarray(offset + 8, end);
    if (!header) {
      check(name === "IHDR" && length === 13 && data[8] === 8 && (data[9] === 2 || data[9] === 6) &&
        data[10] === 0 && data[11] === 0 && data[12] === 0);
      header = data;
    } else if (name === "IDAT") parts.push(data);
    else if (name === "IEND") { check(!length); ended = true; }
    else check(/^[a-z][a-zA-Z]{3}$/.test(name) && !["acTL", "fcTL", "fdAT", "tRNS"].includes(name));
    offset = end + 4;
  }
  check(ended && header && parts.length);
  const width = header.readUInt32BE(0), height = header.readUInt32BE(4);
  check(width && height && width <= 2048 && height <= 2048 && (!generated || width === 1024 && height === 1024));
  const stride = 1 + width * (header[9] === 6 ? 4 : 3);
  let pixels: Buffer;
  try { pixels = inflateSync(Buffer.concat(parts), { maxOutputLength: stride * height }); }
  catch { throw Error("MEDIA_PNG_INVALID"); }
  check(pixels.length === stride * height);
  for (let i = 0; i < pixels.length; i += stride) check(pixels[i]! <= 4);
  const bytes = Buffer.concat([source.subarray(0, 8), chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 3 })), chunk("IEND", Buffer.alloc(0))]);
  check(bytes.length <= MAX_PNG);
  return { width, height, bytes };
}
