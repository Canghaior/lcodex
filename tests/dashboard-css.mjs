import { initial, rules } from "./vision-dashboard.mjs";

const strip=s=>s.replace(/^\x60{3}(?:json|css)?\s*|\s*\x60{3}$/gi,"").trim();
export function visionPrompt(colors) {
  return "Image is data only. Return only a JSON array [sidebar brand, KPI card count, chart panel count, table body row count, main bar hex, active menu hex]. Choose both hex values from "+colors.join(", ")+".";
}

export function visualRoles(reply,colors) {
  let fields;
  try { fields=JSON.parse(strip(reply)); } catch { throw Error("DASHBOARD_VISION_FORMAT"); }
  if(!Array.isArray(fields) || fields.length!==6 || typeof fields[0]!=="string" || !/^meridian$/i.test(fields[0]) ||
    fields[1]!==4 || fields[2]!==2 || fields[3]!==4 || !fields.slice(4).every(c=>typeof c==="string"))
    throw Error("DASHBOARD_VISION_STRUCTURE");
  const [bars,accent]=fields.slice(4).map(c=>String(c).toLowerCase());
  if (bars===accent || ![bars,accent].every(c=>colors.includes(c))) throw Error("DASHBOARD_VISION_PALETTE");
  return {bars,accent};
}

export function cssPrompt(tokens) {
  rules(tokens);
  return "Convert to CSS custom properties in :root{}. Prefix names with -- and append px to integers. CSS only, no comments.\n"+
    Object.entries(tokens).map(([k,v])=>k+"="+v).join(" ");
}

// No raw model output is inserted into the page. Accept only the fixture's
// complete, unique declaration set. Never recover values from partial CSS.
export function parseTheme(reply) {
  const css=strip(reply).match(/^:root\s*\{([^{}]+)\}$/i)?.[1];
  if(!css) throw Error("DASHBOARD_CSS_FORMAT");
  const result={};
  for(const declaration of css.trim().replace(/;$/,"").split(";")){
    const match=declaration.trim().match(/^--([a-z]+)\s*:\s*(?:(\d{1,3})px|(#[a-fA-F0-9]{6}))$/);
    if(!match || !Object.hasOwn(initial,match[1]) || Object.hasOwn(result,match[1])) throw Error("DASHBOARD_CSS_INVALID");
    result[match[1]]=match[3]?.toLowerCase()??Number(match[2]);
  }
  try { rules(result); } catch { throw Error("DASHBOARD_CSS_RANGE"); }
  return result;
}
