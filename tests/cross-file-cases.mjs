// Published files are read from the locked installation, never patched there.
// Regression scripts run only inside the ordinary isolated command runner.
export const crossFileCases={
  "fast-deep-equal":{
    hash:"35c9869e8fd8268c951188b823754e8b2631e2e6166a5885a2c461abf86a4c6c",
    files:["LICENSE","README.md","package.json","index.js","react.js","es6/index.js","es6/react.js"],
    faults:[
      ["index.js","a.flags === b.flags","a.flags !== b.flags"],
      ["es6/index.js","!equal(i[1], b.get(i[0]))","!equal(i[0], b.get(i[0]))"]
    ],
    tests:[
      'import base from "./index.js";import es from "./es6/index.js";',
      'test("regexp flags",()=>{assert.equal(base(/ab/i,/ab/i),true);assert.equal(base(/ab/i,/ab/),false)});',
      'test("maps compare values recursively",()=>{const m=v=>new Map([["key",{v}]]);assert.equal(es(m(1),m(1)),true);assert.equal(es(m(1),m(2)),false)});'
    ]
  },
  dequal:{
    hash:"37af17369e67e74b0368fb659045f250f02c681aed46720aed45bdac3983e19d",
    files:["license","readme.md","package.json","dist/index.js","dist/index.mjs","lite/index.mjs","lite/index.js"],
    faults:[
      ["dist/index.js","foo.getTime() === bar.getTime()","foo.getTime() !== bar.getTime()"],
      ["lite/index.mjs","Object.keys(bar).length === len","Object.keys(bar).length !== len"]
    ],
    tests:[
      'import main from "./dist/index.js";import {dequal} from "./lite/index.mjs";',
      'test("dates compare by time",()=>{assert.equal(main.dequal(new Date(0),new Date(0)),true);assert.equal(main.dequal(new Date(0),new Date(1)),false)});',
      'test("lite objects",()=>{assert.equal(dequal({a:1},{a:1,b:2}),false);assert.equal(dequal({a:1},{a:1}),true)});'
    ]
  },
  picomatch:{
    hash:"32d9a9da9f911ec5a728b452d9c0c5e457dc1cc9f2c1a13398a9ed3c13e192f8",
    files:["index.js","posix.js","LICENSE","package.json","README.md","lib/constants.js","lib/parse.js","lib/picomatch.js","lib/scan.js","lib/utils.js"],
    faults:[
      ["lib/picomatch.js","opts.matchBase === true","opts.matchBase === false"],
      ["lib/utils.js","return segs[segs.length - 2];","return segs[segs.length - 1];"]
    ],
    tests:[
      'import match from "./index.js";import utils from "./lib/utils.js";',
      'test("matchBase option",()=>{assert.equal(match("*.js",{matchBase:true})("a/b.js"),true);assert.equal(match("*.js",{matchBase:false})("a/b.js"),false)});',
      'test("directory basename",()=>{assert.equal(utils.basename("a/b/"),"b");assert.equal(utils.basename("a/b"),"b")});'
    ]
  }
};
