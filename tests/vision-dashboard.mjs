// Fixed, synthetic reference. Only a validated set of CSS variables can vary.
// Neither the target values nor HTML/JS are sent as part of the code request.
import assert from "node:assert/strict";

export const initial = { rail:148, header:54, pad:14, gap:10, radius:4, tile:94, plot:224, side:248, row:34,
  page:"#f9f4ec", nav:"#322a4b", accent:"#993455", bars:"#cc7956", paper:"#fffefa", ink:"#28192f" };
export const goal = { rail:216, header:72, pad:28, gap:20, radius:14, tile:116, plot:272, side:304, row:44,
  page:"#eef2f8", nav:"#142940", accent:"#3165dc", bars:"#17aa91", paper:"#ffffff", ink:"#182d49" };
export const sizes = [[1280,880],[1000,880],[390,844]];
export const alternate = {rail:184,header:60,pad:22,gap:16,radius:10,tile:108,plot:256,side:280,row:40,
  page:"#f3f0ed",nav:"#30263b",accent:"#804ac8",bars:"#db7151",paper:"#ffffff",ink:"#261e31"};
export const limits = {rail:[100,320], header:[40,128], pad:[4,56], gap:[4,48], radius:[0,40],
  tile:[72,180], plot:[180,400], side:[180,400], row:[24,68]};
export function rules(tokens) {
  assert.deepEqual(Object.keys(tokens).sort(),Object.keys(initial).sort());
  return Object.keys(initial).map(k=>{
    const value=tokens[k], range=limits[k];
    if (range) assert.ok(Number.isInteger(value) && value>=range[0] && value<=range[1]);
    else assert.ok(typeof value==="string" && /^#[a-f0-9]{6}$/i.test(value));
    return "--"+k+":"+value+(range?"px":"");
  }).join(";");
}
export function page(tokens) {
  const stats=[["Total revenue","$84,290","+12.8%"],["New orders","1,284","+8.1%"],["Conversion","4.72%","+0.4%"],["Avg. order","$65.65","+3.2%"]];
  const orders=[["#3048","Lumen Studio","Berlin","Paid","$1,248"],["#3047","Finch & Co","Oslo","Pending","$740"],["#3046","Northwind","Paris","Paid","$568"],["#3045","Alpine Goods","London","Paid","$412"]];
  return `<!doctype html><html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<style>:root{${rules(tokens)}}*{box-sizing:border-box}body{font:14px Arial;color:var(--ink);margin:0;background:var(--page)}
aside{background:var(--nav);width:var(--rail);position:fixed;inset:0 auto 0 0;color:white;padding:26px 16px}
aside strong{font-size:22px;display:block;margin:0 12px 48px}aside p{padding:14px 16px;border-radius:9px;color:#cfdaed;margin:5px 0}aside p:first-of-type,button{background:var(--accent);color:white}
main{margin-left:var(--rail)}header,.line{display:flex;align-items:center;justify-content:space-between}
header{height:var(--header);background:var(--paper);padding:0 var(--pad);font-size:22px;font-weight:700}
button{border:0;border-radius:8px;padding:11px 18px;font:bold 13px Arial}
article,.stats,.charts{display:grid;gap:var(--gap);min-width:0}article{padding:var(--pad)}.stats{grid-template-columns:repeat(4,1fr)}
section{padding:20px;background:var(--paper);border-radius:var(--radius);min-width:0;overflow:hidden}
.stats section{height:var(--tile)}section strong{display:block;font-size:26px;margin:8px 0 4px;letter-spacing:-.6px}
small{color:#62738b;font-size:13px}em{font: bold 12px Arial;color:#168473}
.charts{grid-template-columns:minmax(0,1fr) var(--side)}.charts section{height:var(--plot)}b{font-size:16px}
.plot{height:calc(100% - 56px);display:flex;align-items:flex-end;justify-content:space-around;margin-top:14px;background:repeating-linear-gradient(to top,#e0e7ef 0 1px,transparent 1px 25%)}
.plot i{display:block;width:5%;background:var(--bars);border-radius:5px 5px 0 0}.plot i:last-child{background:var(--accent)}
.months{display:flex;justify-content:space-around;margin-top:10px;color:#647490;font-size:11px}
.ring{display:grid;place-items:center;width:calc(var(--plot)*.48);aspect-ratio:1;margin:14px auto;border-radius:100%;background:conic-gradient(var(--accent) 0 54%,var(--bars) 54% 86%,#ebbd66 86%)}.ring span{background:var(--paper);border-radius:100%;display:grid;place-items:center;width:70%;aspect-ratio:1;font-weight:bold;font-size:20px}
.legend{display:flex;justify-content:center;gap:12px;color:#53647a;font-size:12px}
table{margin-top:12px;width:100%;border-collapse:collapse;text-align:left;font-size:13px}tr{height:var(--row);border-top:1px solid #e5ebf3}td,th{padding:0 6px}th{color:#6a7d97;font-size:12px}td:last-child,th:last-child{text-align:right}mark{background:#e3f6ef;color:#16795d;border-radius:20px;padding:5px 10px}tr:nth-child(2) mark{background:#fff2d8;color:#99540e}
@media(max-width:760px){aside{display:none}main{margin:0}.stats{grid-template-columns:repeat(2,1fr)}.charts{grid-template-columns:1fr}article{padding:calc(var(--pad)*.6)}.stats section{padding:15px}.stats strong{font-size:22px}.months{font-size:9px}td:nth-child(3),th:nth-child(3){display:none}}
</style>
<aside><strong>◈ &nbsp; Meridian</strong>${["Overview","Orders","Customers","Inventory","Reports","Settings"].map((s,i)=>'<p>0'+(i+1)+' &nbsp; '+s+'</p>').join("")}</aside>
<main><header>Overview<button>Export CSV</button></header><article>
<div class="stats">${stats.map(([k,v,d])=>'<section><small>'+k+'</small><strong>'+v+'</strong><em>'+d+'</em></section>').join("")}</div>
<div class="charts"><section><div class="line"><b>Revenue trend</b><small>Last 12 months</small></div><div class="plot">${[32,48,40,55,68,49,60,76,65,88,77,95].map(n=>'<i style="height:'+n+'%"></i>').join("")}</div>
<div class="months">${"Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ").map(m=>'<span>'+m+'</span>').join("")}</div></section>
<section><b>Acquisition</b><div class="ring"><span>54%</span></div><div class="legend"><span>Direct 54%</span><span>Search 32%</span><span>Other 14%</span></div></section></div>
<section><div class="line"><b>Latest orders</b><small>View all →</small></div><table><thead><tr><th>Order</th><th>Customer</th><th>City</th><th>Status</th><th>Amount</th></tr></thead>
<tbody>${orders.map(items=>"<tr>"+items.map((s,i)=>'<td>'+(i===3?'<mark>'+s+'</mark>':s)+'</td>').join("")+"</tr>").join("")}</tbody></table></section>
</article></main></html>`;
}
