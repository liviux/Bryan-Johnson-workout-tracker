// Public speech comes only from the plan. Never read data/ or local pack manifests.
import { fork, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSharedVoicePack } from "./service.js";
import { unpackBundle, writeBundle } from "./bundles.js";
import { nativeEnv, ROOT, VOICE_DIR } from "./runtime.js";
import { VOICES } from "../public/js/voice/script.js";

function encode(entry, input, output) {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", input, "-ac", "1", "-ar", "24000", "-codec:a", "libmp3lame", "-b:a", "48k", "-map_metadata", "-1", output], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg failed for ${entry.text} (${code})`)));
  });
}

async function encodePack(voice, entries) {
  const wav = path.join(VOICE_DIR, "audio");
  const mp3 = path.join(VOICE_DIR, "mp3", voice);
  await mkdir(mp3, { recursive: true });
  const missing = entries.filter((entry) => !existsSync(path.join(mp3, `${entry.id}.mp3`)));
  let next = 0, done = 0;
  const worker = async () => {
    while (next < missing.length) {
      const entry = missing[next++];
      await encode(entry, path.join(wav, `${entry.id}.wav`), path.join(mp3, `${entry.id}.mp3`));
      done += 1;
      if (done % 50 === 0 || done === missing.length) console.log(`${voice}: ${done}/${missing.length} MP3 clips encoded`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, missing.length) }, worker));
  return mp3;
}

async function ensureWavs(voice, entries) {
  const missing = entries.filter((entry) => !existsSync(path.join(VOICE_DIR, "audio", `${entry.id}.wav`)));
  if (!missing.length) return;
  const child = fork(path.join(ROOT, "voice/worker.js"), [], { env: nativeEnv(), stdio: ["ignore", "inherit", "inherit", "ipc"] });
  let waiting;
  const ready = new Promise((resolve, reject) => { waiting = { resolve, reject }; });
  child.on("message", (message) => { if (message.error) waiting?.reject(new Error(message.error)); else waiting?.resolve(message); });
  child.on("error", (err) => waiting?.reject(err));
  child.on("exit", (code) => waiting?.reject(new Error(`Voice worker exited (${code})`)));
  try {
    await ready;
    for (const [i, entry] of missing.entries()) {
      const file = path.join(VOICE_DIR, "audio", `${entry.id}.wav`);
      if (!existsSync(file)) {
        const rendered = new Promise((resolve, reject) => { waiting = { resolve, reject }; });
        const timeout = setTimeout(() => child.kill(), 180000);
        child.send({ ...entry, file });
        try { await rendered; } finally { clearTimeout(timeout); }
      }
      if (i % 50 === 0 || i === missing.length - 1) console.log(`${voice}: ${i + 1}/${missing.length} changed clips`);
    }
  } finally { waiting = null; child.kill(); }
}

export async function buildPack(voice, { ext = "wav", plain = false, output = path.join(ROOT, "voice/packs") } = {}) {
  if (!VOICES.some((v) => v.id === voice)) throw new Error("Choose a known voice ID");
  const entries = buildSharedVoicePack(voice);
  const fileFor = (entry) => path.join(output, voice, `${entry.id}.${ext}${plain ? "" : ".gz"}`);
  const needed = entries.filter((entry) => !existsSync(fileFor(entry)));
  // Keep old WAV packs useful as a source cache when rebuilding them.
  if (ext === "wav" && existsSync(path.join(output, `${voice}.json`))) await unpackBundle(voice, output, path.join(VOICE_DIR, "audio"));
  await ensureWavs(voice, needed);
  const audio = ext === "mp3" ? await encodePack(voice, needed) : path.join(VOICE_DIR, "audio");
  const metadata = await writeBundle(voice, entries, audio, output, { ext, mime: ext === "mp3" ? "audio/mpeg" : "audio/wav", compress: !plain });
  console.log(`${voice}: ${metadata.clips.length} clips, ${metadata.clips.reduce((n, f) => n + f.bytes, 0)} ${plain ? "plain" : "compressed"} bytes`);
  return metadata;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const voice = process.argv[2];
  const ext = process.argv.includes("--mp3") ? "mp3" : "wav";
  const plain = process.argv.includes("--plain") || process.argv.includes("--default");
  const output = path.join(ROOT, process.argv.includes("--default") ? "voice/default" : "voice/packs");
  if (process.argv.includes("--check")) {
    let metadata;
    try { metadata = JSON.parse(await readFile(path.join(output, `${voice}.json`), "utf8")); } catch {}
    const ids = new Set((metadata?.clips || []).map((clip) => clip.id));
    let needed = metadata?.ext !== ext || (metadata?.plain === true) !== plain || buildSharedVoicePack(voice).some((entry) => !ids.has(entry.id));
    if (!needed) needed = buildSharedVoicePack(voice).some((entry) => !existsSync(path.join(output, voice, `${entry.id}.${ext}${plain ? "" : ".gz"}`)));
    console.log(`needed=${needed}`);
  } else buildPack(voice, { ext, plain, output }).catch((err) => { console.error(err); process.exitCode = 1; });
}
