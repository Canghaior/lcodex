import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { AppStore } from "../dist/src/main/storage/store.js";
import { newChat } from "../dist/src/main/projects/projects.js";
import { prepareChatDeletion, performChatDeletion, finishChatDeletion } from "../dist/src/main/storage/deletion.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";

function fixture() {
  const run = createRunDirectory("desktop deletion"), root = path.join(run.root, "desktop");
  const store = new AppStore(root), project = { id: randomUUID(), name: "fixture", path: path.join(run.root, "original"), files: [], excluded: 0 };
  mkdirSync(project.path); writeFileSync(path.join(project.path, "keep.txt"), "user data");
  const chat = newChat(project.id); chat.execution = "ended";
  store.projects.push(project); store.chats.push(chat); store.activeChatId = chat.id; store.save();
  const reviewId = randomUUID(), taskRoot = path.join(root, "tasks", chat.id), reviewRoot = path.join(root, "reviews", reviewId), turn = path.join(taskRoot, "turns", randomUUID());
  mkdirSync(turn, { recursive: true }); mkdirSync(path.join(reviewRoot, "private"), { recursive: true });
  writeFileSync(path.join(turn, "task.json"), JSON.stringify({ chatId: chat.id, projectId: project.id, taskDirectory: reviewRoot }));
  writeFileSync(path.join(turn, "outcome.json"), JSON.stringify({ status: "completed", cleanExit: true }));
  writeFileSync(path.join(reviewRoot, "private/apply.jsonl"), JSON.stringify({ type: "created", taskId: reviewId }) + '\n{"type":"closed"}\n');
  writeFileSync(path.join(root, "deepseek.bin"), "synthetic protected credential");
  writeFileSync(path.join(root, "budget.jsonl"), "synthetic persistent budget");
  return { run, root, store, chat, project, taskRoot, reviewRoot, turn, reviewId };
}
test("interrupted explicit deletion resumes only recorded private targets and preserves independent data", async () => {
  const f = fixture();
  try {
    prepareChatDeletion(f.root, f.chat);
    await assert.rejects(performChatDeletion(f.root, f.chat.id, () => { throw new Error("TEST_INTERRUPTION"); }), /TEST_INTERRUPTION/);
    const restarted = new AppStore(f.root);
    assert.equal(restarted.chat(f.chat.id).error, "CHAT_DELETE_INCOMPLETE");
    prepareChatDeletion(f.root, restarted.chat(f.chat.id));
    await performChatDeletion(f.root, f.chat.id); restarted.forget(f.chat.id); finishChatDeletion(f.root, f.chat.id);
    assert.equal(existsSync(f.taskRoot), false); assert.equal(existsSync(f.reviewRoot), false);
    assert.equal(new AppStore(f.root).chats.length, 0);
    assert.equal(readFileSync(path.join(f.project.path, "keep.txt"), "utf8"), "user data");
    assert.equal(readFileSync(path.join(f.root, "deepseek.bin"), "utf8"), "synthetic protected credential");
    assert.equal(readFileSync(path.join(f.root, "budget.jsonl"), "utf8"), "synthetic persistent budget");
  } finally { f.run.cleanup(); }
});
test("unknown tasks, pending reviews and linked private trees cannot be cleaned", () => {
  const f = fixture(), link = path.join(f.taskRoot, "redirect");
  try {
    f.chat.execution = "reconcile"; assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
    f.chat.execution = "ended"; f.chat.changes.push({ relative: "code.js", kind: "modify", before: "a", after: "b", status: "pending" });
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/); f.chat.changes = [];
    symlinkSync(f.project.path, link, "junction");
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_LINK_REFUSED/);
    assert.equal(readFileSync(path.join(f.project.path, "keep.txt"), "utf8"), "user data");
    unlinkSync(link);
    writeFileSync(path.join(f.reviewRoot, "private/apply.jsonl"), '{"type":"created"}\n');
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
  } finally { if (existsSync(link)) unlinkSync(link); f.run.cleanup(); }
});

test("forced task exit permits deletion only after its registered Job ended and matching explicit abandonment", () => {
  const f = fixture();
  try {
    f.chat.execution = "stopped";
    const threadId = randomUUID(), turnId = randomUUID(), owner = `owner-${randomUUID()}`;
    const ownerRoot = path.join(f.turn, owner);
    mkdirSync(ownerRoot);
    writeFileSync(path.join(f.turn, "task.json"), JSON.stringify({ version: 2, chatId: f.chat.id, projectId: f.project.id, taskDirectory: f.reviewRoot, runRoot: f.turn }));
    writeFileSync(path.join(f.turn, "outcome.json"), JSON.stringify({ status: "reconcile", cleanExit: false, processesEnded: true, threadId, turnId }));
    writeFileSync(path.join(f.turn, "continuation-owner.json"), JSON.stringify({ version: 1, control: owner }));
    const abandoned = { taskId: f.reviewId, threadId, turnId, terminal: "interrupted", reason: "explicit-user-abandonment" };
    const disposition = path.join(f.turn, "abandoned.json");
    writeFileSync(disposition, JSON.stringify(abandoned));
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
    writeFileSync(path.join(ownerRoot, "result.json"), JSON.stringify({ version: 1, processesEnded: true, forced: true, engineExitCode: null }));
    writeFileSync(disposition, JSON.stringify({ ...abandoned, turnId: randomUUID() }));
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
    writeFileSync(disposition, JSON.stringify(abandoned));
    assert.equal(prepareChatDeletion(f.root, f.chat), `deletions/${f.chat.id}.json`);
    assert.equal(readFileSync(path.join(f.project.path, "keep.txt"), "utf8"), "user data");
  } finally { f.run.cleanup(); }
});

test("completed helper drain permits deletion only with original and verifier exit certificates", () => {
  const f = fixture();
  try {
    const session = path.join(f.turn, `owner-${randomUUID()}`), verifier = path.join(f.turn, `owner-${randomUUID()}`);
    mkdirSync(session); mkdirSync(verifier);
    const marker = path.join(session, "completed-session"), sessionResult = path.join(session, "result.json");
    writeFileSync(path.join(f.turn, "task.json"), JSON.stringify({ version: 2, chatId: f.chat.id, projectId: f.project.id, taskDirectory: f.reviewRoot, runRoot: f.turn }));
    const outcomeFile = path.join(f.turn, "outcome.json"), completed = { status: "completed", code: null, cleanExit: false, processesEnded: true,
      shutdownTimedOut: false, reconciledExit: true, helperDrainAttempted: true, threadId: randomUUID(), turnId: randomUUID() };
    writeFileSync(outcomeFile, JSON.stringify(completed));
    writeFileSync(path.join(f.turn, "continuation-owner.json"), JSON.stringify({ version: 1, control: path.basename(verifier) }));
    writeFileSync(path.join(verifier, "request.json"), "{}");
    writeFileSync(path.join(verifier, "result.json"), '{"version":1,"processesEnded":true,"forced":false,"engineExitCode":0}');
    writeFileSync(path.join(session, "request.json"), JSON.stringify({ cwd: path.join(f.reviewRoot, "workspace"), stopFile: path.join(session, "stop"),
      completionFile: marker, resultFile: sessionResult }));
    writeFileSync(marker, "");
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/, "The verifier's exit alone does not certify the original session");
    writeFileSync(sessionResult, '{"version":2,"processesEnded":true,"forced":true,"engineExitCode":null,"helperDrainAttempted":true}');
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
    writeFileSync(sessionResult, '{"version":2,"processesEnded":true,"forced":false,"engineExitCode":0,"helperDrainAttempted":true}');
    writeFileSync(outcomeFile, JSON.stringify({ ...completed, shutdownTimedOut: true }));
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
    writeFileSync(outcomeFile, JSON.stringify(completed));
    writeFileSync(marker, "bad");
    assert.throws(() => prepareChatDeletion(f.root, f.chat), /CHAT_DELETE_REFUSED/);
    writeFileSync(marker, "");
    assert.equal(prepareChatDeletion(f.root, f.chat), `deletions/${f.chat.id}.json`);
    assert.equal(readFileSync(path.join(f.project.path, "keep.txt"), "utf8"), "user data");
  } finally { f.run.cleanup(); }
});
