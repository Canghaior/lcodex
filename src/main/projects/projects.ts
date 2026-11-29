import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { WindowsFileGuard } from "../../../validation/windows-file-guard.js";
import { projectWriteLockId } from "../../../validation/project-write-lock.js";
import type { Chat, Project } from "../../shared/contracts.js";
import { providerProfile, type ProviderId } from "../../shared/providers.js";

function within(base: string, candidate: string) {
  const relative = path.relative(base, candidate);
  return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

export function assertProjectDataSeparation(root: string, dataRoot: string): void {
  const project = realpathSync(root), data = realpathSync(dataRoot);
  if (within(project, data) || within(data, project)) throw new Error("PROJECT_OVERLAPS_APP_DATA");
}

export function hasCompetingProjectWrite(reviewRoot: string, project: Project, projects: Project[], chats: Chat[], ownChatId?: string,
  operation: "start" | "review" = "start"): boolean {
  // Project registration stores canonical paths. Keep those relationships even
  // when a directory has since been moved and the preceding record needs review.
  const overlapping = projects.filter(other => within(project.path, other.path) || within(other.path, project.path));
  const ids = new Set(overlapping.map(other => other.id));
  if (chats.some(chat => chat.id !== ownChatId && ids.has(chat.projectId) &&
    (["running", "waiting", "paused", "stopping"].includes(chat.execution) ||
      operation === "start" && (chat.execution === "reconcile" ||
        chat.changes.some(change => change.status === "pending" || change.status === "needs-reconcile"))))) return true;
  // The existing review/undo machinery owns the exact root lock; this adds
  // protection for overlapping registered roots whose lock key is different.
  // Reopening a suspended review acquires that lock. Parked reviews from older
  // versions can be resolved one at a time without blocking each other forever.
  return overlapping.some(other => {
    if (other.id === project.id) return false;
    try { lstatSync(path.join(reviewRoot, projectWriteLockId(other.path) + ".lock")); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
  });
}

export async function inspectProject(root: string, guard: WindowsFileGuard): Promise<Project> {
  const actual = realpathSync(root);
  const captured = await guard.capture(actual);
  return { id: randomUUID(), name: path.basename(actual), path: actual, files: captured.files.filter(file => file.kind === "text").map(file => file.relative).sort(), excluded: captured.excluded.length };
}
export function newChat(projectId: string, provider: ProviderId = "deepseek"): Chat {
  return { provider, model: providerProfile(provider).id, id: randomUUID(), projectId, title: "新聊天", mode: "read", execution: "idle", verification: "unverified", messages: [], tools: [], changes: [], error: null, reviewId: null };
}
export async function previewFile(project: Project, relative: string, guard: WindowsFileGuard) {
  // The renderer sends a selection from the registered project's captured list,
  // never an absolute path or an arbitrary filesystem read capability.
  if (!project.files.includes(relative)) throw new Error("FILE_OUTSIDE_SELECTION");
  const captured = await guard.capture(project.path);
  const file = captured.files.find(item => item.relative === relative && item.kind === "text");
  if (!file) throw new Error("FILE_UNAVAILABLE");
  return { relative, text: Buffer.from(file.base64, "base64").toString("utf8") };
}
