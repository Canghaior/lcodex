// Development experiment. A model may select existing files for inspection
// and propose literal CSS value edits. No evaluator, shell, or new selectors.


function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error(code);
}
function array(reply: string) {
  let value: unknown;
  try { value=JSON.parse(reply.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,"")); }
  catch { throw Error("VISUAL_AGENT_JSON"); }
  check(Array.isArray(value),"VISUAL_AGENT_JSON");
  return value;
}

export function inspectSelection(reply: string, index: readonly string[]) {
  const names=array(reply);
  check(names.length>0 && names.length<=5 && new Set(names).size===names.length &&
    names.every(n=>typeof n==="string" && index.includes(n) && n.endsWith(".css")),"VISUAL_AGENT_SELECTION");
  return names as string[];
}

export function patchStyles(reply: string, opened: ReadonlyMap<string,string>) {
  const edits=array(reply);
  check(edits.length<=18,"VISUAL_AGENT_LIMIT");
  const updated=new Map<string,string>(), touched=new Set<string>();
  for(const edit of edits) {
    check(Array.isArray(edit) && edit.length===4 && edit.every(s=>typeof s==="string"),"VISUAL_AGENT_EDIT");
    const [name,selector,property,value]=edit as [string,string,string,string];
    const source=updated.get(name)??opened.get(name);
    const key=JSON.stringify([name,selector,property]);
    check(source && !touched.has(key) && /^\.?[a-zA-Z][a-zA-Z0-9_-]*$/.test(selector),"VISUAL_AGENT_TARGET");
    touched.add(key);
    const colors=["color","background","background-color"];
    const lengths=["padding","margin","height","width","gap","border-radius","row-gap","column-gap","font-size"];
    check(colors.includes(property) ? /^#[a-f0-9]{6}$/i.test(value) :
      lengths.includes(property) && /^(?:0|[1-9]\d{0,2})px$/.test(value) && parseInt(value,10)<=512,"VISUAL_AGENT_VALUE");
    // The fixture uses a flat single-rule-per-line subset. No nested rules,
    // cascade rewrites, arbitrary insertion, or duplicate selector guessing.
    const lines=source.split("\n");
    const matches=lines.filter(line=>line.startsWith(selector+"{") && line.endsWith("}"));
    check(matches.length===1,"VISUAL_AGENT_SELECTOR");
    const line=matches[0]!;
    const declarations=line.slice(selector.length+1,-1).split(";");
    const fields=declarations.filter(d=>d.startsWith(property+":"));
    check(fields.length===1,"VISUAL_AGENT_PROPERTY");
    const old=fields[0]!.slice(property.length+1);
    check(colors.includes(property)?/^#[a-f0-9]{6}$/i.test(old):/^\d+px$/.test(old),"VISUAL_AGENT_PROPERTY");
    declarations[declarations.indexOf(fields[0]!)]=property+":"+value;
    lines[lines.indexOf(line)]=selector+"{"+declarations.join(";")+"}";
    updated.set(name,lines.join("\n"));
  }
  return new Map([...updated].filter(([name,content])=>opened.get(name)!==content));
}
