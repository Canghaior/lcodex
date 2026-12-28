// Hidden acceptance fixture. No page-specific targets or patch mappings go
// into the agent. Each run has fresh module names and a separate print style.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const records=[
  ["Bristol","Leeds","Electronics","JM",28],["London","Glasgow","Apparel","BE",11],["Dover","Cardiff","Glassware","IS",33],
  ["Liverpool","York","Textiles","JK",68],["Reading","Bath","Packaging","EN",56],["Oxford","Exeter","Stationery","KP",42],
  ["Cambridge","Derby","Machinery","TF",94],["Sheffield","Hull","Books","SO",87],["Norwich","Watford","Furniture","DM",80]
];
const headings=["Queued","In transit","Arriving today"];

function markup(sheets,print) {
  const links=sheets.map(name=>'<link rel="stylesheet" href="'+name+'">').join("\n");
  const lanes=headings.map((name,col)=>{
    const items=records.slice(col*3,col*3+3).map(([a,b,c,d,p],i)=>
      '<article class="shipment"><div class="line"><b>RX–'+(8714-col*3-i)+'</b><small>'+c+'</small></div>'+
      '<h3>'+a+' <span>→</span> '+b+'</h3><div class="line"><span>ETA '+(10+col*2+i)+':30</span><strong>'+p+'%</strong></div>'+
      '<div class="track"><i style="width:'+p+'%"></i></div><div class="line"><em>'+d+'</em><span>'+(8+col+i*2)+' parcels &nbsp; · &nbsp; '+(236+17*i+col*72)+' kg</span></div></article>').join("");
    return '<section class="lane"><h2><i></i>'+name+' &nbsp; <span>03</span></h2>'+items+'</section>';
  }).join("");
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'self\' \'unsafe-inline\'"><title>Relay | Dispatch board</title>\n'+links+
    '\n<link rel="stylesheet" media="print" href="'+print+'">\n<style>\n'+
    '*{box-sizing:border-box}body{margin:0;color:#193542;font:14px Arial,sans-serif}.line,header,h2{display:flex;align-items:center;justify-content:space-between}'+
    'header{color:white;padding:0 32px}header b{font-size:22px}header span{font-size:15px;color:#d8eafa}header button{background:#c3f0e0;border:0;border-radius:8px;padding:11px 18px;font-weight:bold;color:#153344}'+
    '.lane{display:grid;gap:inherit;min-width:0;--tone:#955ccb}.lane:nth-child(2){--tone:#2774c8}.lane:nth-child(3){--tone:#048775}'+
    'h2{font-size:16px;height:22px;margin:0;justify-content:start}h2 i{height:9px;width:9px;background:var(--tone);border-radius:50%;margin-right:9px}'+
    'h3{font-size:19px;margin:11px 0 8px}small{background:#edf3f8;border-radius:5px;padding:3px 7px}span,small{color:#567082;font-size:13px}'+
    'em{border-radius:50%;background:var(--tone);color:#fff;font:11px/24px Arial;text-align:center;width:24px}strong{color:var(--tone)}'+
    '.track{margin:5px 0 9px;background:#e8eff0}.track i{display:block;height:5px;background:var(--tone);border-radius:5px}'+
    '@media(max-width:760px){main.board{grid-template-columns:1fr}header span{display:none}header{padding:0 16px}}'+
    '</style></head><body><header class="topbar"><b>◈ Relay</b><span>Dispatch board &nbsp; / &nbsp; 9 active shipments</span><button>Filter routes</button></header>'+
    '<main class="board">'+lanes+'</main></body></html>';
}

export function createDispatch(){
  const names=Array.from({length:5},()=>"ui/"+randomBytes(3).toString("hex")+".css");
  const [a,b,c,print,unused]=names;
  const initial={
    "index.html":markup([a,b,c],print),
    [a]:"body{background:#f8f0e6}\n.topbar{height:58px;background:#57425f}\n",
    [b]:".board{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;padding:16px}\n",
    [c]:".shipment{background:#fffaf1;height:156px;padding:16px;border-radius:4px}\n",
    [print]:".topbar{height:38px;background:#ffffff}\n.shipment{height:120px}\n",
    [unused]:".board{display:grid;gap:8px}\n.shipment{background:#f0e1ed}\n",
    "docs/index.html":"<title>Archived poster</title>",
    "README.md":"Static site. No package manager. The print version and archive are independent."
  };
  const target={...initial,
    [a]:"body{background:#e7eff3}\n.topbar{height:80px;background:#123747}\n",
    [b]:".board{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;padding:32px}\n",
    [c]:".shipment{background:#ffffff;height:184px;padding:16px;border-radius:16px}\n"};
  return {initial,target,active:[a,b,c]};
}

export function writeTree(dir,tree) {
  for(const [file,data] of Object.entries(tree)){
    const full=path.join(dir,file);
    mkdirSync(path.dirname(full),{recursive:true});
    writeFileSync(full,data,{flag:"wx"});
  }
}
