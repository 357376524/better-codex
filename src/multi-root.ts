import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type DesktopProject = { rootPaths: string[]; name: string };
type Entry = { id: string; legacyId: string; project: DesktopProject };
type Candidate = { thread_id: string; server_id: string; external_id: string };

export function desktopMultiRootProjects(home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  const result = new Map<string, Entry>();
  const file = join(home, ".codex-global-state.sqlite");
  if (!existsSync(file)) return result;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("SELECT key,value FROM settings WHERE scope='global' AND key IN ('local-projects','app-server-project-id-by-legacy-project-id-by-host')").all();
    const settings = new Map(rows.map(row => [String(row.key), JSON.parse(String(row.value)) as Record<string, unknown>]));
    const mapping = settings.get("app-server-project-id-by-legacy-project-id-by-host")?.["local:" + home] as Record<string, unknown> | undefined;
    for (const [legacyId, raw] of Object.entries(settings.get("local-projects") ?? {})) {
      const id = mapping?.[legacyId];
      const project = raw as DesktopProject;
      const roots = project?.rootPaths;
      if (!legacyId || typeof id !== "string" || !id || !Array.isArray(roots) || roots.length < 2 ||
          !roots.every(root => typeof root === "string" && isAbsolute(root))) continue;
      const entry = { id, legacyId, project };
      result.set(legacyId, entry);
      result.set(id, entry);
    }
  } catch (error) {
    console.warn("desktop_project_settings_unavailable", { code: (error as NodeJS.ErrnoException).code });
  } finally {
    db?.close();
  }
  return result;
}

export function multiRootSessionFields(project: { external_id?: string | null } | undefined, cwd: string) {
  if (!project?.external_id || !cwd) return {};
  const entry = desktopMultiRootProjects().get(project.external_id);
  if (!entry || entry.project.rootPaths[0] !== cwd) return {};
  return { codex_project_id: entry.id, runtime_workspace_roots: entry.project.rootPaths };
}

// Only the Runtime reads the business database. Never infer project membership from cwd alone.
export function recentMultiRootStarts(db: DatabaseSync) {
  return db.prepare(`
    SELECT c.thread_id, json_extract(c.payload_json,'$.codex_project_id') AS server_id, p.external_id
    FROM session_commands c JOIN issue_sessions s ON s.thread_id=c.thread_id AND s.issue_id=c.issue_id
    JOIN issues i ON i.id=c.issue_id JOIN projects p ON i.project_id=p.id
    WHERE c.kind='start' AND c.host_id='local' AND c.status='completed' AND i.archived_at IS NULL
      AND c.finished_at >= ? AND json_extract(c.payload_json,'$.codex_project_id') IS NOT NULL
  `).all(new Date(Date.now() - 3_600_000).toISOString()) as Candidate[];
}

type Assignment = { projectId: string; projectKind: string };
type DesktopModule = { appServices: {
  projectCatalog: { readLocalProjects(): Promise<Record<string, DesktopProject>> };
  threadProjectAssignments: {
    readMemberships(): Promise<{ assignments: Record<string, Assignment>; projectlessThreadIds: string[] }>;
    setAssignment(input: { hostId: string; threadId: string; assignment: Assignment }): Promise<void>;
  };
} };

// Desktop 26.1218 keeps live sidebar membership separately from app-server projects.
async function assignNewMultiRootThread(threadId: string, projectId: string, roots: string[], load: (src: string) => Promise<{ __webpack_require__: (name: string) => DesktopModule }>) {
  const entry = Array.from(document.scripts).find(s => s.type === "module" && new URL(s.src,location.href).pathname === "/assets/348410.b2dfa1a12d.js");
  if (!entry || new URL(entry.src).protocol !== "app:") return "unsupported-build";
  const loader = (await load(entry.src)).__webpack_require__;
  const service = loader("J3me").appServices?.threadProjectAssignments;
  if (!service?.readMemberships || !service?.setAssignment) return "unavailable";
  const before = await service.readMemberships();
  const existing = before.assignments[threadId];
  if (existing || before.projectlessThreadIds.includes(threadId)) return existing?.projectId === projectId ? "matched" : "preserved";
  const assignment = {projectId, projectKind:"local"};
  const projects = await loader("J3me").appServices.projectCatalog.readLocalProjects();
  if (!projects[projectId] || JSON.stringify(projects[projectId].rootPaths) !== JSON.stringify(roots)) return "mapping-mismatch";
  const latest = await service.readMemberships();
  if (latest.assignments[threadId] || latest.projectlessThreadIds.includes(threadId)) return "preserved";
  await service.setAssignment({hostId:"local",threadId,assignment});
  const after = await service.readMemberships();
  return after.assignments[threadId]?.projectId === projectId ? "assigned" : "pending";
}

export async function syncMultiRootSidebar(port: number, token: string, seen: Set<string>, evaluate: (expression: string) => Promise<unknown>) {
  const response = await fetch(`http://127.0.0.1:${port}/api/session-relay/multi-root-starts`, {
    headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error("multi_root_starts_" + response.status);
  const rows = await response.json() as Candidate[];
  const active = new Set(rows.map(row => row.thread_id));
  for (const key of seen) if (!active.has(key)) seen.delete(key);
  const pending = rows.filter(row => !seen.has(row.thread_id));
  if (!pending.length) return;
  const projects = desktopMultiRootProjects();
  for (const row of pending) {
    const entry = projects.get(row.external_id);
    if (!entry || entry.id !== row.server_id) continue;
    const args = JSON.stringify([row.thread_id, entry.legacyId, entry.project.rootPaths]);
    const result = await evaluate(`(${assignNewMultiRootThread.toString()})(...${args}, src => import(src))`);
    if (result === "matched" || result === "assigned" || result === "preserved") seen.add(row.thread_id);
    else console.warn("multi_root_sidebar_pending", { threadId: row.thread_id, result });
  }
}
