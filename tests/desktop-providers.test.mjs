import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";

const openaiKey = `sk-proj-${"synthetic".repeat(30)}`, deepseekKey = "sk-synthetic-deepseek-test-only-key";
const source = "export function total(items) { return items.reduce((sum, item) => sum + item.unitCents, 0); }\n";
const command = "& 'C:/nvm4w/nodejs/node.exe' --preserve-symlinks --preserve-symlinks-main --test; exit $LASTEXITCODE";
const snapshot = page => page.evaluate(() => window.lcodex.request({ type: "snapshot" }));
const currentChat = reply => reply.state.chats.find(chat => chat.id === reply.state.activeChatId);
async function request(page, command) {
  const reply = await page.evaluate(command => window.lcodex.request(command), command);
  assert.equal(reply.ok, true, reply.code); return reply;
}
async function waitTask(page) {
  const deadline = Date.now() + 100_000;
  while (Date.now() < deadline) {
    const reply = await snapshot(page), chat = currentChat(reply);
    if (!reply.state.busy && !["idle", "running", "waiting", "stopping"].includes(chat.execution)) {
      assert.equal(chat.execution, "ended", JSON.stringify({ code: chat.error, state: chat.execution }));
      return chat;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("DESKTOP_PROVIDER_TASK_TIMEOUT");
}
async function mock(app) {
  // Reuse the unchanged DeepSeek fixture's tool scenario; only the transport
  // envelope is replaced here. No request leaves this Electron process.
  await app.evaluate((_electron, source) => { (0, eval)(source); }, readFileSync("tests/mock-model.mjs", "utf8"));
  await app.evaluate((_electron, key) => {
    const fixtureFetch = globalThis.fetch;
    globalThis.providerRequests = [];
    globalThis.fetch = async (url, init) => {
      if (url !== "https://api.openai.com/v1/responses" || init.headers.Authorization !== `Bearer ${key}`) throw new Error("TEST_PROVIDER_OR_KEY_MISMATCH");
      const body = JSON.parse(init.body);
      if (body.model !== "gpt-6.2-astra" || body.service_tier !== "default" || body.store !== false || body.prompt_cache_options?.mode !== "explicit" || body.include?.[0] !== "reasoning.encrypted_content") throw new Error("TEST_OPENAI_ENVELOPE_MISMATCH");
      const reasoning = body.input.filter(item => item.type === "reasoning");
      if (reasoning.some(item => !item.encrypted_content?.startsWith("synthetic-final-"))) throw new Error("TEST_REASONING_NOT_PRESERVED");
      globalThis.providerRequests.push({ reasoning: reasoning.length, roles: body.input.map(item => item.role).filter(Boolean), bytes: Buffer.byteLength(init.body) });
      if (globalThis.holdNextProviderRequest) {
        globalThis.holdNextProviderRequest = false;
        await new Promise(resolve => { globalThis.releaseProviderRequest = resolve; });
      }
      if (globalThis.compactionFixturePhase) {
        const phase = globalThis.compactionFixturePhase;
        globalThis.compactionFixturePhase = null;
        const serialized = JSON.stringify(body.input);
        const marker = "USER_LATEST_SNAPSHOT";
        const summarized = "COMPACTED_REFERENCE_USER_LATEST_SNAPSHOT";
        if (phase === "compact" && (body.tools.length !== 0 || !body.input.some(item => item.type === "function_call_output" && String(item.output).includes(marker)))) throw new Error("TEST_COMPACTION_SOURCE_MISMATCH");
        if (phase === "continue" && (!serialized.includes(summarized) || body.input.some(item => item.type === "function_call_output" && String(item.output).includes(marker)))) throw new Error("TEST_COMPACTION_RESUME_MISMATCH");
        const text = phase === "compact" ? summarized : `已从摘要续聊：${marker}`;
        const part = { type: "output_text", text, annotations: [] };
        const item = { id: `msg-${crypto.randomUUID()}`, type: "message", role: "assistant", status: "completed", content: [part] };
        const response = { id: `mock-${crypto.randomUUID()}`, object: "response", status: "completed", model: body.model, output: [item], usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80 } };
        const events = [
          { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
          { type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } },
          { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { ...part, text: "" } },
          { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
          { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
          { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ];
        return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
      }
      const response = await fixtureFetch("https://api.deepseek.com/responses", { ...init, body: JSON.stringify({ ...body, model: "deepseek-flash" }) });
      const events = (await response.text()).trim().split("\n\n").map(frame => JSON.parse(frame.split("\ndata: ")[1]));
      const item = { id: `reason-${crypto.randomUUID()}`, type: "reasoning", summary: [], content: null, encrypted_content: `synthetic-final-${crypto.randomUUID()}` };
      for (const event of events) {
        if (event.output_index !== undefined) event.output_index++;
        if (event.response) { event.response.model = "gpt-6.2-astra"; if (event.response.status === "completed") event.response.output.unshift(item); }
      }
      events.splice(1, 0, { type: "response.output_item.added", output_index: 0, item: { ...item, encrypted_content: "synthetic-intermediate" } }, { type: "response.output_item.done", output_index: 0, item });
      return new Response(events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    };
  }, openaiKey);
}

test("two providers retain separate keys/budgets and OpenAI runs real protected tools, review and resumed history", { timeout: 240_000 }, async () => {
  const run = createRunDirectory("desktop providers"), project = path.join(run.root, "catalog project");
  mkdirSync(project); mkdirSync(path.join(project, "test")); mkdirSync(path.join(run.root, "temp"));
  writeFileSync(path.join(project, "catalog.mjs"), source);
  writeFileSync(path.join(project, "package.json"), '{"name":"providers-fixture","type":"module","private":true}');
  writeFileSync(path.join(project, "test/catalog.test.mjs"), "import test from 'node:test'; import assert from 'node:assert/strict'; import {total} from '../catalog.mjs'; test('quantity',()=>assert.equal(total([{unitCents:25,quantity:4}]),100));\n");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].includes(key.toUpperCase())));
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  let app, clean = false;
  try {
    app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env });
    let page = await waitForFreshDesktop(app, { manualReview: true });
    await mock(app);
    await app.evaluate(({ dialog }, directory) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [directory] }); }, project);
    await request(page, { type: "choose-project" });
    const oldChat = currentChat(await snapshot(page));
    await request(page, { type: "set-key", provider: "deepseek", key: deepseekKey });
    const originalKey = readFileSync(path.join(run.root, "desktop/deepseek.bin"));
    const originalBudget = readFileSync(path.join(run.root, "test-budget.jsonl"), "utf8");
    await request(page, { type: "new-chat", projectId: oldChat.projectId });
    const picker = page.locator(".model-picker");
    const menu = page.getByRole("group", { name: "选择模型" });
    await picker.click();
    assert.deepEqual(await menu.locator("[aria-pressed]").allTextContents(), ["DeepSeek Flash", "GPT-6.2 Astra"]);
    await page.keyboard.press("Escape");
    assert.equal(await picker.getAttribute("aria-expanded"), "false");
    await picker.click();
    await menu.getByRole("button", { name: "GPT-6.2 Astra" }).click();
    await picker.filter({ hasText: "GPT-6.2 Astra" }).waitFor();
    assert.equal((await snapshot(page)).state.budget.currency, "USD");
    await picker.click();
    await menu.getByRole("button", { name: "DeepSeek Flash" }).click();
    await picker.filter({ hasText: "DeepSeek Flash" }).waitFor();
    assert.equal((await snapshot(page)).state.budget.currency, "CNY");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByLabel("当前聊天模型").selectOption("openai");
    await page.getByLabel("OpenAI API Key", { exact: true }).fill(openaiKey);
    await page.getByRole("button", { name: "保存密钥", exact: true }).click();
    await page.getByText("密钥已加密保存", { exact: true }).waitFor();
    assert.equal(await page.getByLabel("OpenAI API Key").inputValue(), "");
    assert.equal(readFileSync(path.join(run.root, "desktop/openai.bin")).includes(Buffer.from(openaiKey)), false);
    assert.equal((await snapshot(page)).state.budget.configured, false);
    assert.equal(existsSync(path.join(run.root, "desktop/openai-usage-usd.jsonl")), false);
    for (const stale of [{ type: "set-key", key: deepseekKey }, { type: "delete-key", provider: "deepseek" }, { type: "configure-budget", provider: "deepseek", totalMicros: 5_000_000, trialMicros: 1_000_000 }]) {
      assert.equal((await page.evaluate(command => window.lcodex.request(command), stale)).code, "PROVIDER_CHANGED");
    }
    await page.getByLabel("累计预算上限（美元）").fill("5");
    await page.getByLabel("单任务上限（美元）").fill("2");
    await page.getByRole("button", { name: "确认并启用预算", exact: true }).click();
    await page.getByRole("button", { name: "保存预算上限", exact: true }).waitFor();
    const priceFile = path.join(run.root, "desktop/openai-pricing.json");
    const previousPrice = JSON.stringify({ reference: "gpt-6.2-astra:2026-11-25:USD:input-8:output-40:standard:no-cache-writes",
      confirmedOn: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()) });
    writeFileSync(priceFile, previousPrice);
    assert.equal((await page.evaluate(() => window.lcodex.request({ type: "check-connection", provider: "openai" }))).code, "PRICE_REVIEW_REQUIRED");
    assert.equal(await app.evaluate(() => globalThis.providerRequests.length), 0);
    assert.equal(readFileSync(priceFile, "utf8"), previousPrice);
    await page.getByText(/实际输入超过 272,000 tokens/).waitFor();
    await page.getByRole("button", { name: "已核对今日价格与上述记录一致", exact: true }).click();
    const connecting = await request(page, { type: "check-connection", provider: "openai" });
    assert.equal(connecting.connectionProvider, "openai");
    assert.equal(connecting.state.budget.currency, "USD");
    await request(page, { type: "set-test-command", projectId: oldChat.projectId, command });
    const openaiChat = currentChat(await snapshot(page));
    await request(page, { type: "set-mode", chatId: openaiChat.id, mode: "write" });
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await app.evaluate(() => { globalThis.holdNextProviderRequest = true; });
    await request(page, { type: "send", chatId: openaiChat.id, text: "修复数量计算并验证（模拟模型，实际引擎）" });
    await request(page, { type: "select-chat", chatId: oldChat.id });
    assert.equal((await snapshot(page)).state.busy, true);
    assert.equal((await page.evaluate(chatId => window.lcodex.request({ type: "send", chatId, text: "must not run" }), oldChat.id)).code, "TASK_ALREADY_RUNNING");
    await request(page, { type: "select-chat", chatId: openaiChat.id });
    await page.waitForFunction(async () => (await window.lcodex.request({ type: "snapshot" })).state.chats.some(chat => chat.execution === "running"));
    // Wait for the held model boundary without depending on tool timing.
    const deadline = Date.now() + 40_000;
    while (!await app.evaluate(() => !!globalThis.releaseProviderRequest)) { assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 100)); }
    try {
      await page.getByLabel("最近请求预检").waitFor({ timeout: 10_000 });
      const runningTitle = currentChat(await snapshot(page)).title;
      await page.locator(".chat-row").and(page.getByRole("button", { name: oldChat.title, exact: true })).click({ timeout: 10_000 });
      assert.equal(currentChat(await snapshot(page)).requestContext, undefined);
      await page.getByLabel("最近请求预检").waitFor({ state: "hidden", timeout: 10_000 });
      await page.locator(".chat-row").and(page.getByRole("button", { name: runningTitle, exact: true })).click({ timeout: 10_000 });
    } finally { await app.evaluate(() => globalThis.releaseProviderRequest?.()); }
    let chat = await waitTask(page);
    assert.equal(chat.verification, "passed"); assert.equal(chat.baselineExit, 1); assert.equal(chat.changes.length, 1);
    await page.locator(".message-label").filter({ hasText: "GPT-6.2 Astra" }).first().waitFor();
    assert.equal(readFileSync(path.join(project, "catalog.mjs"), "utf8"), source);
    assert.equal((await page.evaluate(() => window.lcodex.request({ type: "set-provider", provider: "deepseek" }))).code, "CHAT_MODEL_LOCKED");
    await picker.click();
    assert.ok(await menu.getByRole("button", { name: "DeepSeek Flash" }).isDisabled());
    await menu.getByRole("button", { name: "新建聊天切换模型" }).waitFor();
    await page.keyboard.press("Escape");
    const historyStats = await app.evaluate(() => globalThis.providerRequests);
    assert.ok(historyStats.some(item => item.reasoning >= 2));
    assert.ok(historyStats.some(item => item.roles.includes("developer")));
    const firstEnvelope = chat.requestContext;
    assert.equal(firstEnvelope.serializedBytes, historyStats.at(-1).bytes);
    assert.equal(firstEnvelope.maxBytes, 262_144);
    assert.equal(firstEnvelope.maxInputTokens, 922_000);
    assert.ok(firstEnvelope.estimatedInputTokenUpperBound > firstEnvelope.serializedBytes);
    assert.equal(firstEnvelope.blockedReason, undefined);
    assert.equal(firstEnvelope.blocked, false);
    const taskContext = runId => JSON.parse(readFileSync(path.join(run.root, "desktop", "tasks", chat.id, "turns", runId, "task-budget.json"), "utf8"));
    const firstBudget = taskContext(firstEnvelope.runId);
    const ledgerBefore = readFileSync(path.join(run.root, "desktop/openai-usage-usd.jsonl"), "utf8");
    assert.equal(ledgerBefore.trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.type === "reserve" && entry.trial === firstBudget.trialId).length, firstEnvelope.requestOrdinal);
    await app.close();
    app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env }); page = await app.firstWindow();
    await page.getByRole("button", { name: "核对并重开审阅", exact: true }).waitFor();
    await request(page, { type: "reopen-review", chatId: chat.id });
    assert.equal(readFileSync(path.join(run.root, "desktop/openai-usage-usd.jsonl"), "utf8"), ledgerBefore);
    chat = currentChat(await snapshot(page));
    assert.equal(chat.provider, "openai"); assert.equal(chat.model, "gpt-6.2-astra");
    assert.deepEqual(chat.requestContext, firstEnvelope);
    await request(page, { type: "apply", chatId: chat.id, reviewId: chat.reviewId, files: ["catalog.mjs"] });
    assert.match(readFileSync(path.join(project, "catalog.mjs"), "utf8"), /unitCents \* item.quantity/);
    await mock(app); writeFileSync(path.join(project, "latest-note.txt"), "USER_LATEST_SNAPSHOT\n");
    await request(page, { type: "set-mode", chatId: chat.id, mode: "read" });
    await request(page, { type: "send", chatId: chat.id, text: "CONTINUE_AFTER_RESTART：读取最新备注，只读。" });
    chat = await waitTask(page);
    assert.match(chat.tools.at(-1).output, /USER_LATEST_SNAPSHOT/);
    assert.notEqual(chat.requestContext.runId, firstEnvelope.runId, "A user-submitted follow-up starts its own task while reusing chat history");
    assert.notEqual(taskContext(chat.requestContext.runId).trialId, firstBudget.trialId);
    assert.ok((await app.evaluate(() => globalThis.providerRequests))[0].reasoning > 0);
    const contextBeforeCompact = taskContext(chat.requestContext.runId);
    const historyRoot = path.join(run.root, "desktop", "tasks", chat.id);
    const sourceOutcome = readFileSync(path.join(historyRoot, "outcome.json"));
    const ledgerFile = path.join(run.root, "desktop", "openai-usage-usd.jsonl");
    const useOf = trial => readFileSync(ledgerFile, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(entry => entry.type === "reserve" && entry.trial === trial).length;
    const usedBefore = useOf(contextBeforeCompact.trialId);
    await app.evaluate(() => { globalThis.compactionFixturePhase = "compact"; });
    await page.getByRole("button", { name: "压缩本次历史", exact: true }).click();
    try { await page.getByText("历史摘要已保存，下一次发送将使用摘要继续。", { exact: true }).waitFor({ timeout: 35_000 }); }
    catch (error) { throw new Error((await page.getByRole("alert").textContent({ timeout: 1000 }).catch(() => null)) ?? "TEST_COMPACTION_ALIAS_TIMEOUT", { cause: error }); }
    assert.deepEqual(readFileSync(path.join(historyRoot, "outcome.json")), sourceOutcome);
    assert.deepEqual(taskContext(chat.requestContext.runId), contextBeforeCompact);
    assert.equal(useOf(contextBeforeCompact.trialId), usedBefore + 1);
    const bookmark = JSON.parse(readFileSync(path.join(historyRoot, "history-compaction.json"), "utf8"));
    assert.notEqual(bookmark.sourceThreadId, bookmark.threadId);
    const sourcePath = path.join(historyRoot, "home", bookmark.proof.sourceRelativePath);
    const unchangedSource = readFileSync(sourcePath);
    await app.close();
    const owner = JSON.parse(readFileSync(path.join(historyRoot, "history-compaction-owner.json"), "utf8"));
    assert.match(owner.control, /^turns\/[a-f0-9-]{36}\/compactions\/[a-f0-9-]{36}\/owner-[a-f0-9-]{36}$/);
    const certificate = path.join(historyRoot, owner.control, "result.json");
    const retainedCertificate = path.join(historyRoot, owner.control, "test-retained-result.json");
    assert.equal(JSON.parse(readFileSync(certificate, "utf8")).processesEnded, true);
    renameSync(certificate, retainedCertificate);
    app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env }); page = await app.firstWindow();
    await page.getByRole("button", { name: "核对压缩进程", exact: true }).waitFor();
    await mock(app);
    const ledgerAtRestart = readFileSync(ledgerFile);
    try {
      for (const attempt of [{ type: "send", text: "Must wait for owner evidence" }, { type: "compact-history" }, { type: "delete-chat" }]) {
        const reply = await page.evaluate(command => window.lcodex.request(command), { chatId: chat.id, ...attempt });
        assert.equal(reply.code, "COMPACTION_OWNER_UNKNOWN");
      }
      assert.equal(await app.evaluate(() => globalThis.providerRequests.length), 0);
      assert.deepEqual(readFileSync(ledgerFile), ledgerAtRestart);
      assert.deepEqual(readFileSync(path.join(historyRoot, "outcome.json")), sourceOutcome);
      assert.deepEqual(readFileSync(sourcePath), unchangedSource);
    } finally { renameSync(retainedCertificate, certificate); }
    await page.getByRole("button", { name: "核对压缩进程", exact: true }).click();
    await page.getByText("历史摘要已保存，下一次发送将使用摘要继续。", { exact: true }).waitFor();
    await app.evaluate(() => { globalThis.compactionFixturePhase = "continue"; });
    await request(page, { type: "send", chatId: chat.id, text: "从已压缩的历史继续，不运行工具。" });
    chat = await waitTask(page);
    assert.ok(chat.messages.some(item => item.role === "assistant" && item.text.trim() === "已从摘要续聊：USER_LATEST_SNAPSHOT"));
    assert.equal(chat.historyCompacted, undefined);
    assert.deepEqual(readFileSync(sourcePath), unchangedSource);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByLabel("累计预算上限（美元）").fill("0.25");
    await page.getByLabel("单任务上限（美元）").fill("0.25");
    await page.getByRole("button", { name: "保存预算上限", exact: true }).click();
    await page.waitForFunction(async () => (await window.lcodex.request({ type: "snapshot" })).state.budget.limit === 0.25);
    const usdFile = ledgerFile;
    const boundedBytes = readFileSync(usdFile, "utf8");
    const callCount = async () => app.evaluate(() => globalThis.providerRequests.length);
    const beforeCap = await callCount();
    const blocked = await page.evaluate(() => window.lcodex.request({ type: "check-connection", provider: "openai" }));
    assert.equal(blocked.code, "BUDGET_TOTAL_LIMIT");
    assert.equal(await callCount(), beforeCap);
    assert.equal(readFileSync(usdFile, "utf8"), boundedBytes);
    await page.getByRole("button", { name: "不设应用金额上限", exact: true }).click();
    await page.getByRole("button", { name: "恢复并保存金额上限", exact: true }).waitFor();
    assert.equal((await snapshot(page)).state.budget.amountUncapped, true);
    const verifiedAboveCap = await request(page, { type: "check-connection", provider: "openai" });
    assert.equal(verifiedAboveCap.connectionVerified, true);
    assert.equal(await callCount(), beforeCap + 1);
    const uncappedBytes = readFileSync(usdFile, "utf8");
    assert.ok(uncappedBytes.startsWith(boundedBytes), "The OpenAI settings transition and mock request extend the existing ledger");

    await app.close();
    app = await _electron.launch({ executablePath: electronPath, args: ["."], cwd: path.resolve("."), env }); page = await app.firstWindow();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "恢复并保存金额上限", exact: true }).waitFor();
    assert.equal(readFileSync(usdFile, "utf8"), uncappedBytes);
    await page.getByLabel("累计预算上限（美元）").fill("5");
    await page.getByLabel("单任务上限（美元）").fill("2");
    await page.getByRole("button", { name: "恢复并保存金额上限", exact: true }).click();
    await page.getByRole("button", { name: "保存预算上限", exact: true }).waitFor();
    const restoredState = await snapshot(page);
    assert.equal(restoredState.state.budget.amountUncapped, undefined);
    assert.equal(restoredState.state.budget.committed, verifiedAboveCap.state.budget.committed);
    assert.deepEqual(readFileSync(path.join(run.root, "desktop/deepseek.bin")), originalKey);
    assert.equal(readFileSync(path.join(run.root, "test-budget.jsonl"), "utf8"), originalBudget);
    assert.equal(JSON.stringify(await snapshot(page)).includes(openaiKey), false);
    clean = true;
  } finally { await stopAndCloseDesktop(app); if (clean) run.cleanup(); else console.log("Retained provider test:", path.basename(run.root)); }
});
