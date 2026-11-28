import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { REVIEW_HUNK_VERSION, planReviewHunks } from "./review-hunks.js";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const review = digest("synthetic frozen review");
const unavailable = { message: "REVIEW_HUNKS_UNAVAILABLE" };
const changed = { message: "REVIEW_HUNKS_CHANGED" };
const plan = (before: string, after: string) => planReviewHunks(review, "src/example.ts", Buffer.from(before), Buffer.from(after));
const all = (value: ReturnType<typeof plan>) => value.choose(value.view.planId, value.view.hunks.map(hunk => hunk.id)).contents;

test("separate line changes select only their own bytes and canonicalize requested ID order", () => {
  assert.equal(REVIEW_HUNK_VERSION, 1);
  const before = "head\r\nold A\r\nkeep 中间😀\r\nold B\r\ntail", after = "head\r\nnew A\r\nkeep 中间😀\r\nnew B\r\ntail";
  const value = plan(before, after), [first, second] = value.view.hunks;
  assert.equal(value.view.hunks.length, 2);
  assert.deepEqual([first!.beforeStart, first!.beforeLines, first!.afterStart, first!.afterLines], [2, 1, 2, 1]);
  assert.deepEqual([second!.beforeStart, second!.beforeLines, second!.afterStart, second!.afterLines], [4, 1, 4, 1]);
  assert.equal(first!.beforePreview, "old A\r\n"); assert.equal(first!.afterPreview, "new A\r\n");
  assert.deepEqual(value.choose(value.view.planId, [first!.id]).contents, Buffer.from("head\r\nnew A\r\nkeep 中间😀\r\nold B\r\ntail"));
  assert.deepEqual(value.choose(value.view.planId, [second!.id]).contents, Buffer.from("head\r\nold A\r\nkeep 中间😀\r\nnew B\r\ntail"));
  const chosen = value.choose(value.view.planId, [second!.id, first!.id]);
  assert.deepEqual(chosen.selectedIds, [first!.id, second!.id]); assert.deepEqual(chosen.contents, Buffer.from(after));
});

test("empty files, insertions, deletions, BOM, mixed terminators and final newline changes preserve exact bytes", () => {
  const cases: [string, string][] = [
    ["", "first\n"], ["last", ""], ["a\n", "first\na\n"], ["a\n", "a\nlast"], ["a\nlast", "a\n"],
    ["\ufeffa\r\nb\r\n", "\ufeffa\r\nB\r\n"], ["a\n", "\ufeffa\n"], ["\ufeff", ""],
    ["a\rb\nC\r\nd", "a\rB\nC\r\nD"], ["a\n", "a"], ["a", "a\r\n"], ["a\r\n", "a\n"],
    ["\n\n", "\n"], ["a\n\nend", "a\nnew\n\nend"], ["é\n", "e\u0301\n"],
  ];
  for (const [before, after] of cases) assert.deepEqual(all(plan(before, after)), Buffer.from(after));
  const inserted = plan("a\n", "a\nlast").view.hunks[0]!;
  assert.deepEqual([inserted.beforeStart, inserted.beforeLines, inserted.afterStart, inserted.afterLines], [2, 0, 2, 1]);
  const deleted = plan("a\nlast", "a\n").view.hunks[0]!;
  assert.deepEqual([deleted.beforeStart, deleted.beforeLines, deleted.afterStart, deleted.afterLines], [2, 1, 2, 0]);
  assert.equal(plan("a\n", "\ufeffa\n").view.hunks[0]!.afterPreview, "\ufeffa\n");
});

test("repeated lines use a deterministic deletion-first tie break and maximal edit groups", () => {
  const before = "A\nB\n", after = "B\nA\n", value = plan(before, after);
  assert.deepEqual(value.view, plan(before, after).view);
  assert.deepEqual(value.view.hunks.map(hunk => [hunk.beforeStart, hunk.beforeLines, hunk.afterStart, hunk.afterLines, hunk.beforePreview, hunk.afterPreview]),
    [[1, 1, 1, 0, "A\n", ""], [3, 0, 2, 1, "", "A\n"]]);
  assert.equal(value.choose(value.view.planId, [value.view.hunks[0]!.id]).contents.toString(), "B\n");
  assert.equal(value.choose(value.view.planId, [value.view.hunks[1]!.id]).contents.toString(), "A\nB\nA\n");
  assert.deepEqual(all(value), Buffer.from(after));
  assert.equal(plan("a\nb\nc\n", "x\ny\nc\n").view.hunks.length, 1);
});

test("plan and hunk identities bind full review, path, buffers and ranges, including unchanged context", () => {
  const before = Buffer.from("head\nold\ntail\n"), after = Buffer.from("head\nnew\ntail\n");
  const value = planReviewHunks(review, "src/a.ts", before, after);
  for (const other of [
    planReviewHunks(digest("different review"), "src/a.ts", before, after),
    planReviewHunks(review, "src/b.ts", before, after),
    planReviewHunks(review, "src/a.ts", Buffer.from("HEAD\nold\ntail\n"), Buffer.from("HEAD\nnew\ntail\n")),
    planReviewHunks(review, "src/a.ts", before, Buffer.from("head\nnewer\ntail\n")),
  ]) {
    assert.notEqual(other.view.planId, value.view.planId);
    assert.notEqual(other.view.hunks[0]!.id, value.view.hunks[0]!.id);
    assert.throws(() => value.choose(other.view.planId, [value.view.hunks[0]!.id]), changed);
    assert.throws(() => value.choose(value.view.planId, [other.view.hunks[0]!.id]), changed);
  }
});

test("stale, empty, duplicate, unknown and malformed selections cannot produce application bytes", () => {
  const value = plan("before\n", "after\n"), id = value.view.hunks[0]!.id;
  assert.throws(() => value.choose(digest("stale"), [id]), changed);
  for (const ids of [[], [id, id], [digest("unknown")], [id, digest("unknown")]]) assert.throws(() => value.choose(value.view.planId, ids), changed);
  assert.throws(() => value.choose(value.view.planId, null as unknown as string[]), changed);
  assert.throws(() => value.choose(value.view.planId, [3] as unknown as string[]), changed);
  const sparse = [id]; sparse.length = 2;
  assert.throws(() => value.choose(value.view.planId, sparse), changed);
});

test("external mutation of input buffers, returned views and chosen buffers never changes the private plan", () => {
  const before = Buffer.from("old\nkeep\n"), after = Buffer.from("new\nkeep\n"), value = planReviewHunks(review, "x.txt", before, after);
  const planId = value.view.planId, id = value.view.hunks[0]!.id;
  before.fill(88); after.fill(89);
  value.view.planId = digest("changed DTO"); value.view.hunks[0]!.id = digest("changed hunk");
  value.view.hunks[0]!.afterPreview = "untrusted replacement"; value.view.hunks.length = 0;
  const first = value.choose(planId, [id]); assert.deepEqual(first.contents, Buffer.from("new\nkeep\n"));
  first.contents.fill(90); first.selectedIds[0] = "mutated";
  assert.deepEqual(value.choose(planId, [id]), { contents: Buffer.from("new\nkeep\n"), selectedIds: [id] });
});

test("literal HTML, URLs and patch-like instructions remain unchanged preview data", () => {
  const after = "<script>mustStayText()</script>\n![remote](https://example.invalid/image)\n+++ ../outside\n";
  const value = plan("plain text\n", after);
  assert.equal(value.view.hunks[0]!.afterPreview, after);
  assert.deepEqual(all(value), Buffer.from(after));
});

test("invalid text, identity, paths, file and line counts fail with a bounded unavailable result", () => {
  for (const input of [Buffer.from([0xff]), Buffer.from([0xc0, 0x80]), Buffer.from("a\0b"), Buffer.alloc(1024 * 1024 + 1, 65)]) {
    assert.throws(() => planReviewHunks(review, "x.txt", input, Buffer.from("valid")), unavailable);
    assert.throws(() => planReviewHunks(review, "x.txt", Buffer.from("valid"), input), unavailable);
  }
  assert.throws(() => planReviewHunks(review, "x.txt", "text" as unknown as Buffer, Buffer.from("valid")), unavailable);
  for (const relative of ["", "../x", "/x", "a//b", "a\\b", "C:/x", "a/./b", "a\0b", "x".repeat(512)]) {
    assert.throws(() => planReviewHunks(review, relative, Buffer.from("old"), Buffer.from("new")), unavailable);
  }
  assert.throws(() => planReviewHunks("not-a-review-hash", "x", Buffer.from("old"), Buffer.from("new")), unavailable);
  assert.throws(() => plan("same", "same"), unavailable);
  assert.throws(() => plan("a\n".repeat(4097), "a\n".repeat(4096) + "b\n"), unavailable);
  assert.deepEqual(all(plan("a\n".repeat(4095) + "old\n", "a\n".repeat(4095) + "new\n")), Buffer.from("a\n".repeat(4095) + "new\n"));
});

test("matrix, hunk-count and snippet caps reject oversized plans without truncating a selectable change", () => {
  const repeated = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}\n`).join("");
  assert.throws(() => plan(repeated("old", 1000), repeated("new", 1000)), unavailable);
  assert.deepEqual(all(plan(repeated("a", 999), repeated("b", 999))), Buffer.from(repeated("b", 999)));
  const grouped = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}\nkeep${index}\n`).join("");
  assert.equal(plan(grouped("old", 128), grouped("new", 128)).view.hunks.length, 128);
  assert.throws(() => plan(grouped("old", 129), grouped("new", 129)), unavailable);
  assert.deepEqual(all(plan("a".repeat(8192), "b".repeat(8192))), Buffer.from("b".repeat(8192)));
  assert.throws(() => plan("a".repeat(8193), "b".repeat(8193)), unavailable);
  assert.deepEqual(all(plan("😀".repeat(2048), "🦀".repeat(2048))), Buffer.from("🦀".repeat(2048)));
  assert.throws(() => plan("😀".repeat(2049), "🦀".repeat(2049)), unavailable);
  const previewLimit = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix.repeat(4095)}\nkeep${index}\n`).join("");
  assert.equal(plan(previewLimit("a", 16), previewLimit("b", 16)).view.hunks.length, 16);
  assert.throws(() => plan(previewLimit("a", 17), previewLimit("b", 17)), unavailable);
});

test("a selected subset cannot exceed the native single-file limit even when both complete versions fit", () => {
  const common = "x".repeat(1024 * 1024 - 6006) + "\n";
  const before = "o".repeat(5999) + "\n" + common + "tail\n", after = common + "n".repeat(5999) + "\ntail\n";
  assert.equal(Buffer.byteLength(before), 1024 * 1024); assert.equal(Buffer.byteLength(after), 1024 * 1024);
  const value = plan(before, after);
  assert.equal(value.view.hunks.length, 2);
  assert.deepEqual(all(value), Buffer.from(after));
  assert.throws(() => value.choose(value.view.planId, [value.view.hunks[1]!.id]), unavailable);
});
