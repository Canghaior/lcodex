// Published files are read from the locked installation, never patched there.
// Regression scripts run only inside the ordinary isolated command runner.
const lodash={
  package:"lodash",
  hash:"4fcda35d9ba5c03697ae9b1463b3b088c99531da65048a99911f9c4883be2cc7",
  entries:["chunk","dropRight","takeRight","range","rangeRight","clamp","repeat","mean","sum","max","min","orderBy","sortedIndex","sortedUniq","findIndex","map"]
};
export const crossFileCases={
  xmlbuilder:{
    hash:"08b15e9ff4ea3d0f9ab8cc8c7fec5b692e3c2c6784744e754382cea9390f21cc",
    files:[
      "LICENSE","README.md","package.json","lib/Derivation.js",
      "lib/DocumentPosition.js","lib/NodeType.js","lib/OperationType.js","lib/Utility.js",
      "lib/WriterState.js","lib/XMLAttribute.js","lib/XMLCData.js","lib/XMLCharacterData.js",
      "lib/XMLComment.js","lib/XMLDOMConfiguration.js","lib/XMLDOMErrorHandler.js","lib/XMLDOMImplementation.js",
      "lib/XMLDOMStringList.js","lib/XMLDTDAttList.js","lib/XMLDTDElement.js","lib/XMLDTDEntity.js",
      "lib/XMLDTDNotation.js","lib/XMLDeclaration.js","lib/XMLDocType.js","lib/XMLDocument.js",
      "lib/XMLDocumentCB.js","lib/XMLDocumentFragment.js","lib/XMLDummy.js","lib/XMLElement.js",
      "lib/XMLNamedNodeMap.js","lib/XMLNode.js","lib/XMLNodeFilter.js","lib/XMLNodeList.js",
      "lib/XMLProcessingInstruction.js","lib/XMLRaw.js","lib/XMLStreamWriter.js","lib/XMLStringWriter.js",
      "lib/XMLStringifier.js","lib/XMLText.js","lib/XMLTypeInfo.js","lib/XMLUserDataHandler.js",
      "lib/XMLWriterBase.js","lib/index.js"
    ],
    faults:[
      ["lib/XMLDeclaration.js","version = '1.0';","version = '1.1';"],
      ["lib/XMLWriterBase.js","' -->' + this.endline","' -- >' + this.endline"],
      ["lib/XMLStringifier.js","'&gt;'","'&lt;'"]
    ],
    tests:[
      'import xml from "./lib/index.js";',
      'test("default XML declaration",()=>assert.equal(xml.create("book",{headless:true}).dec().end(),\'<?xml version="1.0"?><book/>\'));',
      'test("well-formed comment",()=>assert.equal(xml.create("book",{headless:true}).com("note").end(),"<book><!-- note --></book>"));',
      'test("text escaping",()=>assert.equal(xml.create("n",{headless:true}).txt("x>y & a<b").end(),"<n>x&gt;y &amp; a&lt;b</n>"));',
      'test("nested text",()=>assert.equal(xml.create("book",{headless:true}).ele("title","ok").end(),"<book><title>ok</title></book>"));'
    ]
  },
  "lodash-arrays":{...lodash,
    faults:[
      ["chunk.js","size = 1;","size = 2;"],
      ["takeRight.js","n = length - n;","n = length + n;"],
      ["dropRight.js","n = length - n;","n = length + n;"]
    ],
    tests:[
      'import chunk from "./chunk.js"; import take from "./takeRight.js"; import drop from "./dropRight.js";',
      'test("default chunk width",()=>{assert.deepEqual(chunk([1,2]),[[1],[2]])});',
      'test("take suffix",()=>{assert.deepEqual(take([1,2,3],2),[2,3]);assert.deepEqual(take([1],3),[1])});',
      'test("drop suffix",()=>{assert.deepEqual(drop([1,2,3],2),[1]);assert.deepEqual(drop([1],3),[])});',
      'test("positive width",()=>assert.deepEqual(chunk([1,2,3],2),[[1,2],[3]]));'
    ]
  },
  "lodash-numeric":{...lodash,
    faults:[
      ["_baseRange.js","start += step;","start -= step;"],
      ["_baseClamp.js","number <= upper","number >= upper"],
      ["_baseRepeat.js","n % 2","n % 3"]
    ],
    tests:[
      'import range from "./range.js";import right from "./rangeRight.js";import clamp from "./clamp.js";import repeat from "./repeat.js";',
      'test("range and reversed range",()=>{assert.deepEqual(range(3,0,-1),[3,2,1]);assert.deepEqual(right(1,7,2),[5,3,1])});',
      'test("clamp both bounds",()=>{assert.equal(clamp(12,-1,4),4);assert.equal(clamp(-7,-1,4),-1)});',
      'test("repeat strings",()=>{for(let n=1;n<8;n++)assert.equal(repeat("ab",n),"ab".repeat(n))});',
      'test("empty range",()=>assert.deepEqual(range(2,2),[]));'
    ]
  },
  "lodash-stats":{...lodash,
    faults:[
      ["_baseSum.js","result + current","result - current"],
      ["_baseMean.js"," / length"," * length"],
      ["_baseGt.js","value > other","value < other"]
    ],
    tests:[
      'import sum from "./sum.js";import mean from "./mean.js";import max from "./max.js";import min from "./min.js";',
      'test("signed sum",()=>assert.equal(sum([2,4,-1]),5));',
      'test("mean uses sum",()=>assert.equal(mean([2,4,6]),4));',
      'test("largest number",()=>assert.equal(max([-8,-3,-6]),-3));',
      'test("minimum and empty inputs",()=>{assert.equal(min([-8,-3]),-8);assert.equal(sum([]),0);assert.ok(Number.isNaN(mean([])))});'
    ]
  },
  "lodash-order":{...lodash,
    faults:[
      ["_compareMultiple.js","order == 'desc' ? -1 : 1","order == 'desc' ? 1 : 1"],
      ["_baseSortedIndex.js","(computed < value)","(computed <= value)"],
      ["_baseSortedUniq.js","!eq(computed, seen)","eq(computed, seen)"]
    ],
    tests:[
      'import order from "./orderBy.js";import index from "./sortedIndex.js";import unique from "./sortedUniq.js";',
      'test("stable secondary descending order",()=>{const rows=[{a:2,b:3},{a:1,b:1},{a:1,b:4}];assert.deepEqual(order(rows,["a","b"],["asc","desc"]),[rows[2],rows[1],rows[0]])});',
      'test("insert before duplicates",()=>assert.equal(index([1,3,3,5],3),1));',
      'test("sorted unique values",()=>assert.deepEqual(unique([1,1,2,2,3]),[1,2,3]));',
      'test("empty input",()=>assert.deepEqual(unique([]),[]));'
    ]
  },
  semver:{
    hash:"4703b5699046f5942e10a48a38b22d1300107bb6544af6c807c96597429f52eb",
    files:[
      "LICENSE","README.md","bin/semver.js","classes/comparator.js",
      "classes/index.js","classes/range.js","classes/semver.js","functions/clean.js",
      "functions/cmp.js","functions/coerce.js","functions/compare-build.js","functions/compare-loose.js",
      "functions/compare.js","functions/diff.js","functions/eq.js","functions/gt.js",
      "functions/gte.js","functions/inc.js","functions/lt.js","functions/lte.js",
      "functions/major.js","functions/minor.js","functions/neq.js","functions/parse.js",
      "functions/patch.js","functions/prerelease.js","functions/rcompare.js","functions/rsort.js",
      "functions/satisfies.js","functions/sort.js","functions/truncate.js","functions/valid.js",
      "index.js","internal/constants.js","internal/debug.js","internal/identifiers.js",
      "internal/lrucache.js","internal/parse-options.js","internal/re.js","package.json",
      "preload.js","ranges/gtr.js","ranges/intersects.js","ranges/ltr.js",
      "ranges/max-satisfying.js","ranges/min-satisfying.js","ranges/min-version.js","ranges/outside.js",
      "ranges/simplify.js","ranges/subset.js","ranges/to-comparators.js","ranges/valid.js"],
    faults:[
      ["ranges/max-satisfying.js","maxSV.compare(v) === -1","maxSV.compare(v) === 1"],
      ["ranges/min-satisfying.js","minSV.compare(v) === 1","minSV.compare(v) === -1"],
      ["functions/rsort.js","compareBuild(b, a, loose)","compareBuild(a, b, loose)"]
    ],
    tests:[
      'import semver from "./index.js";',
      'const versions=["2.3.0","1.0.0","2.7.1","2.0.0","3.0.0-beta.1"];',
      'test("maxSatisfying for unordered releases",()=>assert.equal(semver.maxSatisfying(versions,"^2.0.0"),"2.7.1"));',
      'test("minSatisfying excludes other major versions",()=>assert.equal(semver.minSatisfying(versions,"^2.0.0"),"2.0.0"));',
      'test("rsort prioritizes build numbers in descending order",()=>assert.deepEqual(semver.rsort(["1.0.0+2","1.0.0+10","2.0.0"]),["2.0.0","1.0.0+10","1.0.0+2"]));',
      'test("empty range and prerelease behavior",()=>{assert.equal(semver.minSatisfying(versions,">4"),null);assert.equal(semver.satisfies("2.0.0-beta.1","^2"),false)});'
    ]
  },
  "js-yaml":{
    hash:"c503497d573a75a5dc8a9d971e0f2461daa0560a4b2e8fe95bb901da9714f595",
    files:[
      "LICENSE","README.md","index.js","lib/common.js",
      "lib/dumper.js","lib/exception.js","lib/loader.js","lib/schema.js",
      "lib/schema/core.js","lib/schema/default.js","lib/schema/failsafe.js","lib/schema/json.js",
      "lib/snippet.js","lib/type.js","lib/type/binary.js","lib/type/bool.js",
      "lib/type/float.js","lib/type/int.js","lib/type/map.js","lib/type/merge.js",
      "lib/type/null.js","lib/type/omap.js","lib/type/pairs.js","lib/type/seq.js",
      "lib/type/set.js","lib/type/str.js","lib/type/timestamp.js","package.json"],
    faults:[
      ["lib/type/bool.js","max === 5","max === 4"],
      ["lib/type/int.js","parseInt(value.slice(2), 16)","parseInt(value.slice(2), 10)"],
      ["lib/type/timestamp.js","date.getTime() - delta","date.getTime() + delta"]
    ],
    tests:[
      'import yaml from "./index.js";',
      'test("mixed case boolean",()=>{for(const s of ["False","FALSE","false"])assert.equal(yaml.load(s),false)});',
      'test("hexadecimal integer with sign",()=>{assert.equal(yaml.load("-0x2A"),-42);assert.equal(yaml.load("0x10"),16)});',
      'test("timestamp converts both timezone offsets to UTC",()=>{for(const [s,want] of [["+02:30","09:30"],["-03:00","15:00"]])assert.equal(yaml.load("2024-02-29T12:00:00"+s).toISOString(),"2024-02-29T"+want+":00.000Z")});',
      'test("quoted text and other bases",()=>{assert.equal(yaml.load(\'"FALSE"\'),"FALSE");assert.equal(yaml.load("0b11"),3);assert.equal(yaml.load("0o11"),9)});'
    ]
  },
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
