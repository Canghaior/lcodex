import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRunDirectory } from "../dist/validation/run-directory.js";
import { entryFor,runScript } from "../dist/src/main/projects/run.js";
import { pythonRuntime } from "../dist/src/main/projects/language.js";
const fixture = (relative,code)=>({files:[{relative,base64:Buffer.from(code).toString("base64"),kind:"text"}],excluded:[]});
test("run entry must be unique or recognized",()=>{
  assert.throws(()=>entryFor(fixture("../outside.py","")));
  assert.throws(()=>entryFor(fixture("start.cmd","")));
  assert.equal(entryFor(fixture("index.html","")),"index.html");
});
for(const lang of ["python","node","stop"]) test("real MXC script preview "+lang,{skip:lang==="python"&&!pythonRuntime(),timeout:75000},async()=>{
  const run=createRunDirectory("play 中文 "+lang);
  const runtimes=path.resolve(".local/releases/win-unpacked/resources/runtimes");
  const abort=new AbortController();
  const tree=lang==="python"?fixture("main.py",`import os, sys
assert sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode
assert __name__ == "__main__" and sys.argv == [__file__]
assert sys.path[-1] == os.path.dirname(__file__) == os.getcwd() and "" not in sys.path
from localgame.window import launch
if __name__ == "__main__": launch()
`):
    fixture("index.js",lang==="stop"?"setInterval(()=>{},1000)":"console.log('NODE_OK', typeof process.env.DEEPSEEK_API_KEY)");
  if(lang==="python") tree.files.push(
    ...fixture("localgame/__init__.py","").files,
    ...fixture("localgame/window.py",`import tkinter, sys
def launch():
    app = tkinter.Tk()
    app.update()
    assert app.winfo_viewable()
    app.destroy()
    print('PY_OK', sys.version_info.major)
`).files,
    ...fixture("tkinter.py","raise AssertionError('stdlib shadowed')").files
  );
  let timer;
  if(lang==="stop") timer=setTimeout(()=>abort.abort(),3500);
  const result=await runScript({engine:path.join(runtimes,"codex/bin/codex.exe"),shell:path.join(runtimes,"powershell/pwsh.exe"),
    node:path.join(runtimes,"node/node.exe"),dataRoot:run.root,scriptDirectory:path.resolve("validation")},tree,abort.signal);
  clearTimeout(timer);
  if (lang==="stop") assert.ok(result.stopped);
  else {assert.equal(result.exitCode,0,result.output.slice(0,300));assert.match(result.output,lang==="python"?/PY_OK 3/:/NODE_OK undefined/);}
  run.cleanup();
});
