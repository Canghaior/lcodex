import { nativeImage, safeStorage } from "electron";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { privatePath } from "../../../validation/private-files.js";
import { cleanPng } from "./png.js";
import type { Chat } from "../../shared/contracts.js";
import type { MediaRun } from "../../shared/media.js";
import { prepareMedia } from "./request.js";
import { analyzePixels } from "../../shared/measure.js";

export function prepareDesktopMedia(command: MediaRun) {
  const run=prepareMedia(command);
  if (command.provider !== "deepseek" || !run.source || (command.mode !== "code" &&
    !/色值|配色|间距|尺寸|像素|测量|palette|spacing|dimensions|pixels?|hex code/i.test(command.prompt))) return run;
  const {bytes,width,height}=run.source;
  const bitmap=nativeImage.createFromBuffer(bytes).toBitmap();
  const measurements=analyzePixels(bitmap,width,height)?.text;
  return measurements ? { ...run, measurements } : run;
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function location(root: string, chat: string, id: string) {
  if (![chat, id].every(value => /^[a-f0-9-]{36}$/.test(value))) throw Error("MEDIA_UNAVAILABLE");
  return privatePath(root, "chats/" + chat + "." + id + ".png.bin");
}
export function savePicture(root: string, chat: string, id: string, bytes: Buffer) {
  const encrypted = safeStorage.encryptString(JSON.stringify({ chat, id, png: bytes.toString("base64") }));
  writeFileSync(location(root, chat, id), encrypted, { flag: "wx", mode: 0o600 });
  return hash(bytes);
}
export function loadPicture(root: string, chat: Chat, id: string) {
  const media = chat.messages.find(item => item.id === id && item.role === "assistant")?.media;
  if (!media?.digest || !safeStorage.isEncryptionAvailable()) throw Error("MEDIA_UNAVAILABLE");
  const file = location(root, chat.id, id);
  if (lstatSync(file).size > 20 * 1024 * 1024) throw Error("MEDIA_UNAVAILABLE");
  const record = JSON.parse(safeStorage.decryptString(readFileSync(file)));
  if (record.chat !== chat.id || record.id !== id || typeof record.png !== "string") throw Error("MEDIA_UNAVAILABLE");
  const bytes = Buffer.from(record.png, "base64");
  if (hash(bytes) !== media.digest) throw Error("MEDIA_UNAVAILABLE");
  cleanPng(record.png, true);
  return bytes;
}

// Only accept a new ordinary output selected through the native Save dialog.
// Atomic exclusive creation protects existing files and refuses hard links.
export function exportPicture(file: string, bytes: Buffer, excluded: string[]) {
  exportNewFile(file,bytes,excluded,".png");
}
export function exportClip(file:string,bytes:Uint8Array,excluded:string[]) {
  exportNewFile(file,bytes,excluded,".webm");
}
function exportNewFile(file:string,bytes:Uint8Array,excluded:string[],extension:string) {
  if (!/^[a-z]:\\/i.test(file) || file.slice(2).includes(":") || path.extname(file).toLowerCase()!==extension ||
    /^(?:con|aux|prn|nul|com\d|lpt\d)\./i.test(path.basename(file))) throw Error("MEDIA_EXPORT_LOCATION");
  const dir = path.dirname(file), native = realpathSync.native(dir);
  if (native.toLowerCase() !== dir.toLowerCase()) throw Error("MEDIA_EXPORT_LOCATION");
  for (let current = dir; ; current = path.dirname(current)) {
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error("MEDIA_EXPORT_LOCATION");
    if (current === path.dirname(current)) break;
  }
  for (const root of excluded) {
    const relative = path.relative(root, file);
    if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep)) throw Error("MEDIA_EXPORT_LOCATION");
  }
  try { writeFileSync(file, bytes, { flag: "wx" }); }
  catch { throw Error("MEDIA_EXPORT_FAILED"); }
}
