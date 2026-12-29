import {boundedJson} from "../dist/src/main/media/request.js";

// Read-only developer check. Do not expose the raw response or turn an
// account balance into a change to the local spending authorization.
export async function providerBalance(key,transport=fetch){
  const reply=await transport("https://api.deepseek.com/user/balance",{
    method:"GET",redirect:"error",signal:AbortSignal.timeout(15000),
    headers:{Authorization:"Bearer "+key}
  });
  if(!reply.ok){
    await reply.body?.cancel();
    throw Error("BALANCE_HTTP_"+reply.status);
  }
  const v=await boundedJson(reply,16384);
  if(typeof v?.is_available!=="boolean" || !Array.isArray(v.balance_infos) || !v.balance_infos.length || v.balance_infos.length>2)
    throw Error("BALANCE_INVALID");
  const totals={};
  for(const item of v.balance_infos){
    const {currency,total_balance}=item??{};
    if(!["CNY","USD"].includes(currency) || Object.hasOwn(totals,currency) ||
      typeof total_balance!=="string" || !/^-?\d{1,12}(?:\.\d{1,10})?$/.test(total_balance))throw Error("BALANCE_INVALID");
    totals[currency]=total_balance;
  }
  return {available:v.is_available,totals};
}
