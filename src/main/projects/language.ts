import { randomUUID } from "node:crypto";
import path from "node:path";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, readdirSync, mkdirSync, writeFileSync } from "node:fs";

export function projectType(files: string[]) {
  if (!files.length) return "empty";
  if (files.includes("package.json")) return "node";
  if (files.some(name => /(?:^|\/)(?:package(?:-lock)?\.json|tsconfig\.json|pyproject\.toml|requirements\.txt|setup\.py)$/i.test(name) ||
      !/\.(?:html?|css|[cm]?js|json|md|txt|csv|py)$/i.test(name))) return "unsupported";
  if (files.some(name => /\.py$/i.test(name))) return "python";
  return files.some(name => /\.(?:html?|css|[cm]?js)$/i.test(name)) ? "web" : "plain";
}

// The two pinned PE files were Authenticode-checked on this Windows host.
// Deliberately do not search PATH, the project, Conda, venv or WindowsApps.
export function pythonRuntime() {
  if (!process.env.LOCALAPPDATA) return;
  const root = path.resolve(process.env.LOCALAPPDATA, "Programs/Python/Python312");
  const hashes: Record<string,string> = {
    "python.exe": "15b41a488c356c0e331facdea6c836a6cec021f12d5fde9844e7ca4a1aa0361a",
    "python312.dll": "c98ba3354a7d1f69bdca42560feec933ccba93afcc707391049a065e1079cddb",
  };
  const paths = [...Object.keys(hashes), "python3.dll", "vcruntime140.dll", "vcruntime140_1.dll", "DLLs", "Lib", "tcl"];
  try {
    for (const name of [...paths, "Lib/site-packages"]) {
      const target = path.join(root, name);
      if (lstatSync(target).isSymbolicLink() || realpathSync.native(target).toLowerCase() !== target.toLowerCase()) return;
      if (hashes[name] && createHash("sha256").update(readFileSync(target)).digest("hex") !== hashes[name]) return;
    }
    return { root, read: paths.map(name => path.join(root, name)), deny: path.join(root, "Lib/site-packages") };
  } catch { return; }
}

// Create a minimal private runtime so MXC never needs a grant on user AppData.
function pythonFiles(source: string, entries: string[]) {
  const files = new Map<string,Buffer>(), hash = createHash("sha256");
  function visit(relative: string) {
    const target = path.join(source, relative), stat = lstatSync(target);
    if (stat.isSymbolicLink() || stat.isDirectory() && realpathSync.native(target).toLowerCase() !== target.toLowerCase()) throw Error("PYTHON_RUNTIME_UNSAFE");
    if (stat.isDirectory()) {
      for (const name of readdirSync(target).sort()) {
        if (!/^(?:site-packages|__pycache__|test|tests|idlelib|ensurepip|turtledemo|venv)$/i.test(name)) visit(path.join(relative, name));
      }
    } else if (stat.isFile() && /\.(exe|dll|py|pyd|tcl|tm|enc|msg|gif)$/i.test(relative)) {
      if (stat.size>16*1024*1024 || files.size>3000 || stat.nlink !== 1) throw Error("PYTHON_RUNTIME_UNSAFE");
      const bytes = readFileSync(target);
      hash.update(JSON.stringify([relative,bytes.length])).update(bytes);
      files.set(relative,bytes);
    }
  }
  for (const relative of entries) visit(relative);
  return {hash:hash.digest("hex"),files};
}
export function stagePython(parent: string) {
  const runtime = pythonRuntime();
  if (!runtime) return;
  const bundle = pythonFiles(runtime.root, runtime.read.map(name=>path.basename(name)));
  if (bundle.hash !== "1ae96730e6e7eefedffdefb77dbfc289ed8f08540bc5f10c77794fbbe136273b") throw Error("PYTHON_RUNTIME_MISMATCH");
  const root = path.join(parent, "py-" + randomUUID().slice(0,12));
  mkdirSync(root);
  for (const [name,bytes] of bundle.files) {
    const target = path.join(root,name);
    mkdirSync(path.dirname(target),{recursive:true});
    writeFileSync(target,bytes,{flag:"wx"});
  }
  return root;
}
