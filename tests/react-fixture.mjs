// Only this generated tree is eligible for the synthetic React trial.
import { randomBytes } from "node:crypto";

export function createConsole(ids=Array.from({length:3},()=>randomBytes(2).toString("hex"))) {
  if(!Array.isArray(ids)||ids.length!==3||!ids.every(id=>typeof id==="string"&&/^[a-f0-9]{4}$/.test(id)))throw Error("REACT_IDS");
  const panel="Desk"+ids[0],skin="skin"+ids[1],filter="pick"+ids[2];
  const view="src/"+panel+".tsx",style="src/"+skin+".css",logic="src/"+filter+".ts";
  const initial={
    "package.json":JSON.stringify({name:"orbit-desk",private:true,type:"module",scripts:{dev:"vite",build:"vite build"},
      dependencies:{react:"19.3.1","react-dom":"19.3.1"},devDependencies:{vite:"8.3.4"}}),
    "index.html":'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Orbit</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>',
    "src/main.tsx":`import React from "react";
import {createRoot} from "react-dom/client";
import Desk from "./${panel}.js";
import "./base.css";
import "./${skin}.css";
createRoot(document.getElementById("root")!).render(<Desk/>);
`,
    [view]:`import React,{useState} from "react";
import {pick} from "./${filter}.js";
import {Summary,Sales,orders} from "./panels.js";
export default function Desk(){
  const [filtered,set]=useState(false);
  return <><aside><strong>◈ Orbit</strong>{["Workspace","Activity","Customers","Reports","Settings"].map(x=><p key={x}>{x}</p>)}</aside>
    <main><header><h1>Finance</h1><b>November 2026　/　JR</b></header>
    <Summary/>
    <section><Sales/><article><h3>Channels</h3><div className="ring">68%</div><footer>Direct · Referrals · Other</footer></article></section>
    <article><header><h3>Recent orders</h3><div><button onClick={()=>set(false)}>All</button>
    <button onClick={()=>set(true)}>Paid</button></div></header>
    <table><tbody>{orders.filter(row=>!filtered||pick(row)).map(([code,client,state,total])=>
      <tr key={code}><td>{code}</td><td>{client}</td><td><em>{state}</em></td><td>{total}</td></tr>)}</tbody></table>
    </article></main></>;
}
`,
    [logic]:'export const pick = (row:string[]) => row[2]==="Paid";\n',
    [style]:"aside{width:162px;background:#533d62}\nmain{margin-left:162px}\n",
    "src/panels.tsx":`import React from "react";
export const orders=[
  ["ORD-5218","Hearth Studio","Paid","$2,280"],["ORD-5217","Latitude","Pending","$980"],
  ["ORD-5216","Nori Press","Refunded","$420"],["ORD-5215","Bluebird","Pending","$1,240"],
  ["ORD-5214","Goodform","Paid","$3,510"],["ORD-5213","Juniper","Paid","$960"]
];
export function Summary(){
  return <div className="metrics">{[["Net revenue","$42,680","+12.1%"],["Orders","1,482","+8.6%"],["Customers","782","+3.8%"],["Avg. value","$28.80","+5.4%"]].map(([name,n,change])=>
    <article key={name}>{name}<h2>{n}</h2><small>{change} this month</small></article>)}</div>;
}
export function Sales(){
  return <article><h3>Weekly revenue</h3><div className="bars">{[43,67,54,73,61,85,76,55,81,92,72,98].map((n,i)=>
    <i key={i} style={{height:n+"%"}}/>)}</div><footer>Sep　　　　　　　　　Oct　　　　　　　　　Nov</footer></article>;
}
`,
    "src/base.css":`*{box-sizing:border-box}body{margin:0;background:#eef3f7;color:#213849;font:14px Arial,sans-serif}
aside{position:fixed;inset:0 auto 0 0;padding:32px 18px;color:white}strong{display:block;font-size:24px;margin:0 10px 47px}
p{padding:13px;color:#ccdde3}p:first-of-type{background:#ffffff25;border-radius:9px;color:white}
main{padding:24px}header{display:flex;align-items:center;justify-content:space-between}h1,h2,h3{margin:0}h1{font-size:28px}
b,footer{font-size:13px;color:#52687a}section,.metrics{display:grid;gap:16px;margin:18px 0;grid-template-columns:2fr 1fr}
.metrics{grid-template-columns:repeat(4,1fr)}article{background:white;padding:18px;border-radius:14px;min-width:0}
h2{margin:10px 0 6px;font-size:25px}small,em{color:#09735d}em{font:12px Arial;background:#e0f6ef;padding:4px 7px;border-radius:6px}
.bars{display:flex;align-items:end;gap:3%;height:132px;margin:14px 0;background:repeating-linear-gradient(#e7eff3 0 1px,transparent 1px 33px)}
i{background:#148981;border-radius:5px 5px 0 0;flex:1}i:last-child{background:#133950}
.ring{width:132px;height:132px;margin:14px auto;display:grid;place-items:center;border-radius:50%;font:bold 21px Arial;background:radial-gradient(white 48%,transparent 49%),conic-gradient(#148981 68%,#133950 68% 90%,#ffbf65 90%)}
footer{text-align:center}button{cursor:pointer;border:0;border-radius:7px;background:#e8eff3;color:#213849;padding:8px 14px}
button+button{margin-left:5px;background:#14736d;color:white}table{margin-top:8px;width:100%;border-collapse:collapse}
td{padding:10px 2px;border-top:1px solid #e7eff3}td:last-child{text-align:right;font-weight:bold}
@media(max-width:760px){body aside{position:static;width:100%;padding:14px}strong{margin:0}p,b{display:none}body main{margin:0;padding:12px}
.metrics{grid-template-columns:1fr 1fr;gap:10px}section{grid-template-columns:1fr}article{padding:12px}td{font-size:12px}footer{font-size:11px}}
`,
    "archive/Desk.tsx":"export default function Old(){return <h1>Finance</h1>}\n",
    "archive/skin.css":"aside{width:162px;background:#533d62}\n",
    "src/print.css":"aside{display:none}\n",
    "README.md":"Orbit order management. Preserve reports, order data and small screens."
  };
  const target={...initial,[view]:initial[view].replace(">Finance<",">Operations<").replace(">Paid<",">Pending<"),
    [style]:initial[style].replaceAll("162px","216px").replace("#533d62","#17364d"),
    [logic]:initial[logic].replace('"Paid"','"Pending"')};
  return {initial,target,view,style,logic,ids};
}
