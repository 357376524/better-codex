import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { multiRootSessionFields, recentMultiRootStarts, syncMultiRootSidebar } from "../src/multi-root.js";

test("desktop identifiers disambiguate projects sharing a workspace and preserve explicit membership", async t => {
  const home = mkdtempSync(join(tmpdir(), "bc-project-"));
  const previous = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  });
  const db = new DatabaseSync(join(home, ".codex-global-state.sqlite"));
  const roots = ["cli", "server", "shared"].map(name => join(home, name));
  db.exec("CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)");
  const insert = db.prepare("INSERT INTO settings VALUES ('global',?,?)");
  insert.run("local-projects", JSON.stringify({ a: { rootPaths: roots }, b: { rootPaths: roots.slice(0, 2) }, c: { rootPaths: roots.slice(0, 1) } }));
  insert.run("app-server-project-id-by-legacy-project-id-by-host", JSON.stringify({ ["local:" + home]: { a: "all", b: "pair", c: "single" } }));
  db.close();
  const fields = (external_id: string, cwd = roots[0]) => multiRootSessionFields({ external_id }, cwd);
  assert.deepEqual(fields("a"), { codex_project_id: "all", runtime_workspace_roots: roots });
  assert.deepEqual(fields("all"), fields("a"));
  assert.deepEqual(fields("pair").runtime_workspace_roots, roots.slice(0, 2));
  for (const result of [fields("single"), fields("a", roots[1]), fields("missing")]) assert.deepEqual(result, {});

  const rows = ["new", "manual", "unassigned", "wrong"].map(thread_id => ({ thread_id, server_id: thread_id === "wrong" ? "pair" : "all", external_id: "a" }));
  t.mock.method(globalThis, "fetch", async () => Response.json(rows));
  const assignments: Record<string, { projectId: string }> = { manual: { projectId: "b" } };
  let writes = 0;
  const appServices = {
    projectCatalog: { readLocalProjects: async () => ({ a: { rootPaths: roots } }) },
    threadProjectAssignments: {
      readMemberships: async () => ({ assignments, projectlessThreadIds: ["unassigned"] }),
      setAssignment: async ({ threadId, assignment }: { threadId: string; assignment: { projectId: string } }) => {
        assignments[threadId] = assignment;
        writes++;
      },
    },
  };
  const evaluate = (expression: string) => runInNewContext(expression.replace("src => import(src)", "load"), {
    URL, location: { href: "app://-/index.html" },
    document: { scripts: [{ type: "module", src: "app://-/assets/348410.b2dfa1a12d.js" }] },
    load: () => ({ __webpack_require__: () => ({ appServices }) }),
  });
  const seen = new Set<string>();
  for (let i = 0; i < 2; i++) await syncMultiRootSidebar(1, "test", seen, evaluate);
  assert.equal(writes, 1);
  assert.equal(assignments.new.projectId, "a");
  assert.equal(assignments.manual.projectId, "b");
  assert.deepEqual([...seen], ["new", "manual", "unassigned"]);
});

test("Runtime returns only recent completed local starts with a live binding", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE session_commands(thread_id, issue_id, payload_json, kind, host_id, status, finished_at);
      CREATE TABLE issue_sessions(thread_id, issue_id);
      CREATE TABLE issues(id, project_id, archived_at);
      CREATE TABLE projects(id, external_id);
      INSERT INTO projects VALUES (1,'desktop');
      INSERT INTO issues VALUES (2,1,NULL);
      INSERT INTO issue_sessions VALUES ('thread',2);
      INSERT INTO session_commands VALUES ('thread',2,'{"codex_project_id":"server"}','start','local','completed','2000-01-01');
    `);
    assert.deepEqual(recentMultiRootStarts(db), []);
    db.prepare("UPDATE session_commands SET finished_at=?").run(new Date().toISOString());
    assert.equal(recentMultiRootStarts(db)[0].server_id, "server");
    db.exec("UPDATE issues SET archived_at='archived'");
    assert.deepEqual(recentMultiRootStarts(db), []);
  } finally { db.close(); }
});
