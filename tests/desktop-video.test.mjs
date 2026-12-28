import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {existsSync,mkdirSync,readFileSync,realpathSync,writeFileSync} from "node:fs";
import { _electron } from "playwright-core";
import electron from "electron";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { waitForFreshDesktop,stopAndCloseDesktop } from "./desktop-helpers.mjs";
import {buildClip,validFrames} from "../dist/src/shared/video.js";

test("enforce clip byte and frame bounds before export",()=>{
  const bad="UklGR".padEnd(48,"A");
  for(const invalid of [null,[],[42],[bad,"a"],Array(65).fill(bad),Array(30).fill(bad.padEnd(524288,"A")),Array(3)]){
    assert.equal(validFrames(invalid),false);
  }
  assert.throws(()=>buildClip([bad]),/VIDEO_INVALID/);
});

test("local silent WebM roundtrip, bounded seeking, cancellation and protected export",{timeout:95000},async()=>{
  const run=createRunDirectory("video studio"),project=path.join(run.root,"web"),temp=path.join(run.root,"temp");
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(k)));
  mkdirSync(project);mkdirSync(temp);
  writeFileSync(path.join(project,"index.html"),"<p>before</p>\n");
  const output=path.join(run.root,"movie.webm"),forbidden=path.join(project,"inside.webm"),wrong=path.join(run.root,"test.png");
  const existing=path.join(run.root,"existing.webm");
  writeFileSync(existing,"keep me");
  const packaged=process.env.LCODEX_MEDIA_PACKAGE;
  const profile=path.join(run.root,"desktop");
  if(packaged) {
    assert.equal(realpathSync.native(packaged),packaged);
    assert.ok(packaged.startsWith(path.resolve(".local/releases-")) && packaged.endsWith("win-unpacked\\lcodex.exe"));
    mkdirSync(profile);
  }
  let app,passed=false;
  try{
    app=await _electron.launch({executablePath:packaged||electron,args:packaged?["--user-data-dir="+profile]:["."],
      env:{...env,LCODEX_DESKTOP_TEST_ROOT:run.root,TEMP:temp,TMP:temp},cwd:packaged?run.root:path.resolve(".")});
    const page=await waitForFreshDesktop(app);
    page.setDefaultTimeout(9000);
    const colors=await app.evaluate(({nativeImage,dialog},{project,paths})=>{
      globalThis.calls=0;globalThis.dialogs=0;
      globalThis.fetch=async()=>{globalThis.calls++;throw Error("UNEXPECTED_REQUEST");};
      dialog.showOpenDialog=async()=>({canceled:false,filePaths:[project]});
      dialog.showSaveDialog=async()=>{
        globalThis.dialogs++;
        const filePath=paths.shift();
        return {canceled:!filePath,filePath};
      };
      return [[0,0,255,255],[0,255,0,255],[255,0,0,255],[0,255,255,255]].map(c=>
        nativeImage.createFromBitmap(Buffer.alloc(320*180*4,Buffer.from(c)),{width:320,height:180}).toPNG().toString("base64"));
    },{project,paths:[null,forbidden,existing,wrong,output]});
    const cmd=c=>page.evaluate(v=>window.lcodex.request(v),c);
    await page.getByRole("button",{name:"选择项目",exact:true}).click();
    await page.getByRole("button",{name:"理解这个项目"}).waitFor();
    const first=await cmd({type:"snapshot"});
    const chatId=first.state.activeChatId;
    const bad="UklGR".padEnd(48,"A");
    assert.equal((await cmd({type:"video-export",chatId,frames:[bad],path:output})).code,"IPC_REFUSED");
    assert.equal((await cmd({type:"video-export",chatId,frames:[bad]})).code,"VIDEO_INVALID");
    const button=name=>page.getByRole("button",{name,exact:true});
    const click=name=>button(name).click();
    const input=page.getByLabel("选择本地素材");
    const status=page.locator(".local-video [role=status]");
    const pictures=colors.map((color,i)=>({name:"private-"+i+".png",mimeType:"image/png",buffer:Buffer.from(color,"base64")}));
    await click("图片工作台");await click("本地视频与取帧");
    await input.setInputFiles([...pictures,...pictures]);
    await page.getByText(/请选择一个视频或最多六张/).waitFor();
    await input.setInputFiles({name:"incomplete.webm",mimeType:"video/webm",buffer:Buffer.from([0x1a,0x45,0xdf,0xa3,...Array(28).fill(1)])});
    await page.getByText(/无法解码或定位/).waitFor();
    await input.setInputFiles(pictures);
    await page.getByText(/4 张图片/).waitFor();
    await page.getByLabel("短片字幕").fill("Sample · 中文");
    const raw=await page.evaluate(()=>{
      const c=document.createElement("canvas");c.width=640;c.height=360;
      c.getContext("2d",{alpha:false}).fillRect(0,0,640,360);
      return c.toDataURL("image/webp",0.80).split(",")[1];
    });
    assert.ok(!Buffer.from(buildClip([raw])).includes("ICCP"));
    const corrupt=Buffer.from(raw,"base64");corrupt[4]^=1;
    assert.throws(()=>buildClip([corrupt.toString("base64")]),/VIDEO_INVALID/);
    await click("制作静音短片");await click("停止处理");
    await page.getByText(/处理已停止/).waitFor();
    assert.equal(await button("另存 WebM").count(),0);
    await click("制作静音短片");
    await page.waitForFunction(()=>document.querySelector(".local-video video")||document.querySelector(".local-video [role=status]")?.textContent.includes("无法"));
    assert.match(await status.innerText(),/已检查 32 帧/);
    const metadata=await page.locator(".local-video video").evaluate(v=>[v.duration,v.videoWidth,v.videoHeight,v.muted,v.webkitAudioDecodedByteCount]);
    assert.deepEqual(metadata.slice(0,4),[4,640,360,true]);
    assert.ok(!metadata[4]);
    await click("另存 WebM");await page.getByText("已取消另存。").waitFor();
    for(let i=0;i<3;i++){
      await click("另存 WebM");
      await page.getByText(/请另选项目外/).waitFor();
      await button("另存 WebM").evaluate(b=>{if(b.disabled)throw Error("SAVE_STILL_RUNNING");});
    }
    assert.ok(!existsSync(forbidden)&&!existsSync(wrong));
    assert.equal(readFileSync(existing,"utf8"),"keep me");
    await click("另存 WebM");await page.getByText("短片已保存。").waitFor();
    const bytes=readFileSync(output);
    assert.ok(bytes.length<8388608 && bytes.readUInt32BE()===0x1a45dfa3);
    assert.equal(bytes.includes("private-"),false);
    await input.setInputFiles(output);
    await page.getByText(/本地视频 · 4/).waitFor();
    await page.getByLabel("起点",{exact:true}).fill("4.1");
    await page.getByText(/请将起点/).waitFor();
    await page.getByLabel("起点",{exact:true}).fill("2.25");
    await page.getByLabel("终点",{exact:true}).fill("3.25");
    await click("制作静音短片");
    await page.getByText(/已检查 8 帧/).waitFor();
    await click("取起点帧");
    const sample=()=>page.getByLabel("待发送图片").evaluate(c=>[c.width,c.height,...c.getContext("2d").getImageData(320,140,1,1).data]);
    const result=await sample();
    assert.ok(result[0]===640&&result[1]===360&&result[4]>230&&result[2]<20);
    await page.getByText(/仅分析 2.250/).waitFor();
    await click("本地视频与取帧");await input.setInputFiles(output);
    await page.getByText(/本地视频 · 4/).waitFor();
    await click("取四格图");
    const quadrants=await page.getByLabel("待发送图片").evaluate(c=>{
      const px=(x,y)=>[...c.getContext("2d").getImageData(x,y,1,1).data].slice(0,3).map(v=>Number(v>200)).join("");
      return [c.width,c.height,px(320,140),px(960,140),px(320,536),px(960,536)];
    });
    assert.deepEqual(quadrants,[1280,792,"100","010","001","110"]);
    await page.getByText(/未采样画面/).waitFor();
    assert.deepEqual(await app.evaluate(()=>[globalThis.calls,globalThis.dialogs]),[0,5]);
    assert.deepEqual((await cmd({type:"snapshot"})).state.budget,first.state.budget);
    // Reopen with synthetic credentials and test the explicit handoff. No
    // provider sees the original file, filename, audio or local clip.
    await click("关闭图片工作台");
    await app.evaluate(({dialog})=>{
      dialog.showMessageBox=async()=>({response:1});
      globalThis.fetch=async(_url,init)=>{
        if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]});
        globalThis.calls++;
        const body=JSON.parse(init.body);
        const picture=body.input[0].content[1].image_url;
        if(body.model!=="deepseek-flash"||!picture.startsWith("data:image/png;base64,")||
          !init.body.includes("仅分析 1.125")||/movie\.webm|video\/webm|private-/.test(init.body))throw Error("UNSAFE_HANDOFF");
        return Response.json({status:"completed",usage:{input_tokens:400,output_tokens:100},
          output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"GREEN_FRAME_RESULT"}]}]});
      };
    });
    const provider="deepseek";
    assert.ok((await cmd({type:"set-key",provider,key:"sk-synthetic-image-test-local"})).ok);
    if(packaged)assert.ok((await cmd({type:"configure-budget",provider,totalMicros:10000000,trialMicros:1000000})).ok);
    assert.ok((await cmd({type:"confirm-price",provider})).ok);
    await page.reload();
    await click("图片工作台");await click("截图改代码");await click("本地视频与取帧");
    await input.setInputFiles(output);
    await page.getByText(/本地视频 · 4/).waitFor();
    await page.getByLabel("起点",{exact:true}).fill("1.125");
    await click("取起点帧");await page.getByLabel("图片描述").fill("调整首页颜色");
    assert.equal(await app.evaluate(()=>globalThis.calls),0);
    await click("提取修改要求");await click("转为修改任务草稿");
    await page.waitForFunction(()=>document.querySelector('textarea[aria-label="输入任务"]').value.includes("GREEN_FRAME_RESULT"));
    const draft=await page.getByLabel("输入任务",{exact:true}).inputValue();
    assert.match(draft,/仅分析 1.125/);
    assert.doesNotMatch(draft,/movie\.webm|private-|base64|data:image/);
    assert.equal(readFileSync(path.join(project,"index.html"),"utf8"),"<p>before</p>\n");
    assert.equal(await app.evaluate(()=>globalThis.calls),1);
    passed=true;
  }finally{
    await stopAndCloseDesktop(app);
    if(passed)run.cleanup();
  }
});
