import test from "node:test";
import assert from "node:assert/strict";
import { projectType, pythonRuntime } from "../dist/src/main/projects/language.js";

test("only simple source projects bypass package manifest",()=>{
  for (const [files,expected] of [[[],"empty"],[["index.html","src/helper.js"],"web"],[["main.py","test.py"],"python"],
      [["package.json"],"node"],[["sub/package.json"],"unsupported"],[["Main.java"],"unsupported"],[["setup.py"],"unsupported"],[["README.md"],"unsupported"]])
    assert.equal(projectType(files),expected);
});
test("unrecognized interpreter locations fail closed",()=>{
  const original=process.env.LOCALAPPDATA;
  try {process.env.LOCALAPPDATA=process.cwd();assert.equal(pythonRuntime(),undefined);}
  finally {process.env.LOCALAPPDATA=original;}
});
