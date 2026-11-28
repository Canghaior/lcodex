import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { privatePath, readPrivate, writePrivate } from "../../../validation/private-files.js";
import { isObject } from "../../../validation/rpc.js";
import { validTaskText, validTemplateTitle, type TaskTemplate, type TaskTemplateLibrary } from "../../shared/contracts.js";

type LibraryRecord = { version: 1; libraryId: string; generation: number; templates: TaskTemplate[] };
const filename = "task-templates.json";
const maxTemplates = 50;
const maxBytes = 2 * 1024 * 1024;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const emptyRevision = digest("lcodex-task-templates-empty-v1");
const exact = (record: Record<string, unknown>, fields: string[]) => Object.keys(record).length === fields.length && fields.every(field => Object.hasOwn(record, field));

function validTemplate(value: unknown): value is TaskTemplate {
  return isObject(value) && exact(value, ["id", "title", "text"]) && typeof value.id === "string" && idPattern.test(value.id) &&
    validTemplateTitle(value.title) && value.title === value.title.trim() && validTaskText(value.text);
}

export class TaskTemplates {
  constructor(private readonly directory: string) {}

  private read() {
    try {
      const file = privatePath(this.directory, filename);
      try { lstatSync(file); }
      catch (error) { if (isObject(error) && error.code === "ENOENT") return { revision: emptyRevision }; throw error; }
      const bytes = readPrivate(this.directory, filename, maxBytes), value: unknown = JSON.parse(bytes);
      if (!isObject(value) || !exact(value, ["version", "libraryId", "generation", "templates"]) || value.version !== 1 ||
        typeof value.libraryId !== "string" || !idPattern.test(value.libraryId) || typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) ||
        value.generation < 1 || !Array.isArray(value.templates) || value.templates.length > maxTemplates || !value.templates.every(validTemplate) ||
        new Set(value.templates.map(template => template.id)).size !== value.templates.length) throw new Error();
      const record: LibraryRecord = { version: 1, libraryId: value.libraryId, generation: value.generation, templates: value.templates };
      return { revision: digest(bytes), record };
    } catch { throw new Error("TASK_TEMPLATES_RECONCILE_REQUIRED"); }
  }

  list(): TaskTemplateLibrary {
    const { revision, record } = this.read();
    return { revision, templates: record?.templates ?? [] };
  }

  private write(previous: LibraryRecord | undefined, templates: TaskTemplate[]): TaskTemplateLibrary {
    if (templates.length > maxTemplates) throw new Error("TASK_TEMPLATE_LIBRARY_FULL");
    if (previous?.generation === Number.MAX_SAFE_INTEGER) throw new Error("TASK_TEMPLATES_RECONCILE_REQUIRED");
    const next: LibraryRecord = { version: 1, libraryId: previous?.libraryId ?? randomUUID(), generation: (previous?.generation ?? 0) + 1, templates };
    const bytes = JSON.stringify(next);
    if (Buffer.byteLength(bytes) > maxBytes) throw new Error("TASK_TEMPLATE_LIBRARY_FULL");
    writePrivate(this.directory, filename, bytes);
    return { revision: digest(bytes), templates };
  }

  save(expected: string, title: string, text: string, id?: string): TaskTemplateLibrary {
    if (!validTemplateTitle(title) || !validTaskText(text)) throw new Error("TASK_TEMPLATE_INVALID");
    const { revision, record } = this.read();
    if (expected !== revision) throw new Error("TASK_TEMPLATES_CHANGED");
    const templates = [...(record?.templates ?? [])];
    const name = title.trim();
    if (!id) templates.push({ id: randomUUID(), title: name, text });
    else {
      const index = templates.findIndex(template => template.id === id);
      if (index < 0) throw new Error("TASK_TEMPLATE_NOT_FOUND");
      const current = templates[index]!;
      if (current.title === name && current.text === text) return { revision, templates };
      templates[index] = { id, title: name, text };
    }
    return this.write(record, templates);
  }

  remove(expected: string, id: string): TaskTemplateLibrary {
    const { revision, record } = this.read();
    if (expected !== revision) throw new Error("TASK_TEMPLATES_CHANGED");
    if (!record?.templates.some(template => template.id === id)) throw new Error("TASK_TEMPLATE_NOT_FOUND");
    return this.write(record, record.templates.filter(template => template.id !== id));
  }
}
