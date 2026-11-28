import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { TaskTemplates } from "../dist/src/main/storage/task-templates.js";
import { validCommand } from "../dist/src/shared/contracts.js";

test("template edits use the observed revision and preserve exact text across restarts and deletion", () => {
  const run = createRunDirectory("template storage CAS"), file = path.join(run.root, "task-templates.json");
  try {
    const store = new TaskTemplates(run.root), empty = store.list();
    assert.deepEqual(empty.templates, []); assert.equal(existsSync(file), false);
    const text = "  说明 <script>test()</script>\r\n 保留格式  ";
    const created = store.save(empty.revision, "  检查项目  ", text), [entry] = created.templates;
    assert.equal(entry.title, "检查项目"); assert.equal(entry.text, text);
    assert.deepEqual(new TaskTemplates(run.root).list(), created);
    const bytes = readFileSync(file);
    assert.throws(() => store.save(empty.revision, "stale", "stale"), /TASK_TEMPLATES_CHANGED/);
    assert.throws(() => store.remove(empty.revision, entry.id), /TASK_TEMPLATES_CHANGED/);
    assert.deepEqual(store.save(created.revision, entry.title, text, entry.id), created);
    assert.deepEqual(readFileSync(file), bytes);
    const edited = store.save(created.revision, "核对结果", "  使用新的说明  ", entry.id);
    assert.equal(edited.templates[0].id, entry.id);
    const removed = new TaskTemplates(run.root).remove(edited.revision, entry.id);
    assert.deepEqual(removed.templates, []); assert.notEqual(removed.revision, empty.revision);
    assert.deepEqual(new TaskTemplates(run.root).list(), removed);
    assert.throws(() => store.remove(removed.revision, entry.id), /TASK_TEMPLATE_NOT_FOUND/);
  } finally { run.cleanup(); }
});

test("corrupt or linked template records cannot be treated as an empty library or overwritten", () => {
  const run = createRunDirectory("template storage damaged"), file = path.join(run.root, "task-templates.json");
  try {
    const store = new TaskTemplates(run.root), empty = store.list(), damaged = Buffer.from('{"version":1');
    writeFileSync(file, damaged);
    assert.throws(() => store.save(empty.revision, "replacement", "retained"), /TASK_TEMPLATES_RECONCILE_REQUIRED/);
    assert.deepEqual(readFileSync(file), damaged);
    unlinkSync(file);
    const unrelated = path.join(run.root, "only synthetic.txt");
    writeFileSync(unrelated, damaged); linkSync(unrelated, file);
    assert.throws(() => store.list(), /TASK_TEMPLATES_RECONCILE_REQUIRED/);
    assert.throws(() => store.save(empty.revision, "replacement", "retained"), /TASK_TEMPLATES_RECONCILE_REQUIRED/);
    assert.deepEqual(readFileSync(unrelated), damaged);
    assert.deepEqual(readFileSync(file), damaged);
  } finally { run.cleanup(); }
});

test("template IPC accepts only bounded text and template control fields", () => {
  const base = { type: "save-task-template", expectedRevision: "1".repeat(64), title: "任务说明", text: "中".repeat(8000) };
  assert.equal(validCommand(base), true);
  for (const fields of [{ mode: "write" }, { projectId: "ignored" }, { title: " ", text: "ordinary" }, { title: "a".repeat(81) },
    { expectedRevision: undefined }, { text: base.text + "中" }, { text: "task\0text" }]) assert.equal(validCommand({ ...base, ...fields }), false);
});
