import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const key = "sk-synthetic-desktop-auto-only-not-a-real-key";
const original = "export function total(items) { return items.reduce((sum, item) => sum + item.unitCents, 0); }\n";
const verification = "& 'C:/nvm4w/nodejs/node.exe' --preserve-symlinks --preserve-symlinks-main --test; exit $LASTEXITCODE";
const request = (page, value) => page.evaluate(command => window.lcodex.request(command), value);

async function checked(page, value) {
  const reply = await request(page, value);
  assert.equal(reply.ok, true, reply.code);
  return reply;
}

async function until(read, done, timeout, code) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (done(value)) return value;
    await delay(75);
  }
  throw new Error(code);
}

for (const scenario of ["verified", "python-repair", "new-file", "long-resume", "manual", "delete", "conflict", "failed-check"]) {
test("desktop automatic project write · " + scenario, { timeout: 160_000 }, async () => {
  const run = createRunDirectory("desktop auto"), project = path.join(run.root, "example"), temp = path.join(run.root, "temp");
  const file = path.join(project, "catalog.mjs"), added = path.join(project, "main.py");
  mkdirSync(project); mkdirSync(temp);
  if (scenario !== "new-file" && scenario !== "long-resume") writeFileSync(file, original);
  if (scenario === "python-repair") {
    mkdirSync(path.join(project,"tests"));
    writeFileSync(path.join(project,"tests","test_entry.py"),
      "import unittest, pathlib\nclass Check(unittest.TestCase):\n    def test_entry(self):\n        self.assertTrue(pathlib.Path('main.py').is_file())\n");
  }
  if (scenario === "delete") writeFileSync(path.join(project,"obsolete.txt"), "keep");
  if (scenario === "verified" || scenario === "failed-check") {
    const expected = scenario === "verified" ? 100 : 101;
    writeFileSync(path.join(project, "catalog.test.mjs"), "import assert from 'node:assert/strict'; import {total} from './catalog.mjs'; assert.equal(total([{unitCents:25,quantity:4}]),"+expected+");");
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(name.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: temp, TMP: temp });
  const launch = () => _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
  let app, clean = false;
  try {
    app = await launch();
    let page = await waitForFreshDesktop(app);
    const mock = readFileSync(path.resolve("tests/mock-model.mjs"), "utf8");
    await app.evaluate((_electron, {mock, scenario}) => {
      (0, eval)(mock);
      if (scenario !== "verified" && scenario !== "failed-check") globalThis.lcodexTestCommand = "Write-Output 'ready'";
      if (scenario === "python-repair") globalThis.lcodexTestCommand = "python -I -B -S -X utf8 -m unittest discover -s tests -v";
      if (scenario === "new-file" || scenario === "python-repair") globalThis.lcodexTestPatch = "*** Begin Patch\n*** Add File: main.py\n+print(42)\n*** End Patch";
      if (scenario === "long-resume") globalThis.lcodexTestPatch =
        "*** Begin Patch\n*** Add File: main.py\n+print(42)\n" + "+# movement step and bounding limits\n".repeat(150) + "*** End Patch";
      if (scenario === "delete") globalThis.lcodexTestPatch = "*** Begin Patch\n*** Delete File: obsolete.txt\n*** Add File: main.py\n+print(42)\n*** End Patch";
      if (scenario === "conflict") globalThis.lcodexTestPatch = "*** Begin Patch\n*** Add File: a.py\n+print(1)\n*** Add File: main.py\n+print(42)\n*** End Patch";
    }, {mock, scenario});
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await page.getByRole("button", { name: "选择项目", exact: true }).click();
    await page.getByRole("heading", { name: "一起构建 example" }).waitFor();
    const snapshot = async () => (await checked(page, {type:"snapshot"})).state;
    const state = await snapshot(), chatId = state.activeChatId, item = state.projects[0];
    assert.equal(state.autoApply, true);
    await checked(page, { type: "confirm-price", provider: "deepseek" });
    await checked(page, { type: "set-key", provider: "deepseek", key });
    if (scenario === "verified" || scenario === "failed-check") {
      await checked(page, { type: "set-test-command", projectId: item.id, command: verification, expectedRevision: item.settingsRevision });
    }
    await checked(page, { type: "set-mode", chatId, mode: "write" });
    await page.reload(); // Reflect the test setup sent directly over IPC.
    const toggle = () => page.getByRole("checkbox", {name:"自动写入项目", exact:true});
    assert.equal(await toggle().isChecked(), true);
    if (scenario === "manual") {
      await toggle().uncheck();
      await until(snapshot, s=>!s.autoApply, 5000, "manual setting");
    }
    if (scenario === "long-resume") {
      await checked(page, { type:"send", chatId, profile:"standard", text:"新增 main.py，保留以下说明。" + "初始说明。".repeat(1000) });
      const first = await until(snapshot, s=>!s.busy, 90000, "first turn timeout");
      assert.equal(first.chats[0].stats.autoApply,"applied",first.chats[0].error);
      assert.ok(readFileSync(added,"utf8").startsWith("print(42)"));
      await app.evaluate(() => {
        globalThis.lcodexTestCommand = "Get-Content -LiteralPath main.py -Encoding UTF8";
        globalThis.lcodexTestPatch = "*** Begin Patch\n*** Update File: main.py\n@@\n-print(42)\n+print(43)\n*** End Patch";
        globalThis.lcodexTestUsage = {input_tokens:29104,output_tokens:282,total_tokens:29386};
      });
      await checked(page, { type:"send", chatId, profile:"standard", text:"继续修改 main.py。" + "继续说明。".repeat(1450) });
    } else if (scenario === "python-repair") {
      await checked(page, { type:"send", chatId, profile:"standard", text:"修复 Python 项目的 main.py 并重跑测试。" });
    } else await checked(page, { type: "send", chatId, text: "修改合成示例并核对结果。" });
    if (scenario === "conflict") {
      await until(snapshot, s=>s.chats[0].tools.length>0, 30000, "first tool");
      writeFileSync(added, "user edit");
    }
    const end = await until(snapshot, s=>!s.busy, 100000, "turn timeout");
    const chat = end.chats.find(c=>c.id===chatId);
    assert.equal(chat.execution, "ended", chat.error ?? "task unfinished");
    assert.ok(chat.changes.length);
    if (scenario === "python-repair") {
      assert.deepEqual(chat.tools.map(t=>t.status),["failed","completed","completed"]);
      assert.equal(chat.verification,"passed", JSON.stringify(chat.tools.map(t=>[t.exitCode,t.output.slice(-200)])));
    }
    if (scenario === "verified" || scenario === "python-repair" || scenario === "new-file" || scenario === "long-resume") {
      assert.equal(chat.stats.autoApply,"applied",JSON.stringify([chat.verification,chat.tools.map(t=>t.status)]));
      assert.ok(chat.changes.every(c=>c.status==="applied"));
      await page.getByText(/已自动写入项目/).waitFor();
      if (scenario === "verified") assert.match(readFileSync(file, "utf8"), /item\.unitCents \* item\.quantity/);
      else {
        if (scenario === "long-resume") {
          assert.equal(readFileSync(added,"utf8").replaceAll("\r\n","\n").trimEnd(),
            ("print(43)\n" + "# movement step and bounding limits\n".repeat(150)).trimEnd());
          assert.deepEqual(chat.tools.slice(chat.stats.toolOffset).map(t=>t.status),["completed","completed","completed"]);
        } else assert.equal(readFileSync(added,"utf8").trim(),"print(42)");
        assert.ok(end.projects[0].files.includes("main.py"));
      }
      assert.equal((await checked(page,{type:"preview-project-undo",projectId:item.id})).undoPreview.status,"ready");
    } else {
      assert.ok(chat.changes.every(c=>c.status==="pending"));
      assert.equal(readFileSync(file,"utf8"),original);
      assert.equal(chat.stats.autoApply,({"failed-check":"checks",conflict:"conflict",delete:"delete"})[scenario]);
      if (scenario==="delete") {
        assert.equal(readFileSync(path.join(project,"obsolete.txt"),"utf8"),"keep");
        assert.equal(existsSync(added),false);
      }
      if (scenario==="conflict") {
        assert.equal(readFileSync(added,"utf8"),"user edit");
        assert.equal(existsSync(path.join(project,"a.py")),false);
      }
      if (scenario==="manual") {
        await app.close(); app = await launch(); page = await app.firstWindow();
        await toggle().waitFor();
        assert.equal(await toggle().isChecked(),false);
        await toggle().check();
        await until(snapshot,s=>s.autoApply,5000,"automatic setting");
        assert.equal((await snapshot()).chats[0].changes[0].status,"pending");
        assert.equal(readFileSync(file,"utf8"),original);
      }
    }
    await app.close(); app = undefined; clean = true;
  } finally {
    await stopAndCloseDesktop(app);
    if (clean) run.cleanup(); else console.log("Retained desktop auto fixture:", path.basename(run.root));
  }
});
}
