import { BudgetLedger, DEVELOPMENT_CEILING } from "../dist/validation/budget.js";
import { mediaReserve } from "../dist/src/shared/media.js";
import { taskHeadroom } from "../dist/src/shared/execution.js";

export function proPreflight(file) {
  const ledger=new BudgetLedger(file,"development","CNY");
  try {
    const {committedMicros,requests,pending,overrun}=ledger.summary();
    const {totalMicros,trialMicros,requestsPerTrial}=ledger.limits();
    if(pending || overrun || ledger.amountUncapped() || totalMicros>DEVELOPMENT_CEILING || trialMicros>1000000 ||
      requestsPerTrial>8)throw Error("PRO_PREFLIGHT_REFUSED");
    const start={identity:ledger.identity(),committedMicros,requests};
    const check=taskHeadroom(totalMicros/1e6,committedMicros/1e6,mediaReserve("code","deepseek"));
    console.log(JSON.stringify({preflight:"flash-vision-and-flash-high",...check,currency:"micro-CNY",pending}));
    ledger.checkReservation("react-pro-preflight",check.minimum);
    return start;
  } finally {ledger.close();}
}
