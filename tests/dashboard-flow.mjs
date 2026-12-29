// Fixed-template screenshot-to-code acceptance. All generated HTML belongs
// to this synthetic run. No untrusted CSS or script is passed to Chromium.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { prepareReviewWorkspace } from "../dist/validation/review-workspace.js";
import { contentHash } from "../dist/validation/windows-file-guard.js";
import { initial, page, rules, sizes } from "./vision-dashboard.mjs";
import { render, measuredTheme, score, compare, regions } from "./vision-benchmark.mjs";
import { visionPrompt, visualRoles, cssPrompt, parseTheme } from "./dashboard-css.mjs";
import { envelope, forecast, dashboardClient } from "./dashboard-meter.mjs";

const check=(ok,code)=>{if(!ok)throw Error(code);};
const log=data=>console.log(JSON.stringify(data));
const checks=[
  ["frame","What is the brand name above the navigation? Just the name.",/meridian/i,"Meridian"],
  ["tiles","What is the total revenue value? Just the amount.",/84,?290/,"$84,290"],
  ["charts","What percentage is in the donut center? Just the percentage.",/54\s*%/,"54%"],
  ["orders","Give only the customer and city in the first data row.",/lumen studio.*berlin/is,"Lumen Studio, Berlin"]
];
function simulated(observed) {
  const time=Date.parse("2026-12-28T17:00:00Z");
  const headers={date:new Date(time).toUTCString()};
  const replies=[JSON.stringify(["Meridian",4,2,4,observed.bars,observed.accent]),
    ":root{"+rules(observed)+"}",...checks.map(row=>row[3])];
  return {now:()=>time,transport:async(url,init)=>{
    if(init.method==="GET") return Response.json({data:[{id:"deepseek-flash"},{id:"deepseek-v4-pro"}]},{headers});
    const req=JSON.parse(init.body);
    check(req.stream===false && !req.tools.length && !req.store,"MOCK_BODY");
    check(req.model==="deepseek-v4-pro" ? !init.body.includes("image_url") && req.reasoning.effort==="high"
      : req.model==="deepseek-flash" && init.body.includes("data:image/png;base64,"),"MOCK_MODEL");
    return Response.json({status:"completed",usage:{input_tokens:250,output_tokens:60},
      output:[{type:"message",role:"assistant",content:[{type:"output_text",text:replies.shift()}]}]},{headers});
  }};
}

export async function dashboardFlow({reference,root,guard,projectPath,ledger,pricing,key,local}) {
  const trial="dashboard-flow-"+randomUUID();
  const observed=measuredTheme(reference.pixels,...sizes[0]);
  const colors=[observed.accent,observed.bars].sort();
  const prompt=visionPrompt(colors);
  const preflight=forecast(ledger,trial,[envelope(prompt,true),envelope(cssPrompt(observed),false)]);
  log({source:local?"mock":"api",preflight,available:ledger.trialUsage(trial).available});
  const ask=dashboardClient({ledger,trial,key,pricing,...(local?simulated(observed):{})});
  const source=path.join(projectPath,"index.html");
  const original=page(initial);
  const read=file=>readFileSync(file,"utf8");
  check(read(source)===original,"FLOW_BASELINE");
  const ws=await prepareReviewWorkspace(projectPath,root,guard);
  let final;
  try {
    const copy=path.join(ws.workspace,"index.html");
    check(read(copy)===original,"FLOW_COPY");
    const vision=await ask("layout",prompt,reference.image.toPNG().toString("base64"));
    const roles=visualRoles(vision,colors);
    log({layout:"recognized",paletteMatched:roles.accent===observed.accent && roles.bars===observed.bars});
    const generated=parseTheme(await ask("css",cssPrompt({...observed,...roles})));
    let current=initial;
    for (const [region,end,labels] of regions) {
      const update=Object.fromEntries(Object.keys(labels).map(k=>[k,generated[k]]));
      const next={...current,...update};
      check(read(copy)===page(current) && read(source)===original,"FLOW_CONCURRENT_EDIT");
      const proposal=read(copy).replace(":root{"+rules(current)+"}",":root{"+rules(next)+"}");
      check(proposal===page(next),"FLOW_UNEXPECTED_DIFF");
      writeFileSync(copy,proposal);
      const disk=read(copy);
      const values=parseTheme(disk.match(/:root\{[^}]+\}/)?.[0]??"");
      check(disk===page(values),"FLOW_RELOAD");
      const shot=await render(values,sizes[0]);
      const prefix=s=>({...s,boxes:s.boxes.slice(0,end)});
      const metrics=compare(prefix(reference),prefix(shot));
      log({region,...metrics});
      check(shot.boxes.length===13 && !metrics.overflow && metrics.maxBox<=16 && metrics.meanBox<=5,"FLOW_GEOMETRY");
      current=values;
    }
    check(await score(current,reference),"FLOW_VISUAL_FAILURE");
    const review=await ws.seal();
    const [change]=review.changes;
    check(review.changes.length===1 && change.kind==="modify" && change.relative==="index.html" &&
      change.before===contentHash(Buffer.from(original)) && change.after===contentHash(Buffer.from(page(current))) &&
      read(source)===original,"FLOW_REVIEW");
    const [outcome]=await ws.apply(review.id,["index.html"]);
    check(outcome.status==="applied" && read(source)===page(current),"FLOW_APPLY");
    final=await render(current,sizes[0]);
    log({isolated:true,reviewed:true,applied:true,postApply:compare(reference,final)});
    const report=path.resolve(local?root:".local/reports",trial);
    mkdirSync(report);
    writeFileSync(path.join(report,"index.html"),read(source),{flag:"wx"});
    log({report:path.basename(report)});
  } finally { ws.close(); }

  // Separate visual readback on the actual rendered result. Stop without retry
  // on any failed cost check, never start another trial to continue.
  const readbackReserve=forecast(ledger,trial,checks.map(([,question])=>envelope(question,true)));
  log({readbackReserve,available:ledger.trialUsage(trial).available});
  const ranges=[[0,1],[2,5],[6,7],[8,8]];
  const passed=[];
  for(const [i,[name,question,expected]] of checks.entries()){
    const [start,end]=ranges[i], [x,y,,height]=final.boxes[start], [right,,width]=final.boxes[end];
    const crop=final.image.crop({x,y,width:right+width-x,height});
    const answer=await ask(name,question,crop.toPNG().toString("base64"));
    const ok=expected.test(answer);
    log({readback:name,ok});
    if(ok) passed.push(name);
  }
  log({verified:passed.length,used:ledger.trialUsage(trial).used});
  check(passed.length===4,"FLOW_VISUAL_READBACK");
}
