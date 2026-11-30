// Package the shared voice packs that are not shipped in Git, then write the
// small catalog the app reads before downloading one voice.
// Usage: node scripts/build-voice-release.mjs [tag]
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tag = process.argv[2] || "voices-v1";
const repo = "liviux/Bryan-Johnson-workout-tracker";
const source = path.join(root, "voice/packs");
const output = path.join(root, "dist/voice-packs");
const { ALL_VOICES } = await import("../public/js/voice/script.js");

const hash = (file) => new Promise((resolve, reject) => {
  const digest = createHash("sha256");
  createReadStream(file).on("data", (chunk) => digest.update(chunk)).on("error", reject).on("end", () => resolve(digest.digest("hex")));
});
const tar = (archive, names) => new Promise((resolve, reject) => {
  const child = spawn("tar", ["-czf", archive, "-C", source, ...names], { stdio: "ignore" });
  child.once("error", reject);
  child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`tar failed for ${archive} (${code})`)));
});

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const base = `https://github.com/${repo}/releases/download/${tag}`;
const voices = {};
let total = 0;
for (const voice of ALL_VOICES) {
  if (voice.id === "af_heart") continue;
  const manifest = path.join(source, `${voice.id}.json`);
  if (!existsSync(manifest) || !existsSync(path.join(source, voice.id))) throw new Error(`Missing voice pack ${voice.id}`);
  const metadata = JSON.parse(await readFile(manifest, "utf8"));
  const file = `${voice.id}.tar.gz`;
  const archive = path.join(output, file);
  await tar(archive, [`${voice.id}.json`, voice.id]);
  const { size } = await stat(archive);
  voices[voice.id] = { file, url: `${base}/${file}`, sha256: await hash(archive), bytes: size, clips: metadata.clips.length };
  total += size;
  console.log(`${voice.id}: ${(size / 2 ** 20).toFixed(1)} MiB, ${metadata.clips.length} clips`);
}
await writeFile(path.join(root, "voice/catalog.json"), JSON.stringify({ version: 1, tag, base, voices }, null, 2) + "\n");
console.log(`${Object.keys(voices).length} voices, ${(total / 2 ** 30).toFixed(2)} GiB total`);
