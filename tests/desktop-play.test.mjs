import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";

test("Electron local run, draft encryption, permission boundary and search", { timeout: 120_000 }, async () => {
  const run = createRunDirectory("desktop 中文项目"), fixture = path.join(run.root, "sample project");
  mkdirSync(fixture);
  writeFileSync(path.join(fixture, "README.md"), "# Catalog Studio\n\nA small local project.\n\n- Understand code\n- Review changes\n\n<script>window.injected=true</script>\n\n![remote](https://example.com/leak.png)\n");
  writeFileSync(path.join(fixture, "catalog.mjs"), "export const total = items => items.reduce((sum, item) => sum + item.price, 0);\n");
  writeFileSync(path.join(fixture, ".env"), "PRIVATE_TOKEN=synthetic-fixture-only\n");
  writeFileSync(path.join(fixture,"index.html"),'<!doctype html><body>Loading<script src="app.js"></script>');
  writeFileSync(path.join(fixture,"app.js"),"document.body.innerText='LOCAL_OK';");
  const before = readFileSync(path.join(fixture, "catalog.mjs"), "utf8");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  mkdirSync(path.join(run.root, "temp"));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  let application, ended = false;
  const errors = [];
  try {
    application = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env, timeout: 30_000 });
    const page = await application.firstWindow();
    page.on("pageerror", error => errors.push(error.message));
    await page.getByRole("heading", { name: "从一个本地项目开始" }).waitFor();
    assert.deepEqual(await page.evaluate(() => ({ require: typeof window.require, process: typeof window.process, bridge: Object.keys(window.lcodex).sort() })), { require: "undefined", process: "undefined", bridge: ["request", "subscribe"] });
    assert.equal((await page.evaluate(() => window.lcodex.request({ type: "execute", command: "anything" }))).code, "IPC_REFUSED");
    await application.evaluate(({ dialog }, fixture) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] }); }, fixture);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 sample project" }).waitFor({ timeout: 30_000 });
    const rpc = cmd=>page.evaluate(command=>window.lcodex.request(command),cmd);
    const state=(await rpc({type:"snapshot"})).state, projectId=state.projects[0].id, chatId=state.activeChatId;
    assert.equal((await rpc({type:"run-project",projectId,cmd:"not permitted"})).ok,false);
    assert.deepEqual((await rpc({type:"search-local",projectId,text:"LOCAL_OK"})).matches.files,["app.js"]);
    await page.getByRole("textbox",{name:"输入任务"}).fill("draft-样本");
    await page.waitForTimeout(900);
    assert.equal((await rpc({type:"read-draft",chatId})).draft,"draft-样本");
    assert.ok(!readFileSync(path.join(run.root,"desktop/chats",chatId+".draft"),"utf8").includes("draft-"));
    await page.getByRole("button",{name:"发送任务"}).click();
    await page.getByRole("alert").filter({hasText:"密钥"}).waitFor({timeout:5000});
    await application.evaluate(({dialog})=>{dialog.showMessageBox=async()=>({response:1});});
    const launched=await rpc({type:"run-project",projectId});
    assert.equal(launched.ok,true,launched.code);
    const preview=application.windows().find(win=>win!==page);
    assert.ok(preview);
    await preview.getByText("LOCAL_OK").waitFor({timeout:6000});
    assert.deepEqual(await preview.evaluate(()=>[typeof window.lcodex,typeof process,typeof require]),["undefined","undefined","undefined"]);
    assert.equal(await preview.evaluate(()=>fetch("https://example.invalid").then(()=>true,()=>false)),false);
    await rpc({type:"stop-project",projectId});
    assert.ok(!(await rpc({type:"snapshot"})).state.playback.running);
    assert.equal(readFileSync(path.join(fixture,"catalog.mjs"),"utf8"),before);
    assert.deepEqual(errors,[]);
  } finally {
    if(application) await application.close();
    run.cleanup();
  }
});
