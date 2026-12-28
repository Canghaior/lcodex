import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { _electron } from "playwright-core";
import electronPath from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { stopAndCloseDesktop, waitForFreshDesktop } from "./desktop-helpers.mjs";
import { responseFor } from "./plan-c-fixtures.mjs";
import { initial, goal, rules, page as dashboardPage } from "./vision-dashboard.mjs";
import { parseTheme } from "./dashboard-css.mjs";

// Optional replay of a validated synthetic result. Only numeric/color values
// can flow into simulated tool calls. The expected result stays independent.
function replayTheme(name) {
  if (!name) return goal;
  assert.match(name,/^dashboard-flow-[a-f0-9-]{36}$/);
  const file=path.resolve(".local/reports",name,"index.html");
  assert.equal(realpathSync.native(file),file);
  assert.ok(statSync(file).size<65536);
  const html=readFileSync(file,"utf8");
  const theme=parseTheme(html.match(/:root\{[^}]+\}/)?.[0]??"");
  assert.equal(html,dashboardPage(theme));
  return theme;
}

async function regionFixture(count) {
  const groups=[["rail","header","pad","gap","nav","page"],["tile","radius","paper","ink"],["plot","side","bars","accent"],["row"]];
  const lines=theme=>groups.map(keys=>rules(theme).split(";").filter(v=>keys.includes(v.slice(2,v.indexOf(":")))).join(";")+";");
  const before=lines(initial), after=lines(goal);
  const edits=lines(replayTheme(process.env.LCODEX_DASHBOARD_RESULT));
  const html=rows=>dashboardPage(initial).replace(rules(initial),"\n"+rows.join("\n")+"\n")+"\n";
  const command="if ((Get-Content -Raw index.html) -match '--rail:216px;--header:72px;--pad:28px;--gap:20px;') { exit 0 } else { exit 1 }";
  const wires=[];
  async function push(body,truncate=false) {
    const n=wires.length+1;
    const raw=await responseFor({id:"r"+n,status:"completed",...(body.name?{call_id:"tool"+n}:{}),...body},n,truncate).text();
    wires.push(truncate ? raw.replace('"status":"incomplete"','"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}') : raw);
  }
  const check=()=>push({type:"function_call",name:"exec_command",arguments:JSON.stringify({cmd:command})});
  await check();
  for(let i=0;i<count;i++) {
    const edit=line=>({type:"custom_tool_call",name:"apply_patch",
      input:"*** Begin Patch\n*** Update File: index.html\n@@\n-"+before[i]+"\n+"+line+"\n*** End Patch"});
    if(i<2) await push(edit("DISCARDED"),true);
    await push(edit(edits[i]));
    await check();
  }
  await push({type:"message",role:"assistant",content:[{type:"output_text",text:"已分区修改，待核对。",annotations:[]}]});
  return {original:html(before),expected:html([...after.slice(0,count),...before.slice(count)]),command,wires,count};
}

const verify = "if ((Get-Content -Raw index.html) -match 'blue') { exit 0 } else { exit 1 }";
async function codingReplies(deepseek) {
  const list = [];
  for (let i = 1; i <= 4; i++) {
    const item = i === 4 ? { id: "final", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "已生成蓝色标题，待审阅。", annotations: [] }] } :
      i === 2 ? { id: "edit", call_id: "patch", type: "custom_tool_call", name: "apply_patch", status: "completed",
        input: "*** Begin Patch\n*** Update File: index.html\n@@\n-<h1>Hello</h1>\n+<h1 style=\"color:blue\">Hello</h1>\n*** End Patch" } :
      { id: "cmd" + i, call_id: "c" + i, type: "function_call", name: "exec_command", status: "completed", arguments: JSON.stringify({ cmd: verify }) };
    if (deepseek) { list.push(await responseFor(item,i).text()); continue; }
    const events = (await responseFor(item, i).text()).trim().split("\n\n").map(s => JSON.parse(s.split("\ndata: ")[1]));
    for (const event of events) {
      if (event.response) event.response.model = "gpt-6.2-astra";
      for (const part of [event.item, ...(event.response?.output ?? [])]) {
        if (part?.type === "reasoning") part.encrypted_content = "synthetic-reason-" + i;
      }
    }
    list.push(events.map(event => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
  }
  return list;
}

for (const scenario of ["deepseek","openai","regions"]) test(scenario+" image studio: confirm, crop, view, screenshot to isolated code, reopen and delete", {timeout:160000}, async () => {
  const provider=scenario==="regions"?"deepseek":scenario;
  // Development scope allows eight requests. Personal packaged profiles can
  // also exercise the two remaining areas. All responses are synthetic.
  const fixture=scenario==="regions"?await regionFixture(process.env.LCODEX_MEDIA_PACKAGE?4:2):undefined;
  const original=fixture?.original??"<h1>Hello</h1>\n";
  const deepseek = provider==="deepseek";
  const run = createRunDirectory("image studio"), project = path.join(run.root, "web"), exported = path.join(run.root, "drawing.png");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ["PATH","SYSTEMROOT","WINDIR","COMSPEC","PATHEXT","USERPROFILE","APPDATA","LOCALAPPDATA"].includes(key.toUpperCase())));
  mkdirSync(project); mkdirSync(path.join(run.root, "temp"));
  const source = path.join(project, "index.html");
  writeFileSync(source, original);
  Object.assign(env, { LCODEX_DESKTOP_TEST_ROOT: run.root, TEMP: path.join(run.root, "temp"), TMP: path.join(run.root, "temp") });
  const packaged = process.env.LCODEX_MEDIA_PACKAGE;
  const profile = path.join(run.root, "desktop");
  if (packaged) {
    assert.ok(packaged.startsWith(path.resolve(".local/releases-")) && packaged.endsWith("win-unpacked\\lcodex.exe"));
    mkdirSync(profile);
  }
  const launch = () => _electron.launch({ executablePath: packaged || electronPath,
    args: packaged ? ["--user-data-dir=" + profile] : ["."], cwd: packaged ? run.root : path.resolve("."), env });
  let app, page, passed = false, failure;
  const invoke = command => page.evaluate(data => window.lcodex.request(data), command);
  const request = async command => { const r = await invoke(command); assert.equal(r.ok, true, r.code); return r; };
  const state = async () => (await request({type:"snapshot"})).state;
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click({timeout:8000});
  try {
    app = await launch(); page = await waitForFreshDesktop(app); page.setDefaultTimeout(8000);
    // Prepare the fixture outside the renderer. The actual import, crop,
    // mask, measurement and export still exercise the product's canvas.
    const png = await app.evaluate(({ nativeImage }) => {
      const bitmap = Buffer.alloc(1024 * 1024 * 4);
      bitmap.fill(Buffer.from([255, 0, 0, 255]), 0, 1024 * 256 * 4);
      return nativeImage.createFromBitmap(bitmap, { width: 1024, height: 1024 }).toPNG().toString("base64");
    });
    await app.evaluate(({ dialog }, {project, exported, png, wires, deepseek}) => {
      dialog.showOpenDialog = async () => ({canceled:false, filePaths:[project]});
      dialog.showSaveDialog = async () => ({canceled:false, filePath:globalThis.savePath ?? exported});
      let confirmations = 0;
      dialog.showMessageBox = async () => ({ response: Number(++confirmations > 1) });
      globalThis.seen = [];
      globalThis.guidance = [];
      let firstLookup = true;
      globalThis.fetch = async (url, init) => {
        if (!url.startsWith(deepseek?"https://api.deepseek.com/":"https://api.openai.com/v1/") || !init.headers.Authorization.startsWith("Bearer sk-synthetic-")) throw Error("TEST_DENIED");
        if (init.method === "GET" && url.includes("/models")) {
          if (firstLookup) {
            firstLookup = false;
            return Response.json({error:{code:"expired_secret_key"}},{status:401});
          }
          return Response.json(deepseek?{data:[{id:"deepseek-flash"}]}:{id:url.split("/").pop()});
        }
        if (url.endsWith("/images/edits") || url.endsWith("/images/generations")) {
          const edit = url.endsWith("/edits"), data = edit ? Object.fromEntries(init.body) : JSON.parse(init.body);
          if (data.model !== "gpt-image-2.6-flare" || data.size !== "1024x1024" || Number(data.n) !== 1 ||
            edit && data["image[]"]?.type !== "image/png") throw Error("TEST_BAD_IMAGE");
          globalThis.seen.push(edit ? "edit" : "generate");
          return Response.json({data:[{b64_json:png}], usage:{input_tokens:70, output_tokens:800, input_tokens_details:{text_tokens:20,image_tokens:50}}});
        }
        const body = JSON.parse(init.body);
        const model=deepseek?(body.stream?"deepseek-v4-pro":"deepseek-flash"):"gpt-6.2-astra";
        if (body.model !== model || body.store !== false) throw Error("TEST_BAD_TEXT");
        if (body.stream === false) {
          if (body.tools.length || !body.input[0].content[1].image_url.startsWith("data:image/png;base64,")) throw Error("TEST_BAD_VISION");
          globalThis.seen.push("vision");
          return Response.json({status:"completed",output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"蓝色标题 VISUAL_SAMPLE"}]}],
            usage:{input_tokens:400,output_tokens:100}});
        }
        if (init.body.includes("data:image/") || !init.body.includes("VISUAL_SAMPLE")) throw Error("TEST_BAD_HANDOFF");
        globalThis.seen.push("code");
        globalThis.guidance.push(body.input.at(-1).content);
        return new Response(wires.shift(), {headers:{"content-type":"text/event-stream"}});
      };
    }, {project, exported, png, wires:fixture?.wires??await codingReplies(deepseek), deepseek});
    const first = (await request({type:"choose-project"})).state;
    const chatId = first.activeChatId, projectId = first.projects[0].id;
    assert.equal((await invoke({ type:"media-run",provider:"openai",chatId,mode:"view",prompt:"",png })).code, "PROVIDER_CHANGED");
    if (!deepseek) await request({type:"set-provider",provider});
    await request({type:"set-key",provider,key:"sk-synthetic-image-test-local"});
    if (!deepseek || packaged) await request({type:"configure-budget",provider,totalMicros:10000000,trialMicros:1000000});
    await request({type:"set-test-command",projectId,command:fixture?.command??verify});
    await click("设置");
    await click("已核对今日价格与上述记录一致");
    await click("关闭设置");
    await click("图片工作台");
    await page.locator('input[type="file"]').setInputFiles({ name:"fixture.png", mimeType:"image/png", buffer:Buffer.from(png,"base64") });
    const canvas = page.getByLabel("待发送图片");
    await canvas.waitFor();
    const box = await canvas.boundingBox();
    await page.mouse.move(box.x+5,box.y+5); await page.mouse.down();
    await page.mouse.move(box.x+box.width*0.8,box.y+box.height*0.8); await page.mouse.up();
    await page.waitForFunction(() => document.querySelector("canvas")?.width < 1024);
    await click("遮挡");
    const crop = await canvas.boundingBox();
    await page.mouse.move(crop.x+3,crop.y+3); await page.mouse.down();
    await page.mouse.move(crop.x+crop.width/2,crop.y+crop.height/2); await page.mouse.up();
    await page.waitForFunction(() => document.querySelector("canvas").getContext("2d").getImageData(100,100,1,1).data[0] === 19);
    await click("分析图片");
    await page.getByText("已取消，图片未发送。").waitFor();
    assert.equal((await state()).budget.committed, 0);
    await click("分析图片");
    await page.getByText(/密钥已过期.*未占用预算/).waitFor();
    assert.equal((await state()).budget.committed, 0);
    assert.equal((await state()).budget.pending, 0);
    assert.deepEqual(await app.evaluate(() => globalThis.seen), []);
    await click("分析图片");
    await page.getByText("蓝色标题 VISUAL_SAMPLE").waitFor();
    let saved;
    await click("图片工作台");
    if (deepseek) {
      assert.equal(await button("生图").count(),0);
      assert.equal(await button("改图").count(),0);
      assert.equal((await state()).budget.currency,"CNY");
      assert.equal((await state()).budget.committed,(400*2+100*8)/1e6);
      await page.getByText("DeepSeek Flash",{exact:true}).first().waitFor();
      const capture=theme=>app.evaluate(async({BrowserWindow},html)=>{
        const w=new BrowserWindow({show:false,width:1280,height:880,useContentSize:true,
          webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,partition:"dashboard-test"}});
        try {
          const ready=new Promise(resolve=>w.once("ready-to-show",resolve));
          await w.loadURL("data:text/html;charset=utf-8,"+encodeURIComponent(html));
          await ready;
          return (await w.webContents.capturePage()).toPNG().toString("base64");
        } finally { w.destroy(); }
      },dashboardPage(theme));
      const dashboard=await capture(goal);
      await page.locator('input[type="file"]').setInputFiles({ name:"page.png",mimeType:"image/png",buffer:Buffer.from(dashboard,"base64") });
      await canvas.waitFor();
      const before=(await state()).budget.committed;
      await page.locator(".local-measure summary").click();
      await page.locator(".sample-colors").getByText("#142940").waitFor();
      assert.equal((await state()).budget.committed,before);
      await page.locator(".local-measure summary").click();
      if(fixture) {
        await click("截图改代码");
        await page.getByLabel("图片描述").fill("仅调整卡片");
        await click("本机对比当前页面截图");
        const choose=base64=>page.getByLabel("当前页面截图",{exact:true}).setInputFiles({
          name:"private-comparison.png",mimeType:"image/png",buffer:Buffer.from(base64,"base64")});
        await choose(png);
        await page.getByText(/预览尺寸不一致/).waitFor();
        assert.equal(await button("提取修改要求").count(),0);
        await choose(dashboard);
        const adopt=button("把所选差异加入修改草稿");
        await adopt.waitFor();
        assert.ok(await adopt.isDisabled());
        await choose(await capture(initial));
        await page.locator(".region-list button").filter({hasText:"第 1 行"}).click();
        await click("目标截图"); await click("当前截图");
        assert.equal(await page.locator(".region-list button").count(),6);
        await page.locator(".comparison .media-text").getByText(/当前候选[\s\S]*目标候选/).waitFor();
        await adopt.click();
        const input=page.getByLabel("输入任务",{exact:true});
        await page.waitForFunction(()=>document.querySelector('textarea[aria-label="输入任务"]').value.includes("所选区域"));
        const text=await input.inputValue();
        assert.match(text,/仅调整卡片[\s\S]*第 1 行 · 4 列/);
        assert.doesNotMatch(text,/private-comparison|data:image|base64/);
        assert.equal((await state()).budget.committed,before);
        assert.deepEqual(await app.evaluate(()=>globalThis.seen),["vision"]);
        assert.equal(readFileSync(source,"utf8"),original);
        await input.fill("");
        await click("图片工作台");
        await page.getByLabel("选择图片文件").setInputFiles({name:"page.png",mimeType:"image/png",buffer:Buffer.from(dashboard,"base64")});
        await canvas.waitFor();
      }
    } else {
      await click("生图");
      await page.getByLabel("图片描述").fill("测试图"); await click("生成图片");
      await button("原图另存为").waitFor(); await click("原图另存为");
      await page.getByText("已保存到新文件。").waitFor();
      saved = readFileSync(exported);
      assert.equal(saved.subarray(0,8).toString("hex"), "89504e470d0a1a0a");
      const firstImage = (await state()).chats[0].messages.find(m=>m.media?.digest).id;
      assert.equal((await invoke({ type:"media-export", chatId, messageId:firstImage })).code, "MEDIA_EXPORT_FAILED");
      await app.evaluate((_,file)=>{globalThis.savePath=file;},path.join(project,"outside.png"));
      assert.equal((await invoke({ type:"media-export",chatId,messageId:firstImage })).code, "MEDIA_EXPORT_LOCATION");
      assert.ok(!existsSync(path.join(project,"outside.png")));
      await page.getByLabel("图片描述").fill("换成蓝色"); await click("生成修改版");
      await page.waitForFunction(() => document.querySelectorAll(".media-links").length === 3);
    }
    await click("截图改代码"); await page.getByLabel("图片描述").fill(fixture?"按区域调整仪表盘样式":"调整首页标题"); await click("提取修改要求");
    if (deepseek) {
      await page.locator(".media-measurements summary").click();
      await page.locator(".media-measurements .media-text").waitFor();
    }
    await click("转为修改任务草稿");
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="输入任务"]').value.includes("VISUAL_SAMPLE"));
    assert.equal((await state()).chats[0].mode, "write");
    if (deepseek) {
      const text=await page.getByLabel("输入任务",{exact:true}).inputValue();
      assert.match(text,/本机测量.*预览/);
      assert.ok(text.indexOf("本机测量")<text.indexOf("VISUAL_SAMPLE"));
      assert.match(text,/#142940/);
      if(fixture) assert.match(text,/分区小步修改/);
    }
    assert.equal(readFileSync(source,"utf8"),original);
    await click("发送任务");
    const deadline = Date.now()+75000;
    let current;
    do {
      await new Promise(resolve => setTimeout(resolve, 250));
      current = (await state()).chats[0];
    } while (Date.now()<deadline && ["idle","waiting","running"].includes(current.execution));
    assert.equal(current.execution, "ended", current.error ?? "not ended");
    assert.equal(current.verification, "passed");
    assert.equal(current.baselineExit, 1);
    if(fixture) {
      assert.equal(current.stats.truncationAttempts,2);
      assert.equal(current.stats.checkedPatches,fixture.count);
      assert.equal(current.tools.length,1+fixture.count*2);
      const prompts=await app.evaluate(()=>globalThis.guidance);
      assert.match(prompts[2],/single minimal hunk/);
      assert.match(prompts[3],/Check this patch now/);
      const firstRow=current.messages.find(m=>m.media?.mode==="code").media.measurements.match(/y=(\d+) 同高 4 列/)[1];
      assert.ok(prompts[5].includes("preview y="+firstRow+".."));
      assert.doesNotMatch(prompts.join(" "),/Combine related source|DISCARDED/);
      assert.equal(current.changes[0].after.replaceAll("\r\n","\n"),fixture.expected);
    } else assert.match(current.changes[0].after, /color:blue/);
    assert.equal(current.changes[0].status, "pending");
    assert.equal(readFileSync(source,"utf8"),original);
    assert.deepEqual(await app.evaluate(() => globalThis.seen), ["vision",...(deepseek?[]:["generate","edit"]),"vision",...Array(fixture?.wires.length??4).fill("code")]);
    const messageId = current.messages.find(m => deepseek ? m.media : m.media?.digest).id;
    const blob = path.join(run.root, "desktop/chats", chatId + "." + messageId + ".png.bin");
    if (deepseek) assert.ok(!existsSync(blob)); else assert.ok(!readFileSync(blob).includes(saved));
    await request({type:"apply",chatId,reviewId:current.reviewId,files:["index.html"]});
    if(fixture) assert.equal(readFileSync(source,"utf8").replaceAll("\r\n","\n"),fixture.expected);
    else assert.match(readFileSync(source,"utf8"),/color:blue/);
    await app.close(); app = await launch(); page = await app.firstWindow();
    await page.getByText("蓝色标题 VISUAL_SAMPLE").first().waitFor({timeout:30000});
    if (deepseek) await page.locator(".media-measurements summary").waitFor();
    if (deepseek) assert.equal((await invoke({type:"media-read",chatId,messageId})).code,"MEDIA_PROVIDER_INVALID");
    else assert.ok((await request({type:"media-read",chatId,messageId})).media.png);
    const other = (await request({type:"new-chat",projectId})).state.activeChatId;
    assert.equal((await invoke({type:"media-read",chatId:other,messageId})).ok,false);
    await request({type:"delete-chat",chatId});
    assert.ok(!existsSync(blob));
    assert.equal(existsSync(exported),!deepseek);
    passed = true;
  } catch (error) {
    failure=error;
    throw error;
  } finally {
    if (!passed && page && !page.isClosed()) console.log(await page.locator(".studio-notice,.toast").allTextContents().catch(()=>[]));
    try { await stopAndCloseDesktop(app); }
    catch (error) {
      if(failure) throw new AggregateError([failure,error],"Desktop scenario and teardown failed",{cause:failure});
      throw error;
    }
    if (passed) run.cleanup();
  }
});
