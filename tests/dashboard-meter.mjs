// Synthetic screenshot acceptance only. Not reachable from the desktop.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/ (2026-12-29)
// Strict subset of the daily off-peak window, regardless of holidays.
import { boundedJson, checkMediaAccess } from "../dist/src/main/media/request.js";
import { cleanPng } from "../dist/src/main/media/png.js";
import { assertNoKnownSecrets } from "../dist/validation/outbound-data.js";
import { providerProfile } from "../dist/src/shared/providers.js";
import { DEEPSEEK_VISION } from "../dist/src/shared/media.js";

const pro=providerProfile("deepseek");
const requireOk=(ok,code)=>{if(!ok)throw Error(code);};
export function checkClock(serverDate,now=Date.now()) {
  const server=Date.parse(serverDate);
  requireOk(Number.isFinite(server) && Math.abs(server-now)<30000,"TRIAL_CLOCK_UNCONFIRMED");
  for(const time of [server,now]){
    const hour=new Date(time+8*3600000).getUTCHours();
    requireOk(hour<8 || hour>=19,"TRIAL_OFFPEAK_REQUIRED");
  }
}

function amount(vision,input,output) {
  // Never assume cache hits. Round fractional micro-yuan up on every settlement.
  requireOk(pro.inputMicrosPerToken===9 && pro.outputMicrosPerToken===27 &&
    DEEPSEEK_VISION.input===2 && DEEPSEEK_VISION.output===8,"TRIAL_RATES_CHANGED");
  return vision ? input+4*output : Math.ceil((9*input+27*output)/2);
}

export function envelope(text,vision,edit=false) {
  requireOk(!edit || vision,"TRIAL_VISION_REQUIRED");
  requireOk(typeof text==="string" && text.length>0 && text.length<=(edit?4050:vision?1100:600),"TRIAL_TEXT_LIMIT");
  const content=[{type:"input_text",text}];
  if(vision) content.push({type:"input_image",image_url:"data:image/png;base64,",detail:"high"});
  const body={model:vision?DEEPSEEK_VISION.id:pro.id,store:false,stream:false,tools:[],tool_choice:"none",
    reasoning:{effort:vision?"none":"high"},max_output_tokens:edit?512:vision?128:768,input:[{role:"user",content}]};
  // Text/formatting bounded in UTF-8 plus existing protocol margin. The single
  // high-detail image is billed as image tokens (official maximum 1024).
  const bound=Buffer.byteLength(JSON.stringify(body))+1024+(vision?1024:0);
  return {body,bound,reserve:amount(vision,bound,body.max_output_tokens)};
}

export function forecast(ledger,trial,requests) {
  const cost=requests.reduce((n,r)=>n+r.reserve,0);
  const available=ledger.trialUsage(trial);
  requireOk(ledger.currency==="CNY" && !ledger.amountUncapped() && ledger.limits().totalMicros<=10000000 &&
    ledger.trialLimit(trial)<=1000000 && available.requestCap<=8 && requests.length<=available.requestCap,"TRIAL_LIMITS");
  ledger.checkReservation(trial,cost);
  return cost;
}

// Fixed single string, no tools, instructions, history or images. Reserve
// every serialized UTF-8 byte plus 128 tokens for the single user turn.
// This compact non-thinking profile is exclusive to the React experiment.
export function compactPro(text,phase) {
  requireOk(typeof text==="string" && /^[\x20-\x7e\n]{1,700}$/.test(text) &&
    ["inspect","repair"].includes(phase),"TRIAL_COMPACT_LIMIT");
  const limit=phase==="repair"?34:32;
  const body={model:pro.id,store:false,reasoning:{effort:"none"},max_output_tokens:limit,input:text};
  if(phase==="repair")body.text={format:{type:"json_object"}};
  const bound=Buffer.byteLength(JSON.stringify(body))+128;
  return {body,bound,reserve:amount(false,bound,limit)};
}

export function dashboardClient({ledger,trial,key,pricing,transport=fetch,now=Date.now}) {
  const signal=AbortSignal.timeout(240000);
  return async function ask(phase,text,png,edit=false,compact=false) {
    const vision=png!==undefined;
    requireOk(!compact || (!vision && !edit),"TRIAL_COMPACT_LIMIT");
    const request=compact ? compactPro(text,phase) : envelope(text,vision,edit);
    const {body,bound,reserve}=request;
    assertNoKnownSecrets(text,[key]);
    if(vision) body.input[0].content[1].image_url+=cleanPng(png).bytes.toString("base64");
    forecast(ledger,trial,[request]);
    const day=pricing.requireCurrent();
    let stamp;
    await checkMediaAccess(true,key,signal,async(url,init)=>{
      const res=await transport(url,init);
      if(res.ok) stamp=res.headers.get("date");
      return res;
    },"deepseek");
    requireOk(!signal.aborted && pricing.requireCurrent()===day,"TRIAL_EXPIRED");
    checkClock(stamp,now());
    const bytes=JSON.stringify(body);
    const id=ledger.reserve(trial,reserve);
    // No retries. Missing usage retains the full pending reservation.
    const response=await transport(pro.endpoint,{method:"POST",redirect:"error",body:bytes,
      headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},
      signal:AbortSignal.any([signal,AbortSignal.timeout(60000)])});
    if(!response.ok){await response.body?.cancel();throw Error("API_HTTP_"+response.status);}
    checkClock(response.headers.get("date"),now());
    const result=await boundedJson(response,512*1024);
    const {input_tokens:input,output_tokens:output,total_tokens:total}=result.usage??{};
    requireOk([input,output].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=10000000) &&
      (total===undefined || total===input+output),"API_USAGE_UNKNOWN");
    const used=amount(vision,input,output);
    ledger.settle(id,used);
    console.log(JSON.stringify({phase,model:body.model,reserve,input,output,used,complete:result.status==="completed"}));
    requireOk(input<=bound && output<=body.max_output_tokens && used<=reserve,"API_BOUNDS_VIOLATED");
    requireOk(result.status==="completed" && Array.isArray(result.output),"API_RESPONSE_INCOMPLETE");
    const messages=result.output.filter(item=>item.type==="message" && item.role==="assistant");
    requireOk(messages.length===1 && result.output.every(item=>["message","reasoning"].includes(item.type)),"TRIAL_OUTPUT_INVALID");
    const answer=messages[0].content.filter(p=>p.type==="output_text").map(p=>p.text).join("").trim();
    assertNoKnownSecrets(answer,[key]);
    requireOk(answer.length>0 && answer.length<=4096,"TRIAL_OUTPUT_INVALID");
    return answer;
  };
}
