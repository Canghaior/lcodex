// Independent, post-run evidence only. A successful search can have no hits.
// Match a source path and an actual line in its result, never a test failure
// quoting that line. Do not send the expected paths or source to the model.
export function inspectedSources(tools,command,initial,names){
  const found=new Set();
  for(const tool of tools){
    if(tool.title==="修改文件" && tool.status==="completed")break;
    if(tool.title===command || tool.status!=="completed" || tool.exitCode!==0 ||
       !/^\s*(?:Get-Content|Select-String|cat|gc|type|rg)\s/i.test(tool.title))continue;
    const args=tool.title.replaceAll("\\","/").toLowerCase().split(/[\s,'";|]+/);
    const lines=new Set((tool.output??"").replace(/\x1b\[[\d;]*m/g,"").split(/\r?\n/).flatMap(line=>
      [line.trim(),line.replace(/^.*?[:\-]\d+[:\-]\s*/,"").trim()]));
    for(const name of names){
      const path=name.toLowerCase();
      if(!args.some(arg=>arg===path || arg==="./"+path || /^[a-z]:\//.test(arg)&&arg.endsWith("/"+path)))continue;
      if(initial[name].split("\n").some(line=>line.trim().length>=8 && lines.has(line.trim())))found.add(name);
    }
  }
  return found.size;
}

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
  const verified=baseline && checks.at(-1)===0 && lastPassed===edits && edits>0 &&
    tools.findLast(tool=>tool.title===command)?.status==="completed";
  return {checks,reads,edits,verified,repair:verified&&failedEdit>0&&lastPassed>failedEdit};
}
