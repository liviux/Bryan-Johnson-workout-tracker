import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

test("the server exports and imports one full backup, including Health Connect sessions", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "workout-backup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["server.js", "health-connect.js", "package.json", "CHANGELOG.md"]) await copyFile(new URL(`../${name}`, import.meta.url), path.join(root, name));
  await mkdir(path.join(root, "public"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ version: "2.0.0" }));
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, [path.join(root, "server.js")], { env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: path.join(root, "data") }, stdio: "ignore" });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => { child.kill(); await exited; });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + "/api/info")).ok) { ready = true; break; } } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(ready, "test server did not start");
  const profile = { name: "Ada", settings: { language: "de", theme: "dark" }, updatedAt: "2026-11-30T10:00:00.000Z" };
  const days = { "2026-11-29": { date: "2026-11-29", items: { one: { done: true } }, addons: {} } };
  const health = { version: 4, fileName: "backup.json", sessions: [{ id: "session-1", date: "2026-11-29", start: "2026-11-29T18:00:00.000Z", end: "2026-11-29T19:00:00.000Z", title: "Lift" }] };
  const imported = await fetch(base + "/api/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "replace", profile, days, health }) });
  assert.equal(imported.status, 200);
  const result = await imported.json();
  assert.equal(result.health.sessions.length, 1);
  const exported = await (await fetch(base + "/api/export")).json();
  assert.equal(exported.profile.name, "Ada");
  assert.equal(exported.profile.settings.language, "de");
  assert.equal(exported.days["2026-11-29"].items.one.done, true);
  assert.equal(exported.health.sessions[0].id, "session-1");
  assert.match(await readFile(path.join(root, "data/health-connect.json"), "utf8"), /session-1/);
});
