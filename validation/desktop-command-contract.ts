import { isObject } from "./rpc.js";
import { ResponsesStream } from "./responses-stream.js";
import { prepareSerialResponse } from "./serial-response.js";
import { projectToolPolicy } from "./project-tool-policy.js";

type Options = { extendedOutput?: boolean; expandedReads?: boolean; workspace: string; shell: string; rootMarker: string; readOnlyAssets: readonly string[]; readOnly: boolean;
  configuredVerification?: string; verifyCommand?: string; writableSubdirectory?: string };
function requireValue(value: unknown, code = "PROJECT_COMMAND_CONTRACT_REFUSED"): asserts value {
  if (!value) throw new Error(code);
}

function cwdPrefix(workspace: string, version: 1 | 2 = 1) {
  const quoted = "'" + workspace.replaceAll("'", "''") + "'";
  return `# lcodex:cwd-check:v${version}\n` + (version === 2 ? "$ErrorActionPreference = 'Stop'\n" : "") +
    "if (-not [string]::Equals((Get-Location).ProviderPath, " + quoted +
    ", [StringComparison]::OrdinalIgnoreCase)) { throw 'LCODEX_PROJECT_CWD_MISMATCH' }\n# lcodex:command\n";
}

export function guardedPowerShellCommand(command: string, workspace: string, configuredVerification?: string) {
  // Only the exact frozen user-selected verification receives strict PowerShell
  // error handling. Ordinary commands and existing v1 histories keep their behavior.
  return cwdPrefix(workspace, command === configuredVerification ? 2 : 1) + command;
}

// After verifying the entire upstream batch, a bare blank line inside an
// Add File body has exactly one representation in the native patch grammar.
// Never infer a missing prefix for nonempty code or change an update hunk.
function normalizeAddedLines(input: string) {
  const lines = input.split("\n");
  let adding = false, changed = false;
  for (const [i, raw] of lines.entries()) {
    const line = raw.endsWith("\r") ? raw.slice(0,-1) : raw;
    if (line.startsWith("*** ")) {
      if (adding) requireValue(/^\*\*\* (?:Add File: .+|Update File: .+|Delete File: .+|End Patch)$/.test(line),
        "PROJECT_PATCH_FORMAT_REFUSED");
      adding = line.startsWith("*** Add File: ");
    } else if (adding && line === "") {
      lines[i] = "+" + raw;
      changed = true;
    } else if (adding) requireValue(line.startsWith("+"), "PROJECT_PATCH_FORMAT_REFUSED");
  }
  return changed ? lines.join("\n") : input;
}

// Only the command is a model decision. Execution parameters belong to the host.
// This contract narrows the native tool; it does not parse or grant shell rights.
export function desktopCommandContract(options: Options) {
  const native = projectToolPolicy(options.workspace, options.shell, options.rootMarker, options.readOnlyAssets, options.writableSubdirectory);
  const commandArguments = (cmd: string) => ({
    cmd: guardedPowerShellCommand(cmd, options.workspace, options.configuredVerification), shell: options.shell, login: false, workdir: options.workspace,
    yield_time_ms: 30000, max_output_tokens: options.expandedReads ? 4096 : 1024,
  });
  const policy = {
    functionCall(name: string, args: Record<string, unknown>) {
      requireValue(name === "exec_command" && Object.keys(args).length === 1 && Object.hasOwn(args, "cmd"));
      requireValue(typeof args.cmd === "string" && args.cmd.length > 0);
      native.functionCall(name, commandArguments(args.cmd));
      requireValue(options.verifyCommand === undefined || args.cmd === options.verifyCommand, "TASK_VERIFICATION_REQUIRED");
    },
    patch(input: string) {
      requireValue(!options.readOnly, "TASK_READ_ONLY");
      requireValue(options.verifyCommand === undefined, "TASK_VERIFICATION_REQUIRED");
      native.patch(input);
    },
  };
  return {
    tools(engineTools: Record<string, unknown>[]) {
      requireValue(engineTools.some(tool => tool.type === "function" && tool.name === "exec_command"), "PROJECT_COMMAND_TOOL_MISSING");
      return [
        { type: "function", name: "exec_command",
          description: options.expandedReads ? "Run a PowerShell command in the isolated project. Supply only cmd. Up to 4096 output tokens. Read a small relevant file once, use targeted ranges for large files, group independent reads." + (options.configuredVerification ? " Run configured verification separately." : "") : "Run a command in the selected isolated project. The host fixes PowerShell, working directory, no login shell, 1024 output tokens and bounded execution. Supply only cmd. First locate relevant functions/line numbers, then read short targeted ranges (normally at most 60 lines); never dump whole large files. Do not reread already observed ranges.",
          parameters: { type: "object", properties: { cmd: { type: "string", maxLength: 8192 - Buffer.byteLength(cwdPrefix(options.workspace)),
            ...(options.verifyCommand === undefined ? {} : { enum: [options.verifyCommand] }) } },
          required: ["cmd"], additionalProperties: false } },
        ...(!options.readOnly && options.verifyCommand === undefined
          ? engineTools.filter(tool => tool.type === "custom" && tool.name === "apply_patch").map(tool => structuredClone(tool)) : []),
      ];
    },
    response(wire: string, response: Record<string, unknown>) {
      // Validate the complete upstream stream, including later calls, before
      // adapting anything. Rejected operations are never exposed to the engine.
      const validated = prepareSerialResponse(wire, response, policy, options.extendedOutput);
      requireValue(options.verifyCommand === undefined || validated.calls.length <= 1, "TASK_VERIFICATION_REQUIRED");
      const mapped = new Map<string, string>();
      const patches = new Map<string, string>();
      const output = (response.output as Record<string, unknown>[]).map(item => {
        if (options.extendedOutput && item.type === "custom_tool_call" && item.name === "apply_patch" && typeof item.input === "string") {
          const input = normalizeAddedLines(item.input);
          if (input !== item.input) {
            policy.patch(input);
            patches.set(String(item.id), input);
            return { ...item, input };
          }
        }
        if (item.type !== "function_call") return structuredClone(item);
        const args = JSON.parse(String(item.arguments)) as Record<string, unknown>;
        requireValue(typeof args.cmd === "string" && args.cmd.length > 0);
        const argumentsText = JSON.stringify(commandArguments(args.cmd));
        mapped.set(String(item.id), argumentsText);
        return { ...item, arguments: argumentsText };
      });
      const adapted = { ...response, output }, events: Record<string, unknown>[] = [];
      const emitted = new Set<string>();
      const parser = new ResponsesStream(event => {
        const type = String(event.type), id = String(event.item_id);
        if (type === "response.completed") event = { ...event, response: adapted };
        else if (["response.output_item.added", "response.output_item.done"].includes(type) && isObject(event.item) && mapped.has(String(event.item.id))) {
          // Preserve an initially empty argument buffer; completed items always
          // contain the same arguments as the final response.
          event = { ...event, item: { ...event.item, arguments: type.endsWith(".added") && event.item.arguments === ""
            ? "" : mapped.get(String(event.item.id)) } };
        } else if (["response.output_item.added", "response.output_item.done"].includes(type) && isObject(event.item) && patches.has(String(event.item.id))) {
          event = { ...event, item: { ...event.item, input: type.endsWith(".added") && event.item.input === ""
            ? "" : patches.get(String(event.item.id)) } };
        } else if (type === "response.custom_tool_call_input.delta" && patches.has(id)) {
          event = { ...event, delta: emitted.has(id) ? "" : patches.get(id) }; emitted.add(id);
        } else if (type === "response.custom_tool_call_input.done" && patches.has(id)) {
          event = { ...event, input: patches.get(id) };
        } else if (type === "response.function_call_arguments.delta" && mapped.has(id)) {
          event = { ...event, delta: emitted.has(id) ? "" : mapped.get(id) }; emitted.add(id);
        } else if (type === "response.function_call_arguments.done" && mapped.has(id)) {
          event = { ...event, arguments: mapped.get(id) };
        }
        events.push(event);
      }, options.extendedOutput);
      parser.push(wire); parser.finish();
      const adaptedWire = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
      // Recheck the executable stream against the existing native boundary.
      return { response: adapted, batch: prepareSerialResponse(adaptedWire, adapted, {
        functionCall: native.functionCall, patch: policy.patch,
      }, options.extendedOutput) };
    },
  };
}

// The engine keeps the full executable history. The model receives the matching
// cmd-only tool contract; IDs, command text, results and reasoning are retained.
export function desktopCommandHistory(input: unknown) {
  requireValue(Array.isArray(input), "API_COMMAND_HISTORY_INVALID");
  return input.map(item => {
    if (!isObject(item) || item.type !== "function_call" || item.name !== "exec_command") return item;
    requireValue(typeof item.arguments === "string", "API_COMMAND_HISTORY_INVALID");
    const args: unknown = JSON.parse(item.arguments);
    requireValue(isObject(args) && typeof args.cmd === "string", "API_COMMAND_HISTORY_INVALID");
    const command = args.cmd;
    const prefix = typeof args.workdir === "string" ? [cwdPrefix(args.workdir, 2), cwdPrefix(args.workdir)].find(value => command.startsWith(value)) : undefined;
    return { ...item, arguments: JSON.stringify({ cmd: prefix === undefined ? command : command.slice(prefix.length) }) };
  });
}
