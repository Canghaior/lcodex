import path from "node:path";
import { isObject } from "./rpc.js";

function requireValue(value: unknown, code = "PROJECT_TOOL_REFUSED"): asserts value { if (!value) throw new Error(code); }
const MAX_OUTPUT_TOKENS = 4096, MAX_YIELD_MS = 30000;
function allowedPatchParts(relative: string, rootMarker: string) {
  return relative.split("/").every(part => part.length > 0 && part !== "." && part !== ".." && !/[\x00-\x1f:<>"|?*]/.test(part) && !/[. ]$/.test(part) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part) &&
    ![".git", ".codex", ".agents", ".ssh", ".aws", ".azure", ".kube", ".gnupg", ".npmrc", ".pypirc", ".git-credentials", "credentials.json", "node_modules", rootMarker.toLowerCase()].includes(part.toLowerCase()) &&
    !/^(\.env($|\.)|id_rsa($|\.)|id_ed25519($|\.))/i.test(part) && !/\.(pem|key|p12|pfx|keystore)$/i.test(part));
}
export function validWritableSubdirectory(value: unknown, rootMarker: string): value is string {
  return typeof value === "string" && value.length > 0 && value.length < 240 && !path.isAbsolute(value) &&
    !/[\\'\[\]{}()!\x7f]/.test(value) && value.split("/").every(part => part === part.trim() &&
      !/^(?:id_dsa|id_ecdsa)(?:\.|$)/i.test(part) && !/^(?:conin\$|conout\$|com[¹²³]|lpt[¹²³])(?:\.|$)/i.test(part)) &&
    allowedPatchParts(value, rootMarker);
}
// The engine's generic schema makes these optional. Our fixed execution contract
// requires them, so communicate that in the schema as well as checking outputs.
// This does not fill in or rewrite a model call or weaken the execution boundary.
export function projectModelTools(tools: Record<string, unknown>[], workspace: string, shell: string) {
  return tools.flatMap(tool => {
    if (tool.type === "custom" && tool.name === "apply_patch") return [structuredClone(tool)];
    if (tool.type !== "function" || tool.name !== "exec_command") return [];
    const result = structuredClone(tool);
    requireValue(isObject(result.parameters) && isObject(result.parameters.properties), "PROJECT_TOOL_SCHEMA_REFUSED");
    result.parameters.properties.shell = { type: "string", enum: [shell], description: "Required pinned shell executable." };
    result.parameters.properties.login = { type: "boolean", enum: [false] };
    result.parameters.properties.workdir = { type: "string", enum: [workspace] };
    result.parameters.properties.max_output_tokens = { type: "integer", minimum: 1, maximum: MAX_OUTPUT_TOKENS, description: "Output cap, at most 4096 tokens. Read focused excerpts instead of increasing this limit." };
    result.parameters.properties.yield_time_ms = { type: "integer", minimum: 1, maximum: MAX_YIELD_MS, description: "Wait at most 30000 ms; normally use 10000." };
    result.parameters.required = ["cmd", "shell", "login", "workdir"];
    result.parameters.additionalProperties = false;
    for (const key of Object.keys(result.parameters.properties)) if (!["cmd", "shell", "login", "workdir", "yield_time_ms", "max_output_tokens"].includes(key)) delete result.parameters.properties[key];
    return [result];
  });
}
export function projectToolPolicy(workspace: string, shell: string, rootMarker: string, readOnlyAssets: readonly string[] = [], writableSubdirectory?: string) {
  const root = path.resolve(workspace);
  const equal = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  if (writableSubdirectory !== undefined) {
    requireValue(validWritableSubdirectory(writableSubdirectory, rootMarker), "PROJECT_WRITE_SCOPE_INVALID");
  }
  const scope = process.platform === "win32" ? writableSubdirectory?.toLowerCase() : writableSubdirectory;
  function relativeFile(file: string) {
    requireValue(!file.startsWith("\\\\") && !file.startsWith("//") && file.length < 512, "PROJECT_PATCH_NAMESPACE_REFUSED");
    // Codex's patch tool commonly receives absolute paths. Admit only an exact
    // descendant of this isolated root; still validate every relative segment.
    const relative = path.isAbsolute(file) ? path.relative(root, path.resolve(file)).replaceAll("\\", "/") : file.replaceAll("\\", "/");
    requireValue(!readOnlyAssets.some(asset => equal(asset, relative)), "PROJECT_ASSET_READ_ONLY");
    requireValue(relative.length < 240 && !path.isAbsolute(relative), "PROJECT_PATCH_PATH_REFUSED");
    requireValue(allowedPatchParts(relative, rootMarker), "PROJECT_PATCH_PATH_REFUSED");
    // This narrows every patch header, including both endpoints of a move.
    // Shell commands still require the real native sandbox; this is no shell filter.
    requireValue(scope === undefined || (process.platform === "win32" ? relative.toLowerCase() : relative).startsWith(scope + "/"), "PROJECT_WRITE_SCOPE_REFUSED");
    return process.platform === "win32" ? relative.toLowerCase() : relative;
  }
  return {
    functionCall(name: string, args: Record<string, unknown>) {
      // General shell contents are governed by the actual MXC sandbox. This
      // envelope check is deliberately not a shell parser or an OS boundary.
      requireValue(name === "exec_command" && Object.keys(args).every(key => ["cmd", "workdir", "shell", "login", "yield_time_ms", "max_output_tokens"].includes(key)), "PROJECT_TOOL_FIELDS_REFUSED");
      requireValue(typeof args.cmd === "string" && args.cmd.length > 0 && Buffer.byteLength(args.cmd) <= 8192 && !args.cmd.includes("\0"), "PROJECT_COMMAND_SIZE_REFUSED");
      requireValue(args.shell === shell && args.login === false, "PROJECT_SHELL_REFUSED");
      requireValue(args.workdir === undefined || typeof args.workdir === "string" && path.isAbsolute(args.workdir) && equal(path.resolve(args.workdir), root), "PROJECT_CWD_REFUSED");
      requireValue(args.yield_time_ms === undefined || Number.isSafeInteger(args.yield_time_ms) && Number(args.yield_time_ms) >= 1 && Number(args.yield_time_ms) <= MAX_YIELD_MS, "PROJECT_YIELD_REFUSED");
      requireValue(args.max_output_tokens === undefined || Number.isSafeInteger(args.max_output_tokens) && Number(args.max_output_tokens) >= 1 && Number(args.max_output_tokens) <= MAX_OUTPUT_TOKENS, "PROJECT_OUTPUT_REFUSED");
    },
    patch(input: string) {
      input = input.replaceAll("\r\n", "\n");
      requireValue(Buffer.byteLength(input) <= 32_768 && input.startsWith("*** Begin Patch\n") && input.trimEnd().endsWith("*** End Patch"), "PROJECT_PATCH_FORMAT_REFUSED");
      let files = 0;
      const targets = new Set<string>();
      for (const line of input.split("\n")) {
        const header = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/);
        if (header) { targets.add(relativeFile(header[1]!)); files++; }
        else if (line.startsWith("*** ")) requireValue(["*** Begin Patch", "*** End Patch", "*** End of File"].includes(line));
      }
      requireValue(files > 0 && files <= 16);
      // Native verification rejects repeated paths without emitting fileChange.
      // Check every source and destination first so scope errors take priority.
      requireValue(targets.size === files, "PROJECT_PATCH_DUPLICATE_TARGET");
    },
  };
}
