import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { hasCompetingProjectWrite, newChat } from "../dist/src/main/projects/projects.js";
import { AppStore } from "../dist/src/main/storage/store.js";
import { acquireProjectWriteLock, projectWriteLockId } from "../dist/validation/project-write-lock.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { snapshot } from "../dist/validation/fixtures.js";

function fixture() {
  const run = createRunDirectory("workspace project overlap"), data = path.join(run.root, "desktop");
  const reviewRoot = path.join(data, "reviews"); mkdirSync(reviewRoot, { recursive: true });
  const makeProject = relative => {
    const directory = path.join(run.root, relative); mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "untouched.txt"), `synthetic ${relative}\n`, { flag: "wx" });
    return { id: randomUUID(), name: relative, path: realpathSync(directory), files: ["untouched.txt"], excluded: 0 };
  };
  const parent = makeProject("project"), nested = makeProject("project/packages/a"), sibling = makeProject("project/packages/ab");
  const similar = makeProject("project-extra"), unrelated = makeProject("unrelated");
  return { ...run, data, reviewRoot, parent, nested, sibling, similar, unrelated, projects: [parent, nested, sibling, similar, unrelated] };
}
function chat(project, execution = "ended", status) {
  const value = newChat(project.id); value.mode = "write"; value.execution = execution;
  if (status) value.changes = [{ relative: "untouched.txt", kind: "modify", before: "before", after: "after", status }];
  return value;
}

test("the exported lock id matches the durable native-path lock namespace and keeps similar prefixes distinct", () => {
  const f = fixture(); let held, passed = false;
  try {
    const canonical = realpathSync(f.parent.path);
    const normalized = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    assert.equal(projectWriteLockId(canonical), createHash("sha256").update(normalized).digest("hex"));
    assert.match(projectWriteLockId(canonical), /^[a-f0-9]{64}$/);
    if (process.platform === "win32") assert.equal(projectWriteLockId(canonical.toUpperCase()), projectWriteLockId(canonical));
    assert.equal(new Set(f.projects.map(value => projectWriteLockId(value.path))).size, f.projects.length);
    held = acquireProjectWriteLock(f.reviewRoot, f.parent.path, randomUUID());
    assert.equal(held.projectId, projectWriteLockId(canonical));
    const file = path.join(f.reviewRoot, `${held.projectId}.lock`), bytes = readFileSync(file);
    assert.equal(JSON.parse(bytes).projectId, held.projectId);
    assert.throws(() => acquireProjectWriteLock(f.reviewRoot, f.parent.path), { message: "PROJECT_LOCK_BUSY_RECONCILE_REQUIRED" });
    assert.deepEqual(readFileSync(file), bytes);
    held.release(); held = undefined; assert.equal(existsSync(file), false);
    passed = true;
  } finally { held?.release(); if (passed) f.cleanup(); }
});

test("pending and active chats block the same root and both directions of nesting without treating a similar prefix as a child", () => {
  const f = fixture(); let passed = false;
  try {
    const filesBefore = snapshot(f.root), projectsBefore = structuredClone(f.projects);
    const cases = [
      ...["running", "waiting", "paused", "stopping", "reconcile"].map(execution => ({ execution })),
      { execution: "ended", status: "pending" }, { execution: "ended", status: "needs-reconcile" },
      { execution: "failed", status: "pending" }, { execution: "stopped", status: "needs-reconcile" },
    ];
    for (const { execution, status } of cases) {
      const own = chat(f.parent, execution, status), nested = chat(f.nested, execution, status), before = structuredClone([own, nested]);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, f.projects, [own]), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, f.projects, [own], own.id), false);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, f.projects, [own, nested], own.id), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.nested, f.projects, [own]), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, f.projects, [nested]), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.sibling, f.projects, [nested]), false);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.similar, f.projects, [own, nested]), false);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.unrelated, f.projects, [own, nested]), false);
      assert.deepEqual([own, nested], before);
    }
    for (const execution of ["idle", "ended", "failed", "stopped"]) {
      for (const status of [undefined, "applied", "conflict", "refused"]) {
        assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, f.projects, [chat(f.nested, execution, status)]), false);
      }
    }
    assert.deepEqual(f.projects, projectsBefore); assert.deepEqual(snapshot(f.root), filesBefore);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("a standalone registered nested lock survives a cold store and only the current exact lock is excluded", () => {
  const f = fixture(); let nestedLock, parentLock, unrelatedLock, passed = false;
  try {
    const store = new AppStore(f.data); store.projects.push(...f.projects); store.save();
    nestedLock = acquireProjectWriteLock(f.reviewRoot, f.nested.path, randomUUID());
    const file = path.join(f.reviewRoot, `${nestedLock.projectId}.lock`), lockBytes = readFileSync(file);
    const before = snapshot(f.root), cold = new AppStore(f.data);
    assert.deepEqual(cold.chats, []);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, cold.projects, cold.chats), true);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.nested, cold.projects, cold.chats), false,
      "The exact current root remains protected by its existing review/undo lock owner");
    assert.throws(() => acquireProjectWriteLock(f.reviewRoot, f.nested.path), { message: "PROJECT_LOCK_BUSY_RECONCILE_REQUIRED" });
    for (const value of [f.sibling, f.similar, f.unrelated]) {
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, value, cold.projects, cold.chats), false);
    }
    assert.deepEqual(snapshot(f.root), before); assert.deepEqual(readFileSync(file), lockBytes);
    unrelatedLock = acquireProjectWriteLock(f.reviewRoot, f.unrelated.path, randomUUID());
    const output = path.join(f.unrelated.path, "allowed-write.txt");
    writeFileSync(output, "explicit unrelated synthetic write\n", { flag: "wx" });
    assert.equal(readFileSync(output, "utf8"), "explicit unrelated synthetic write\n");
    assert.deepEqual(readFileSync(file), lockBytes);
    unrelatedLock.release(); unrelatedLock = undefined;
    nestedLock.release(); nestedLock = undefined;
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, cold.projects, cold.chats), false);
    parentLock = acquireProjectWriteLock(f.reviewRoot, f.parent.path, randomUUID());
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, cold.projects, cold.chats), false);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.nested, cold.projects, cold.chats), true);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.similar, cold.projects, cold.chats), false);
    parentLock.release(); parentLock = undefined;
    passed = true;
  } finally {
    unrelatedLock?.release(); parentLock?.release(); nestedLock?.release();
    if (passed) f.cleanup();
  }
});

test("cold pending chat summaries still block overlapping registered roots without altering their durable evidence", () => {
  const f = fixture(); let passed = false;
  try {
    const store = new AppStore(f.data), pending = chat(f.nested, "ended", "pending");
    store.projects.push(...f.projects); store.chats.push(pending); store.activeChatId = pending.id; store.save();
    const before = snapshot(f.root), cold = new AppStore(f.data);
    assert.equal(cold.chats[0].execution, "reconcile"); assert.equal(cold.chats[0].changes[0].status, "pending");
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, cold.projects, cold.chats), true);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.nested, cold.projects, cold.chats), true);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.nested, cold.projects, cold.chats, pending.id), false);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.sibling, cold.projects, cold.chats), false);
    assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.similar, cold.projects, cold.chats), false);
    assert.deepEqual(snapshot(f.root), before);
    passed = true;
  } finally { if (passed) f.cleanup(); }
});

test("cold overlapping parked reviews can be resolved one at a time while new starts and active writers remain blocked", () => {
  const f = fixture(); let held, passed = false;
  try {
    const store = new AppStore(f.data), parentReview = chat(f.parent, "ended", "pending"), nestedReview = chat(f.nested, "ended", "pending");
    store.projects.push(...f.projects); store.chats.push(parentReview, nestedReview); store.save();
    const before = snapshot(f.root), cold = new AppStore(f.data);
    assert.deepEqual(cold.chats.map(value => value.execution), ["reconcile", "reconcile"]);
    for (const [project, ownChatId] of [[f.parent, parentReview.id], [f.nested, nestedReview.id]]) {
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, project, cold.projects, cold.chats, ownChatId), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, project, cold.projects, cold.chats, ownChatId, "start"), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, project, cold.projects, cold.chats, ownChatId, "review"), false);
    }
    for (const execution of ["running", "waiting", "paused", "stopping"]) {
      const active = chat(f.nested, execution);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.parent, cold.projects, [...cold.chats, active], parentReview.id, "review"), true);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.similar, cold.projects, [...cold.chats, active], undefined, "review"), false);
    }
    assert.deepEqual(snapshot(f.root), before);
    for (const [owner, blocked, ownChatId] of [[f.nested, f.parent, parentReview.id], [f.parent, f.nested, nestedReview.id]]) {
      held = acquireProjectWriteLock(f.reviewRoot, owner.path, randomUUID());
      const lockFile = path.join(f.reviewRoot, `${held.projectId}.lock`), lockBytes = readFileSync(lockFile);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, blocked, cold.projects, cold.chats, ownChatId, "review"), true);
      assert.deepEqual(readFileSync(lockFile), lockBytes);
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, f.similar, cold.projects, cold.chats, undefined, "review"), false);
      held.release(); held = undefined;
      assert.equal(hasCompetingProjectWrite(f.reviewRoot, blocked, cold.projects, cold.chats, ownChatId, "review"), false);
    }
    assert.deepEqual(snapshot(f.root), before);
    passed = true;
  } finally { held?.release(); if (passed) f.cleanup(); }
});
