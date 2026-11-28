import { createHash } from "node:crypto";
import type { ReviewHunkPlan } from "../src/shared/contracts.js";

export const REVIEW_HUNK_VERSION = 1;

const maxBytes = 1024 * 1024;
const maxLines = 4096;
const maxCells = 1_000_000;
const maxHunks = 128;
const maxSnippetBytes = 8192;
const maxPreviewBytes = 128 * 1024;
const sha = /^[a-f0-9]{64}$/;
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
function unavailable(): never { throw new Error("REVIEW_HUNKS_UNAVAILABLE"); }
function changed(): never { throw new Error("REVIEW_HUNKS_CHANGED"); }

type Line = { start: number; end: number; token: number };
type Group = { beforeFrom: number; beforeTo: number; afterFrom: number; afterTo: number };
type BoundGroup = Group & { beforeByteFrom: number; beforeByteTo: number; afterByteFrom: number; afterByteTo: number };

function validateBytes(value: unknown): asserts value is Buffer {
  if (!Buffer.isBuffer(value) || value.length > maxBytes || value.includes(0)) unavailable();
  try { new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value); }
  catch { unavailable(); }
}

// Every token contains its exact terminator (CRLF, LF, or bare CR). A final
// terminator does not invent an empty trailing line. BOM bytes remain content.
function lines(bytes: Buffer, tokens: Map<string, number>): Line[] {
  const result: Line[] = [];
  let start = 0;
  const add = (end: number) => {
    if (result.length >= maxLines) unavailable();
    const text = bytes.subarray(start, end).toString("utf8");
    let token = tokens.get(text);
    if (token === undefined) { token = tokens.size; tokens.set(text, token); }
    result.push({ start, end, token }); start = end;
  };
  for (let cursor = 0; cursor < bytes.length; cursor++) {
    const byte = bytes[cursor];
    if (byte === 13) {
      if (bytes[cursor + 1] === 10) cursor++;
      add(cursor + 1);
    } else if (byte === 10) add(cursor + 1);
  }
  if (start < bytes.length) add(bytes.length);
  return result;
}

function diff(before: Line[], after: Line[]): Group[] {
  let prefix = 0, beforeEnd = before.length, afterEnd = after.length;
  while (prefix < beforeEnd && prefix < afterEnd && before[prefix]!.token === after[prefix]!.token) prefix++;
  while (beforeEnd > prefix && afterEnd > prefix && before[beforeEnd - 1]!.token === after[afterEnd - 1]!.token) { beforeEnd--; afterEnd--; }
  const beforeCount = beforeEnd - prefix, afterCount = afterEnd - prefix, columns = afterCount + 1;
  const cells = (beforeCount + 1) * columns;
  if (cells > maxCells) unavailable();
  const table = new Uint32Array(cells);
  for (let i = beforeCount - 1; i >= 0; i--) for (let j = afterCount - 1; j >= 0; j--) {
    table[i * columns + j] = before[prefix + i]!.token === after[prefix + j]!.token
      ? 1 + table[(i + 1) * columns + j + 1]!
      : Math.max(table[(i + 1) * columns + j]!, table[i * columns + j + 1]!);
  }
  const groups: Group[] = [];
  let i = 0, j = 0, active: Group | undefined;
  const finish = () => {
    if (!active) return;
    active.beforeTo = prefix + i; active.afterTo = prefix + j;
    groups.push(active); active = undefined;
    if (groups.length > maxHunks) unavailable();
  };
  while (i < beforeCount || j < afterCount) {
    if (i < beforeCount && j < afterCount && before[prefix + i]!.token === after[prefix + j]!.token) {
      finish(); i++; j++; continue;
    }
    active ??= { beforeFrom: prefix + i, beforeTo: prefix + i, afterFrom: prefix + j, afterTo: prefix + j };
    // A fixed deletion-first tie break makes repeated-line plans reproducible.
    if (j === afterCount || i < beforeCount && table[(i + 1) * columns + j]! >= table[i * columns + j + 1]!) i++;
    else j++;
  }
  finish();
  return groups;
}

export function planReviewHunks(reviewId: string, relative: string, before: Buffer, after: Buffer): {
  view: ReviewHunkPlan;
  choose: (planId: string, ids: readonly string[]) => { contents: Buffer; selectedIds: string[] };
} {
  if (typeof reviewId !== "string" || !sha.test(reviewId) || typeof relative !== "string" || !relative || relative.length >= 512 ||
    relative.split("/").some(part => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part))) unavailable();
  validateBytes(before); validateBytes(after);
  // The caller can mutate its buffers or the public DTO after planning without
  // changing the private byte ranges or contents this selector is authorized for.
  const original = Buffer.from(before), candidate = Buffer.from(after);
  if (original.equals(candidate)) unavailable();
  const tokens = new Map<string, number>(), oldLines = lines(original, tokens), newLines = lines(candidate, tokens);
  const offset = (entries: Line[], index: number, size: number) => index === entries.length ? size : entries[index]!.start;
  const groups: BoundGroup[] = diff(oldLines, newLines).map(group => ({ ...group,
    beforeByteFrom: offset(oldLines, group.beforeFrom, original.length), beforeByteTo: offset(oldLines, group.beforeTo, original.length),
    afterByteFrom: offset(newLines, group.afterFrom, candidate.length), afterByteTo: offset(newLines, group.afterTo, candidate.length),
  }));
  if (!groups.length) unavailable();
  let previewBytes = 0;
  for (const group of groups) {
    const oldSize = group.beforeByteTo - group.beforeByteFrom, newSize = group.afterByteTo - group.afterByteFrom;
    previewBytes += oldSize + newSize;
    // Do not silently omit changed text from a selectable hunk's preview.
    if (oldSize > maxSnippetBytes || newSize > maxSnippetBytes || previewBytes > maxPreviewBytes) unavailable();
  }
  const planId = digest(JSON.stringify({ version: REVIEW_HUNK_VERSION, reviewId, relative,
    before: digest(original), after: digest(candidate), ranges: groups }));
  const ids = groups.map((group, index) => digest(JSON.stringify({ version: REVIEW_HUNK_VERSION, planId, index, ...group })));
  const view: ReviewHunkPlan = { reviewId, relative, planId, hunks: groups.map((group, index) => ({ id: ids[index]!,
    beforeStart: group.beforeFrom + 1, beforeLines: group.beforeTo - group.beforeFrom,
    afterStart: group.afterFrom + 1, afterLines: group.afterTo - group.afterFrom,
    beforePreview: original.subarray(group.beforeByteFrom, group.beforeByteTo).toString("utf8"),
    afterPreview: candidate.subarray(group.afterByteFrom, group.afterByteTo).toString("utf8"),
  })) };
  return { view, choose(requestedPlanId, selected) {
    if (requestedPlanId !== planId || !Array.isArray(selected) || selected.length === 0 || selected.length > maxHunks ||
      new Set(selected).size !== selected.length) changed();
    for (const id of selected) if (typeof id !== "string" || !ids.includes(id)) changed();
    const picked = new Set(selected), selectedIds: string[] = [], parts: Buffer[] = [];
    let cursor = 0, size = original.length;
    for (let index = 0; index < groups.length; index++) {
      if (!picked.has(ids[index]!)) continue;
      const group = groups[index]!;
      size += group.afterByteTo - group.afterByteFrom - (group.beforeByteTo - group.beforeByteFrom);
      selectedIds.push(ids[index]!);
      parts.push(original.subarray(cursor, group.beforeByteFrom), candidate.subarray(group.afterByteFrom, group.afterByteTo));
      cursor = group.beforeByteTo;
    }
    if (size > maxBytes) unavailable();
    parts.push(original.subarray(cursor));
    const contents = Buffer.concat(parts, size);
    if (contents.equals(original)) changed();
    if (selectedIds.length === groups.length && !contents.equals(candidate)) unavailable();
    return { contents, selectedIds };
  } };
}
