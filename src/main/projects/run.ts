import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { configureTk, stagePython } from "./language.js";
import { isolatedEnvironment } from "../../../validation/isolated-env.js";
import { privatePath, writePrivate } from "../../../validation/private-files.js";
import { spawnOwnedEngine } from "../../../validation/owned-engine.js";
import type { CapturedTree } from "../../../validation/windows-file-guard.js";

const suffix = /\.(?:py|[cm]?js|html?)$/i;
export function entryFor(tree: CapturedTree) {
  const files = tree.files.filter(item=>item.kind==="text" && !/[\\/]/.test(item.relative));
  for (const file of ["index.html","main.py","app.py","index.js","main.js"]) if (files.some(item=>item.relative===file)) return file;
  const manifest = files.find(item=>item.relative==="package.json");
  if (manifest) {
    try { if (typeof JSON.parse(Buffer.from(manifest.base64,"base64").toString("utf8")).scripts?.start === "string") return "npm start"; }
    catch { /* No valid script */ }
  }
  const choices = files.filter(item=>suffix.test(item.relative));
  if (choices.length === 1) return choices[0]!.relative;
  throw Error("PROJECT_ENTRY_MISSING");
}

type Options = {engine:string; shell:string; node:string; scriptDirectory:string; dataRoot:string};
function clean(parent:string, root:string) {
  if (path.dirname(root)!==parent || !/^play-[a-f0-9-]{36}$/.test(path.basename(root))) return;
  const files:string[] = [], dirs:string[] = [];
  function traverse(dir:string) {
    if (lstatSync(dir).isSymbolicLink() || realpathSync.native(dir).toLowerCase()!==dir.toLowerCase()) throw Error("PLAY_CLEANUP_REFUSED");
    for (const item of readdirSync(dir,{withFileTypes:true})) {
      const target=path.join(dir,item.name);
      if (item.isSymbolicLink()) throw Error("PLAY_CLEANUP_REFUSED");
      if (item.isDirectory()) traverse(target);
      else if (item.isFile()) files.push(target);
      else throw Error("PLAY_CLEANUP_REFUSED");
    }
    dirs.push(dir);
  }
  traverse(root);
  for (const file of files) unlinkSync(privatePath(root,path.relative(root,file)));
  for (const dir of dirs) rmdirSync(dir);
}

export async function runScript(options: Options, tree: CapturedTree, signal: AbortSignal) {
  const entry = entryFor(tree);
  if (entry !== "npm start" && !/^[\p{L}\p{N}_. -]+\.(?:py|[cm]?js)$/iu.test(entry)) throw Error("PROJECT_ENTRY_MISSING");
  const root = path.join(options.dataRoot, "play-"+randomUUID()), cwd=path.join(root,"workspace");
  mkdirSync(root);
  let safe = true;
  try {
    for (const dir of ["workspace","home","profile/local/Packages","profile/roaming","temp"]) mkdirSync(path.join(root,dir),{recursive:true});
    for (const file of tree.files) {
      const target=path.resolve(cwd,file.relative);
      if (!target.startsWith(cwd+path.sep) || file.relative.split(/[\\/]/).some(part=>!part || part.startsWith(".") || /[:]/.test(part))) continue;
      mkdirSync(path.dirname(target),{recursive:true});
      writeFileSync(privatePath(cwd,file.relative),Buffer.from(file.base64,"base64"),{flag:"wx"});
    }
    const python = /\.py$/i.test(entry) ? stagePython(root) : undefined;
    if (!python && /\.py$/i.test(entry)) throw Error("PYTHON_RUNTIME_MISSING");
    const node=realpathSync.native(options.node), env=isolatedEnvironment(root,process.env);
    const system=path.dirname(process.env.COMSPEC ?? "C:/Windows/System32/cmd.exe");
    const dirs = [path.dirname(node),path.dirname(options.shell),system,...(python?[python]:[])];
    env.PATH=dirs.join(path.delimiter);
    if (python) configureTk(env, python);
    env.NODE_DISABLE_COMPILE_CACHE="1";
    env.NPM_CONFIG_UPDATE_NOTIFIER="false";
    env.NPM_CONFIG_OFFLINE="true";
    const q=(s:string)=>JSON.stringify(s);
    writePrivate(root,"home/config.toml",['default_permissions="scoped"','[windows]','sandbox="mxc"','[permissions.scoped.filesystem]',
      '":minimal"="read"', ...[cwd,...dirs].map(dir=>q(dir)+'="read"'),q(path.join(root,"profile/local/Packages"))+'="write"',
      '[permissions.scoped.network]','enabled=false',''].join("\n"));
    // -I excludes the entry directory. Add only the read-only snapshot, after
    // the pinned standard library. Never interpolate a project path into code.
    const command = python ? [path.join(python,"python.exe"),"-I","-B","-S","-X","utf8","-c",
      "import os, runpy, sys; sys.argv.pop(0); sys.path.append(os.path.dirname(sys.argv[0])); runpy.run_path(sys.argv[0], run_name='__main__')",
      path.join(cwd,entry)] :
      entry==="npm start" ? [options.shell,"-NoLogo","-NoProfile","-NonInteractive","-Command","npm.cmd start; exit $LASTEXITCODE"] :
        [node,"--preserve-symlinks","--preserve-symlinks-main",path.join(cwd,entry)];
    signal.throwIfAborted();
    const owner=spawnOwnedEngine({...options,root,cwd,env,args:["sandbox","--permission-profile","scoped","--cd",cwd,"--",...command]});
    safe=false;
    let output="",stopping=false;
    const stop=()=>{stopping=true;try{owner.stop();}catch{ /* The result certificate remains mandatory. */ }};
    const timer=setTimeout(stop,300000);
    signal.addEventListener("abort",stop,{once:true});
    try {
      for(const pipe of [owner.child.stdout,owner.child.stderr]) {
        pipe.setEncoding("utf8");
        pipe.on("data",(chunk:string)=>{output=(output+chunk).slice(-16384);});
      }
      owner.child.stdin.on("error",()=>{}); owner.child.stdin.end();
      await new Promise<void>(resolve=>{owner.child.once("close",()=>resolve()); owner.child.once("error",()=>resolve());});
      const result=owner.result();
      if (!result?.processesEnded) throw Error("PLAY_EXIT_UNKNOWN");
      safe=true;
      return {exitCode:result.engineExitCode,stopped:stopping || result.forced,output:output.replace(/sk-[a-zA-Z0-9_-]{8,}/g,"[已隐藏]")};
    } finally { clearTimeout(timer);signal.removeEventListener("abort",stop); }
  } finally { if(safe) try{clean(options.dataRoot,root);}catch{ /* Leave uncertain entries intact. */ } }
}
