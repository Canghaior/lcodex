// Rank only names already admitted by the workspace capture. No filesystem
// lookup, project instructions, or permission changes are involved.
export function projectIndex(files: readonly string[], prompt: string, profiled: boolean, scope?: string) {
  const request = prompt.replaceAll("\\", "/").toLowerCase();
  const folder = scope?.toLowerCase();
  const terms = (text: string): string[] => text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  const keywords = new Set(terms(prompt));
  const entries = files.map(file => {
    const name = file.replaceAll("\\", "/").toLowerCase();
    const base = name.slice(name.lastIndexOf("/") + 1);
    const stem = base.replace(/(?:\.(?:spec|test))?\.[^.]+$/, "");
    const inScope = folder && name.startsWith(folder + "/");
    const named = request.includes(name) && name.includes("/");
    const entry = /^(?:package\.json|readme\.md|agents\.md|index\.html|main\.py)$/.test(name);
    const qualifiedElsewhere = request.includes("/" + base);
    const rank = !profiled ? 0 : named ? 100 : entry ? 75 : qualifiedElsewhere ? 0 : request.includes(base) ? 80 :
      stem.length >= 2 && request.includes(stem) ? 50 :
      terms(file.slice(name.lastIndexOf("/") + 1).split(".")[0]!).some(term => keywords.has(term)) ? 40 : 0;
    return { file, score: rank + (profiled && inScope ? 10 : 0) };
  });
  if (profiled) entries.sort((a, b) => b.score - a.score);
  const index: string[] = [];
  let bytes = 2;
  for (const { file } of entries) {
    if (index.length === 80) break;
    const extra = Buffer.byteLength(JSON.stringify(file)) + Number(index.length > 0);
    if (bytes + extra > 6144) {
      if (profiled) continue;
      break;
    }
    index.push(file);
    bytes += extra;
  }
  return index;
}
