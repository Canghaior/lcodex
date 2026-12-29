// Interpret observed tool completions only. A failed baseline followed by
// a green first edit is distinct from repairing an edit that still failed.
export function repairEvidence(tools,command){
  const checks=[];
  let edits=0,reads=0,lastChecked=0,failedEdit=0,lastPassed=-1,baseline=false;
  for(const tool of tools){
    if(tool.title===command){
      if(!checks.length)baseline=edits===0 && tool.exitCode===1 && tool.status==="failed";
      checks.push(tool.exitCode);
      if(tool.exitCode===0 && tool.status==="completed")lastPassed=edits;
      else if(tool.status==="failed" && Number.isInteger(tool.exitCode) && tool.exitCode!==0 && edits>lastChecked)failedEdit=edits;
      lastChecked=edits;
    }else if(tool.status==="completed" && tool.title==="修改文件")edits++;
    else if(!edits && tool.status==="completed" && tool.exitCode===0 &&
      /(?:^|[;\r\n])\s*(?:Get-Content|Select-String)\s/i.test(tool.title))reads++;
  }
  const verified=baseline && checks.at(-1)===0 && lastPassed===edits && edits>0;
  return {checks,reads,edits,verified,repair:verified&&failedEdit>0&&lastPassed>failedEdit};
}
