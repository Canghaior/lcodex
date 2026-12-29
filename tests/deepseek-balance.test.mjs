import test from "node:test";
import assert from "node:assert/strict";
import {providerBalance} from "./deepseek-balance.mjs";

test("balance query keeps availability distinct from model access and is read-only",async()=>{
  let n=0;
  const result=await providerBalance("mock",async(url,init)=>{
    n++;
    assert.equal(url,"https://api.deepseek.com/user/balance");
    assert.equal(init.method,"GET");
    assert.equal(init.redirect,"error");
    assert.equal(init.body,undefined);
    assert.equal(init.headers.Authorization,"Bearer mock");
    return Response.json({is_available:false,balance_infos:[{currency:"CNY",total_balance:"-0.01",ignored:"private"}]});
  });
  assert.deepEqual(result,{available:false,totals:{CNY:"-0.01"}});
  assert.equal(n,1);
});
test("invalid balance results and HTTP failures cannot admit a paid trial",async()=>{
  await assert.rejects(providerBalance("mock",async()=>Response.json({is_available:true,balance_infos:[]})),/BALANCE_INVALID/);
  for(const row of [{currency:"CNY",total_balance:"secret"},null,{currency:"EUR",total_balance:"1"}])
    await assert.rejects(providerBalance("mock",async()=>Response.json({is_available:true,balance_infos:[row]})),/BALANCE_INVALID/);
  await assert.rejects(providerBalance("mock",async()=>new Response("private",{status:401})),/BALANCE_HTTP_401/);
});
