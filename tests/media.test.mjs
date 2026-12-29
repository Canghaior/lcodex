import test from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { validCommand } from "../dist/src/shared/contracts.js";
import { cleanPng } from "../dist/src/main/media/png.js";
import { prepareMedia, executeMedia as sendMedia } from "../dist/src/main/media/request.js";
import { mediaReserve } from "../dist/src/shared/media.js";
import { BudgetLedger } from "../dist/validation/budget.js";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { randomUUID } from "node:crypto";
import path from "node:path";

const chunk = (name, bytes) => {
  const header = Buffer.alloc(8), checksum = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length); header.write(name,4);
  checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4),bytes])));
  return Buffer.concat([header,bytes,checksum]);
};
function png(width=1, height=1, extra=[], size=height*(1+width*4)) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height,4); header[8]=8; header[9]=6;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),chunk("IHDR",header),...extra,
    chunk("IDAT",deflateSync(Buffer.alloc(size))),chunk("IEND",Buffer.alloc(0))]).toString("base64");
}
const command = { type:"media-run", provider:"openai", chatId: randomUUID(),mode:"view",prompt:"inspect",png:png() };
const key = "sk-synthetic-private-test-key";
const usage = {input_tokens:200,output_tokens:800,total_tokens:1000,input_tokens_details:{text_tokens:25,image_tokens:175}};
const signal = new AbortController().signal;
function executeMedia(run, ledger, key, signal, post) {
  return sendMedia(run,ledger,key,signal,async(url,init)=>init.method==="GET"
    ? Response.json({id:url.split("/").pop()}) : post(url,init));
}
function budget(t, perTask=1000000) {
  const dir = createRunDirectory("media unit"), file=path.join(dir.root,"mock.jsonl");
  BudgetLedger.initialize(file,{totalMicros:10000000,trialMicros:perTask,requestsPerTrial:8},"personal","USD");
  const ledger = new BudgetLedger(file,"personal","USD");
  t.after(()=>{ledger.close();dir.cleanup();});
  return ledger;
}
test("DeepSeek model access can pass before a 402, which keeps one reservation and stops new requests",async t=>{
  const dir=createRunDirectory("media unit"),file=path.join(dir.root,"mock.jsonl");
  BudgetLedger.initialize(file);
  const ledger=new BudgetLedger(file);
  t.after(()=>{ledger.close();dir.cleanup();});
  const run=prepareMedia({...command,mode:"code",provider:"deepseek",png:png(64,64)});
  const methods=[];
  const transport=async(url,init)=>{
    methods.push(init.method);
    return init.method==="GET" ? Response.json({data:[{id:"deepseek-flash"}]}) : new Response(null,{status:402});
  };
  await assert.rejects(sendMedia(run,ledger,key,signal,transport),/API_HTTP_402/);
  assert.equal(ledger.summary().pending,1);
  assert.equal(ledger.summary().committedMicros,run.reserve);
  await assert.rejects(sendMedia(run,ledger,key,signal,transport),/BUDGET_PENDING_RECONCILIATION/);
  assert.deepEqual(methods,["GET","POST"]);
});
test("IPC accepts only a bounded image action, never a path, URL, provider override, or tool", () => {
  assert.ok(validCommand(command));
  for(const invalid of [{type:"media-video"},{mode:"generate"},{mode:"__proto__"},{mode:"edit",prompt:" "},{prompt:"a".repeat(2001)},
    {png:"http://example.test/x"},{path:"C:/file"},{provider:"unknown"},{provider:undefined},{tools:[]},{chatId:"../"}])
    assert.ok(!validCommand({...command,...invalid}));
});
test("strip metadata, reject malformed or animated PNGs, size mismatches and excess decompressed bytes",()=>{
  const tagged = png(1,1,[chunk("tEXt",Buffer.from("private"))]);
  assert.deepEqual(cleanPng(tagged).bytes,cleanPng(png()).bytes);
  const bad=Buffer.from(png(),"base64"); bad[20]^=1;
  for(const data of [bad.toString("base64"),png(2,1,[],50000),png(2049),png(0),png(1,1,[chunk("acTL",Buffer.alloc(8))]), png()+"x"])
    assert.throws(()=>cleanPng(data),/MEDIA_PNG_INVALID/);
  assert.throws(()=>cleanPng(png(),true),/MEDIA_PNG_INVALID/);
});
test("vision is stateless, carries a single sanitized input and returns only public text",async t=>{
  const ledger=budget(t);
  const result=await executeMedia(prepareMedia(command),ledger,key,signal,async(url,init)=>{
    const body=JSON.parse(init.body);
    assert.equal(url,"https://api.openai.com/v1/responses");
    assert.equal(init.redirect,"error"); assert.equal(body.store,false); assert.equal(body.tools.length,0);
    assert.equal(body.input.length,1); assert.equal(body.input[0].content[1].type,"input_image");
    return Response.json({status:"completed",usage,output:[{type:"reasoning",content:[{type:"output_text",text:"private"}]},
      {type:"message",role:"assistant",content:[{type:"output_text",text:"checked"}]}]});
  });
  assert.equal(result.text,"checked"); assert.equal(result.micros,33600); assert.equal(ledger.summary().pending,0);
});
test("generation and editing settle separate image/text rates before image validation",async t=>{
  const ledger=budget(t);
  for(const mode of ["generate","edit"]){
    const run=prepareMedia({...command,mode,png:mode==="edit"?png():""});
    await assert.rejects(executeMedia(run,ledger,key,signal,async()=>Response.json({usage,data:[{b64_json:png()}]})),/MEDIA_PNG_INVALID/);
  }
  assert.equal(ledger.summary().estimatedMicros,2*(25*5+175*8+800*30));
  assert.equal(ledger.summary().pending,0);
});
test("preflight rejects missing budget, sensitive prompts, or cancellation before transmission",async t=>{
  const ledger=budget(t,250000); let calls=0;
  const transport=async()=>{calls++;throw Error("unexpected");};
  await assert.rejects(sendMedia(prepareMedia(command),ledger,key,signal,transport),/BUDGET_TRIAL_LIMIT/);
  await assert.rejects(sendMedia(prepareMedia({...command,prompt:key}),ledger,key,signal,transport),/API_SENSITIVE_INPUT_REFUSED/);
  await assert.rejects(sendMedia(prepareMedia(command),ledger,key,AbortSignal.abort(),transport),/TASK_USER_STOP/);
  assert.equal(calls,0); assert.equal(ledger.summary().requests,0);
});
for (const mode of ["view","generate","edit","code"]) test(mode+" expired key never uploads or reserves",async t=>{
  const ledger=budget(t), calls=[];
  const run=prepareMedia({...command,mode,png:mode==="generate"?"":command.png});
  await assert.rejects(sendMedia(run,ledger,key,signal,async(url,init)=>{
    calls.push([url,init.method,init.body,init.redirect]);
    return Response.json({error:{code:"expired_secret_key",message:"private"}},{status:401});
  }), {message:"MEDIA_ACCESS_EXPIRED"});
  const model=run.vision?"gpt-6.2-astra":"gpt-image-2.6-flare";
  assert.deepEqual(calls,[["https://api.openai.com/v1/models/"+model,"GET",undefined,"error"]]);
  assert.equal(ledger.summary().requests,0);
});
test("invalid model metadata, denial, network and stop never reach POST",async t=>{
  const ledger=budget(t);
  for (const status of [200,401,403,404,429,500,"disconnect","stop"]) {
    const stop=new AbortController();
    await assert.rejects(sendMedia(prepareMedia(command),ledger,key,stop.signal,async()=>{
      if(status==="disconnect") throw Error("private");
      if(status==="stop") {stop.abort();return Response.json({id:"gpt-6.2-astra"});}
      return Response.json({id:"unexpected"},{status});
    }),/MEDIA_ACCESS_|TASK_USER_STOP/);
    assert.equal(ledger.summary().requests,0);
  }
});
test("restricted key can still run inference when only model lookup scope is missing",async t=>{
  const ledger=budget(t);
  const result=await sendMedia(prepareMedia(command),ledger,key,signal,async(_,init)=>init.method==="GET"
    ? Response.json({error:{message:"Missing scopes: api.model.read"}},{status:403})
    : Response.json({status:"completed",usage,output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"ok"}]}]}));
  assert.equal(result.text,"ok"); assert.equal(ledger.summary().requests,1);
});
for (const reason of ["network","unknown","stop","http"]) test(reason+" preserves reservation without retry",async t=>{
  const ledger=budget(t), stop=new AbortController(); let calls=0;
  await assert.rejects(executeMedia(prepareMedia(command),ledger,key,stop.signal,async()=>{
    calls++;
    if(reason==="stop") stop.abort();
    if(reason==="unknown") return Response.json({status:"completed",usage:{}});
    if(reason==="http") return new Response(null,{status:429});
    throw Error("network");
  }),/API_|TASK_USER_STOP/);
  assert.equal(calls,1); assert.equal(ledger.summary().pending,1);
  assert.equal(ledger.summary().committedMicros,mediaReserve("view"));
});
test("an overrun is recorded even when the result cannot be accepted",async t=>{
  const ledger=budget(t);
  await assert.rejects(executeMedia(prepareMedia(command),ledger,key,signal,async()=>Response.json({
    usage:{input_tokens:200000,output_tokens:100}, status:"completed",output:[]})),/BUDGET_ESTIMATE_OVERRUN/);
  assert.ok(ledger.summary().overrun);assert.equal(ledger.summary().pending,0);
});
test("DeepSeek vision routes only to Flash and charges CNY, with no code tools",async t=>{
  const dir=createRunDirectory("flash vision"), file=path.join(dir.root,"mock.jsonl");
  BudgetLedger.initialize(file);
  const ledger=new BudgetLedger(file), usd=budget(t);
  t.after(()=>{ledger.close();dir.cleanup();});
  const deep={...command,provider:"deepseek"};
  for (const mode of ["generate","edit"]) {
    const op={...deep,mode,png:mode==="edit"?deep.png:""};
    assert.equal(validCommand(op),false);
    assert.throws(()=>prepareMedia(op),/MEDIA_PROVIDER_INVALID/);
  }
  let sent=0;
  for (const mode of ["view","code"]) {
    assert.ok(validCommand({...deep,mode}));
    const run=prepareMedia({...deep,mode});
    const transport=async(url,init)=>{
      if(init.method==="GET") {
        assert.equal(url,"https://api.deepseek.com/models");assert.equal(init.body,undefined);
        return Response.json({data:[{id:"deepseek-flash"}]});
      }
      const body=JSON.parse(init.body);
      assert.equal(url,"https://api.deepseek.com/responses");
      assert.equal(body.model,"deepseek-flash");assert.equal(body.reasoning.effort,"none");
      assert.equal(body.max_output_tokens,2048);assert.equal(body.service_tier,undefined);
      assert.equal(body.prompt_cache_options,undefined);assert.equal(body.store,false);
      assert.equal(body.input[0].content[1].type,"input_image");assert.deepEqual(body.tools,[]);
      assert.equal(ledger.summary().pending,1);sent++;
      return Response.json({status:"completed",usage,output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"blue"}]}]});
    };
    await assert.rejects(sendMedia(run,usd,key,signal,transport),/MEDIA_PROVIDER_INVALID/);
    await assert.rejects(sendMedia(run,ledger,key,signal,async()=>Response.json({data:[{id:"deepseek-v4-pro"}]})),/MEDIA_ACCESS_DENIED/);
    assert.equal((await sendMedia(run,ledger,key,signal,transport)).micros,6800);
  }
  assert.equal(sent,2);assert.equal(ledger.summary().pending,0);assert.equal(usd.summary().requests,0);
});
test("a truncated Flash answer uses only available local measurements and never repeats a POST", async t=>{
  const dir=createRunDirectory("flash incomplete"),file=path.join(dir.root,"mock.jsonl");
  BudgetLedger.initialize(file);
  const ledger=new BudgetLedger(file);
  t.after(()=>{ledger.close();dir.cleanup();});
  const run=prepareMedia({...command,provider:"deepseek",mode:"code"});
  const measured={...run,measurements:"本机测量 · local-only"};
  let calls=0;
  const transport=async(url,init)=>{
    if(init.method==="GET")return Response.json({data:[{id:"deepseek-flash"}]});
    calls++;
    assert.ok(!init.body.includes("local-only"));
    return Response.json({status:"incomplete",incomplete_details:{reason:"max_output_tokens"},usage,
      output:[{type:"message",role:"assistant",content:[{type:"output_text",text:"do-not-use"}]}]});
  };
  const reply=await sendMedia(measured,ledger,key,signal,transport);
  assert.match(reply.text,/仅保留本机测量/);assert.doesNotMatch(reply.text,/do-not-use/);
  assert.equal(calls,1);assert.equal(ledger.summary().pending,0);
  await assert.rejects(sendMedia(run,ledger,key,signal,transport),/API_RESPONSE_INCOMPLETE/);
  assert.equal(calls,2);assert.equal(ledger.summary().estimatedMicros,13600);
});
