import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { AppStore } from "../dist/src/main/storage/store.js";
import { newChat } from "../dist/src/main/projects/projects.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";

import { rememberApplied, recallApplied } from "../dist/src/main/engine/task-plan.js";

test("co-change hints select current in-scope files only and never quote stored project text",()=>{
  const chat={...newChat(randomUUID(),"deepseek"),mode:"write",execution:"ended",verification:"passed",stats:{plan:{repair:{versions:1}}}};
  const names=["pkg/a.js","pkg/b.js","pkg/c.js","private.js"];
  chat.changes=names.map(relative=>({relative,status:"applied"}));
  rememberApplied(chat,"root",names.map(relative=>({relative,after:"a".repeat(64)})));
  const files=names.map(relative=>({relative,sha256:(relative.endsWith("c.js")?"b":"a").repeat(64)}));
  const hit=recallApplied(chat,[chat],"root","pkg",files,["修改 a.js"]);
  assert.deepEqual(hit.related,["pkg/b.js"]);
  assert.equal(hit.repaired,true);
  assert.doesNotMatch(hit.instruction,/private|pkg|\.js/);
  files[0].sha256="x";
  assert.deepEqual(recallApplied(chat,[chat],"root","pkg",files,["修改 a.js"]).related,[]);
});
test("review digests survive unrelated turns and a cold switch, with bounded scope and no IPC leakage",()=>{
  const run=createRunDirectory("receipt storage");
  try{
    const store=new AppStore(run.root),project={id:randomUUID(),name:"verified",path:run.root,files:[],excluded:0};
    const source=newChat(project.id,"deepseek"),next=newChat(project.id,"deepseek");
    source.mode=next.mode="write";
    Object.assign(source,{execution:"ended",verification:"passed"});
    const files=[{relative:"pkg/private.js",sha256:"a".repeat(64)}];
    const record=(relative,after,status="applied")=>{
      source.changes=[{relative,status,kind:"modify",before:"old",after:"data"}];
      rememberApplied(source,"scope",[{relative,after}]);
    };
    record(files[0].relative,files[0].sha256,"pending");
    assert.equal(source.projectMemory,undefined);
    source.verification="failed";
    record(files[0].relative,files[0].sha256);
    assert.equal(source.projectMemory,undefined);
    source.verification="passed";
    for(let i=0;i<30;i++)record("pkg/"+i+".js","b".repeat(64));
    record(files[0].relative,files[0].sha256);
    record("pkg/deleted.js",null);
    assert.equal(source.projectMemory.rows.length,24);
    assert.doesNotMatch(JSON.stringify(source.projectMemory),/private|deleted|scope|data/);
    source.changes=[];
    store.projects.push(project);store.chats.push(source,next);store.activeChatId=next.id;store.save();
    const cold=new AppStore(run.root);
    const read=(who=next,scope="scope")=>recallApplied(who,cold.chats,scope,"pkg",files,["修改 private.js","修改 deleted.js","检查 0.js"]);
    assert.equal(cold.state(extra).chats.some(c=>Object.hasOwn(c,"projectMemory")),false);
    assert.deepEqual(read().matched,[1,2]);
    assert.doesNotMatch(read().instruction,/private|deleted|pkg|[a-f0-9]{64}/);
    files[0].sha256="c".repeat(64);
    assert.deepEqual(read().drifted,[1]);
    assert.equal(read(next,"other"),undefined);
    for(const mod of [{projectId:randomUUID()},{provider:"openai"},{mode:"read"},{model:"other"}])
      assert.equal(read({...next,...mod}),undefined);
    cold.activeChatId=source.id;
    assert.equal(cold.state(extra).chats.some(c=>Object.hasOwn(c,"projectMemory")),false);
    cold.chat(source.id).projectMemory.rows[0].at++;
    assert.equal(read(),undefined);
    cold.forget(source.id);
    assert.equal(read(),undefined);
  }finally{run.cleanup();}
});
const extra = { runtime: { engine: true, shell: true, node: true, key: false, ready: false, platform: "test" }, budget: { committed: 0, unknown: 0, limit: 10 }, executionAvailable: false };
test("an interrupted plan cannot recover stage passes or a stale next step",()=>{
  const run=createRunDirectory("interrupted plan");
  try{
    const store=new AppStore(run.root),project={id:randomUUID(),name:"steps",path:run.root,files:[],excluded:0};
    const chat=newChat(project.id);
    chat.execution="running";chat.verification="passed";
    chat.stats={confirmedTools:3,plan:{next:[3],results:["prechecked","changed","stage","missing","checked"]}};
    store.projects.push(project);store.chats.push(chat);store.activeChatId=chat.id;store.save();
    const recovered=new AppStore(run.root).chat(chat.id);
    assert.equal(recovered.execution,"reconcile");
    assert.equal(recovered.verification,"unverified");
    assert.equal(recovered.stats.plan.next,undefined);
    assert.deepEqual(recovered.stats.plan.results,["unchecked","changed","unobserved","missing","unchecked"]);
  }finally{run.cleanup();}
});
test("chat records exceed the old 8 MiB limit without bloating the index or inactive IPC", async () => {
  const run = createRunDirectory("desktop storage");
  try {
    const store = new AppStore(run.root), project = { id: randomUUID(), name: "capacity", path: run.root, files: [], excluded: 0 };
    store.projects.push(project);
    const first = newChat(project.id), second = newChat(project.id), text = "a".repeat(1024 * 1024);
    first.execution = "ended"; first.messages.push({ id: randomUUID(), role: "assistant", text: "retained conversation" });
    first.changes = Array.from({ length: 9 }, (_, index) => ({ relative: `${index}.txt`, before: text, after: text.replace(/^a/, "b"), kind: "modify", status: "pending" }));
    store.chats.push(first, second); store.activeChatId = first.id; store.save();
    assert.ok(statSync(path.join(run.root, "chats", `${first.id}.json`)).size > 8 * 1024 * 1024);
    assert.ok(statSync(path.join(run.root, "workspace.json")).size < 8192);
    store.activeChatId = second.id;
    assert.equal(store.state(extra).chats.find(chat => chat.id === first.id).changes[0].before, "");
    store.activeChatId = first.id;
    assert.equal(store.state(extra).chats.find(chat => chat.id === first.id).changes[0].before, text);
    assert.equal(store.chat(first.id).execution, "ended", "Switching tabs is not a process restart");
    store.save();
    const restarted = new AppStore(run.root);
    assert.equal(restarted.chat(first.id).execution, "reconcile");
    assert.equal(restarted.chat(first.id).messages[0].text, "retained conversation");
    assert.equal(restarted.chat(first.id).changes[8].after.length, text.length);
    await restarted.hold(first.id, async () => {
      restarted.activeChatId = second.id; restarted.state(extra);
      assert.equal(restarted.chat(first.id).changes[8].before, text, "Held asynchronous work retains its content");
    });
  } finally { run.cleanup(); }
});
test("version 1 migration preserves content before replacing the workspace index", () => {
  const run = createRunDirectory("desktop migration");
  try {
    const project = { id: randomUUID(), name: "legacy", path: run.root, files: [], excluded: 0 }, chat = newChat(project.id);
    chat.messages.push({ id: randomUUID(), role: "user", text: "original history" });
    writeFileSync(path.join(run.root, "workspace.json"), JSON.stringify({ version: 1, projects: [project], chats: [chat], activeChatId: chat.id }));
    const store = new AppStore(run.root);
    assert.equal(store.chat(chat.id).messages[0].text, "original history");
    assert.equal(JSON.parse(readFileSync(path.join(run.root, "workspace.json"), "utf8")).version, 2);
    assert.equal(new AppStore(run.root).chat(chat.id).messages[0].text, "original history");
  } finally { run.cleanup(); }
});

test("legacy request preflights reopen and Astra separately preserves token refusal", () => {
  const run = createRunDirectory("desktop context storage");
  try {
    const store = new AppStore(run.root), project = { id: randomUUID(), name: "context", path: run.root, files: [], excluded: 0 };
    const old = newChat(project.id, "openai"), expanded = newChat(project.id, "openai");
    old.requestContext = { runId: randomUUID(), requestOrdinal: 2, serializedBytes: 98_305, maxBytes: 98_304, blocked: true };
    expanded.requestContext = { runId: randomUUID(), requestOrdinal: 3, serializedBytes: 250_000, maxBytes: 262_144, blocked: true,
      estimatedInputTokenUpperBound: 922_001, maxInputTokens: 922_000, blockedReason: "tokens" };
    store.projects.push(project); store.chats.push(old, expanded); store.save();
    const reopened = new AppStore(run.root);
    assert.deepEqual(reopened.chat(old.id).requestContext, old.requestContext);
    assert.deepEqual(reopened.chat(expanded.id).requestContext, expanded.requestContext);
    reopened.chat(expanded.id).requestContext.blockedReason = "bytes";
    assert.throws(() => reopened.save(), /STORAGE_INVALID/);
  } finally { run.cleanup(); }
});

test("verification migration keeps a prepared baseline across an index write failure", () => {
  const run = createRunDirectory("verification migration interrupted");
  try {
    const store = new AppStore(run.root);
    const project = { id: randomUUID(), name: "legacy", path: run.root, files: [], excluded: 0, testCommand: "  npm test  " };
    store.projects.push(project); store.save();
    const index = path.join(run.root, "workspace.json"), sidecar = path.join(run.root, "projects", `${project.id}.json`);
    const previousIndex = readFileSync(index), legacy = store.verificationSettings(project);
    assert.equal(legacy.command, project.testCommand);
    assert.equal(existsSync(sidecar), false);
    store.save = () => { throw new Error("SYNTHETIC_INDEX_FAILURE"); };
    assert.throws(() => store.setVerificationCommand(project, "npm run check", legacy.revision), /SYNTHETIC_INDEX_FAILURE/);
    assert.deepEqual(readFileSync(index), previousIndex);
    const prepared = JSON.parse(readFileSync(sidecar, "utf8"));
    assert.equal(prepared.command, "  npm test  ");
    const reopened = new AppStore(run.root), stored = reopened.projects[0];
    assert.deepEqual(reopened.verificationSettings(stored), legacy);
    reopened.setVerificationCommand(stored, "  npm run check  ", legacy.revision);
    assert.equal(JSON.parse(readFileSync(index, "utf8")).projects[0].validationSettingsId, prepared.settingsId);
    assert.equal(reopened.verificationSettings(stored).command, "npm run check");
  } finally { run.cleanup(); }
});

test("verification CAS reads the committed revision while an older index mirror is on disk", () => {
  const run = createRunDirectory("verification mirror interrupted");
  try {
    const store = new AppStore(run.root);
    const project = { id: randomUUID(), name: "legacy", path: run.root, files: [], excluded: 0, testCommand: "npm test" };
    store.projects.push(project); store.save();
    const legacy = store.verificationSettings(project);
    store.setVerificationCommand(project, legacy.command, legacy.revision);
    const index = path.join(run.root, "workspace.json"), sidecar = path.join(run.root, "projects", `${project.id}.json`);
    const previousIndex = readFileSync(index);
    store.save = () => { throw new Error("SYNTHETIC_INDEX_FAILURE"); };
    assert.throws(() => store.setVerificationCommand(project, "npm run check", legacy.revision), /SYNTHETIC_INDEX_FAILURE/);
    const committed = readFileSync(sidecar);
    assert.deepEqual(readFileSync(index), previousIndex);
    const reopened = new AppStore(run.root), stored = reopened.projects[0];
    const current = reopened.verificationSettings(stored);
    assert.equal(current.command, "npm run check");
    assert.notEqual(legacy.revision, current.revision);
    assert.throws(() => reopened.setVerificationCommand(stored, "npm run lint", legacy.revision), /PROJECT_SETTINGS_CHANGED/);
    assert.deepEqual(readFileSync(sidecar), committed);
    assert.deepEqual(readFileSync(index), previousIndex);
    reopened.setVerificationCommand(stored, "npm test", current.revision);
    assert.notEqual(reopened.verificationSettings(stored).revision, legacy.revision);
    assert.equal(JSON.parse(readFileSync(index, "utf8")).projects[0].testCommand, "npm test");
    const editedIndex = JSON.parse(readFileSync(index, "utf8"));
    editedIndex.projects[0].testCommand = "npm run foreign";
    writeFileSync(index, JSON.stringify(editedIndex));
    const legacyEdited = new AppStore(run.root);
    assert.throws(() => legacyEdited.verificationSettings(legacyEdited.projects[0]), /PROJECT_SETTINGS_RECONCILE_REQUIRED/);
  } finally { run.cleanup(); }
});
