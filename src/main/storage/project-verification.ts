import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { isObject } from "../../../validation/rpc.js";
import type { Project, VerificationSettings } from "../../shared/contracts.js";

export type StoredProject = Omit<Project, "settingsRevision" | "settingsError"> & { validationSettingsId?: string };
type RecordV1 = { version: 1; settingsId: string; scope: string; originalCommand: string | null; generation: number; command: string; previousCommand: string | null };
const reconcileCode = "PROJECT_SETTINGS_RECONCILE_REQUIRED";
const changedCode = "PROJECT_SETTINGS_CHANGED";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = /^[a-f0-9-]{36}$/;
const relative = (project: StoredProject) => `projects/${project.id}.json`;
const validCommand = (value: unknown): value is string => typeof value === "string" && value.length <= 2048 && !value.includes("\0");

function identity(directory: string, project: StoredProject) {
  if (!id.test(project.id) || !path.isAbsolute(project.path) || project.testCommand !== undefined && !validCommand(project.testCommand)) throw new Error(reconcileCode);
  const key = (value: string) => process.platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
  const scope = hash([key(directory), project.id, key(project.path)]);
  const legacy: VerificationSettings = { revision: hash([scope, project.testCommand ?? null]), command: project.testCommand ?? "" };
  return { scope, legacy };
}

function read(directory: string, project: StoredProject) {
  const { scope, legacy } = identity(directory, project);
  let record: RecordV1 | undefined;
  try {
    const file = privatePath(directory, relative(project));
    try { lstatSync(file); }
    catch (error) {
      if (isObject(error) && error.code === "ENOENT" && project.validationSettingsId === undefined) return { legacy, scope, record };
      throw error;
    }
    const value: unknown = JSON.parse(readPrivate(directory, relative(project), 48 * 1024));
    if (!isObject(value) || Object.keys(value).length !== 7 || value.version !== 1 || typeof value.settingsId !== "string" || !id.test(value.settingsId) ||
      value.scope !== scope || value.originalCommand !== null && !validCommand(value.originalCommand) ||
      typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) || value.generation < 1 || !validCommand(value.command) ||
      (value.generation === 1 ? value.command !== legacy.command || value.originalCommand !== (project.testCommand ?? null) || value.previousCommand !== null :
        value.command !== value.command.trim() || !validCommand(value.previousCommand) || legacy.command !== value.command && legacy.command !== value.previousCommand) ||
      (project.validationSettingsId === undefined ? value.generation !== 1 : value.settingsId !== project.validationSettingsId)) throw new Error(reconcileCode);
    record = { version: 1, settingsId: value.settingsId, scope, originalCommand: value.originalCommand, generation: value.generation, command: value.command, previousCommand: value.previousCommand as string | null };
    return { legacy, scope, record };
  } catch { throw new Error(reconcileCode); }
}

function visible(legacy: VerificationSettings, record: RecordV1 | undefined): VerificationSettings {
  if (!record || record.generation === 1) return legacy;
  return { revision: hash(record), command: record.command };
}

export function readVerificationSettings(directory: string, project: StoredProject): VerificationSettings {
  const { legacy, record } = read(directory, project);
  return visible(legacy, record);
}

export function saveVerificationSettings(directory: string, project: StoredProject, text: string, expectedRevision: string | undefined, saveIndex: () => void): VerificationSettings {
  if (!validCommand(text)) throw new Error("PROJECT_SETTINGS_COMMAND_INVALID");
  const { legacy, scope, record } = read(directory, project);
  const current = visible(legacy, record);
  // Existing one-shot callers can initialize an empty legacy project only.
  const initial = expectedRevision === undefined && !record && legacy.command === "";
  if (!initial && expectedRevision !== current.revision) throw new Error(changedCode);
  const command = text.trim();
  const baseline: RecordV1 = record ?? { version: 1, settingsId: randomUUID(), scope, originalCommand: project.testCommand ?? null, generation: 1, command: legacy.command, previousCommand: null };
  if (!record) writePrivate(directory, relative(project), JSON.stringify(baseline));
  if (project.validationSettingsId === undefined) {
    project.validationSettingsId = baseline.settingsId;
    try { saveIndex(); }
    catch (error) { delete project.validationSettingsId; throw error; }
  }
  function mirror(command: string) {
    const previous = project.testCommand;
    project.testCommand = command;
    try { saveIndex(); }
    catch (error) {
      if (previous === undefined) delete project.testCommand; else project.testCommand = previous;
      throw error;
    }
  }
  // Repair only a known interrupted mirror before replacing the preceding generation.
  if (baseline.generation > 1 && project.testCommand !== current.command) mirror(current.command);
  if (command === current.command) return current;
  if (baseline.generation === Number.MAX_SAFE_INTEGER) throw new Error(reconcileCode);
  const next = { ...baseline, generation: baseline.generation + 1, command, previousCommand: current.command };
  writePrivate(directory, relative(project), JSON.stringify(next));
  mirror(command);
  return visible(legacy, next);
}
