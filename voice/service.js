import { fork, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { ROOT, VOICE_DIR, MODEL, MODEL_SHA, nativeEnv } from "./runtime.js";
import { VoiceCache } from "./cache.js";
import { combineWaves, readBundle, unpackBundle } from "./bundles.js";
import { ALL_VOICES, CLOCK, EFFORT, PREVIEW, VOICES, durationParts, exerciseScript, numberWords, phaseLine, speechText, voiceById } from "../public/js/voice/script.js";
import { DAYS } from "../public/js/data/program.js";
import { ADDONS } from "../public/js/data/addons/index.js";
import { EXERCISES } from "../public/js/data/exercises.js";
import { INTERVAL_MOVES, intervalPhases } from "../public/js/data/routines.js";
import { rxFor, timerPresets } from "../public/js/plan.js";
import { defaultProfile, LEVELS, levelIndex, personalize } from "../public/js/personalize.js";
import { useCatalogue, language, t as tr } from "../public/js/i18n.js";

// The voice service builds one language at a time. The catalogue follows the
// requested voice, not the last browser request. Load a catalogue only when
// that language is used, so startup does not parse every translation.
const CATALOGUES = { en: {} };
const catalogueLoads = new Map();
export async function loadCatalogue(lang = "en") {
  if (lang === "en" || CATALOGUES[lang]) return CATALOGUES[lang] || {};
  if (!catalogueLoads.has(lang)) {
    catalogueLoads.set(lang, import(`../public/js/locales/${lang}.js`).then((module) => {
      CATALOGUES[lang] = module.default || {};
      return CATALOGUES[lang];
    }).catch((err) => {
      console.warn(`Language ${lang}: ${err.message}. Its coach voice is unavailable until the catalogue is built.`);
      catalogueLoads.delete(lang);
      return {};
    }));
  }
  return catalogueLoads.get(lang);
}
const useVoiceLanguage = (voice) => {
  const lang = voice?.lang || "en";
  if (CATALOGUES[lang]) return useCatalogue(lang, CATALOGUES[lang]);
  // Pack builders load the catalogue themselves before calling in.
  if (language() === lang) return lang;
  return useCatalogue(lang, {});
};
export const DEFAULT_VOICE = "af_heart";

const catalog = new Map();
for (const block of DAYS.flatMap((d) => d.blocks)) for (const item of block.items) catalog.set(item.id, { item, block: block.name, strength: /strength/i.test(block.name) });
for (const addon of ADDONS) for (const variant of Object.values(addon.variants)) for (const item of variant.items) catalog.set(item.id, { item, block: addon.name, addon: addon.id, strength: false });
const clips = new Map();
const pending = new Map();
let worker = null;
let workerReady = null;
let idle = null;
let queue = Promise.resolve();
let installer = null;
let installMessage = "";
let engineError = "";
const cacheDir = path.join(VOICE_DIR, "audio");
const bundleDir = path.join(ROOT, "voice/packs");
const defaultDir = path.join(ROOT, "voice/default");
const downloadDir = path.join(VOICE_DIR, "downloads");
const unpacking = new Map();
const bundleEntries = new Map();
const defaultBundles = new Map();
const downloads = new Map();
let remoteCatalog = null;
let migration = null;
const bundled = (voice) => existsSync(path.join(bundleDir, `${voice}.json`));
const defaultPack = (voice = DEFAULT_VOICE) => voice === DEFAULT_VOICE && existsSync(path.join(defaultDir, `${voice}.json`));
async function remoteCatalogFile() {
  if (!remoteCatalog) {
    try { remoteCatalog = JSON.parse(await readFile(path.join(ROOT, "voice/catalog.json"), "utf8")); }
    catch { remoteCatalog = { voices: {} }; }
  }
  return remoteCatalog;
}
async function remoteInfo(voice) {
  const catalog = await remoteCatalogFile();
  return catalog.voices?.[voice] || null;
}
async function defaultMetadata() {
  if (!defaultPack()) return null;
  if (!defaultBundles.has(DEFAULT_VOICE)) {
    defaultBundles.set(DEFAULT_VOICE, readBundle(DEFAULT_VOICE, defaultDir).catch((err) => { defaultBundles.delete(DEFAULT_VOICE); throw err; }));
  }
  return defaultBundles.get(DEFAULT_VOICE);
}
async function defaultAudio(id) {
  const metadata = await defaultMetadata();
  const clip = metadata?.clips.find((entry) => entry.id === id);
  if (!clip) return null;
  const file = path.join(defaultDir, DEFAULT_VOICE, `${id}.${metadata.ext || "wav"}`);
  return existsSync(file) ? file : null;
}
function sharedEntries(voice) {
  if (!bundleEntries.has(voice)) bundleEntries.set(voice, readBundle(voice, bundleDir).then((metadata) => metadata.clips.map((clip) => ({ id: clip.id, text: clip.text || "", sid: voiceById(voice).sid, vid: voice, speed: 1 }))).catch((err) => { bundleEntries.delete(voice); throw err; }));
  return bundleEntries.get(voice);
}
function unpackVoice(voice, onProgress) {
  if (!unpacking.has(voice)) unpacking.set(voice, unpackBundle(voice, bundleDir, cacheDir, null, onProgress).finally(() => unpacking.delete(voice)));
  return unpacking.get(voice);
}
async function migrateSharedPacks() {
  await voiceCache.load();
  migration ||= (async () => {
    // A download cannot survive a restart; remove its partial files.
    await rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    // Heart is included as plain files under voice/default and is served
    // directly. Older checkouts and tests may still carry a packed copy.
    if (bundled(DEFAULT_VOICE) && !voiceCache.packs.has(DEFAULT_VOICE)) await voiceCache.start(DEFAULT_VOICE, await sharedEntries(DEFAULT_VOICE));
    for (const voice of voiceCache.packs.keys()) if (bundled(voice)) await voiceCache.start(voice, await sharedEntries(voice));
  })();
  await migration;
}
async function cacheStatus(voice) {
  const cache = voiceCache.status(voice);
  if (cache) return { ...cache, shared: defaultPack(voice) || bundled(voice) || !!await remoteInfo(voice) };
  if (defaultPack(voice)) {
    const metadata = await defaultMetadata();
    return { state: "ready", completed: metadata.clips.length, total: metadata.clips.length, remainingSeconds: null, shared: true };
  }
  const download = downloads.get(voice);
  if (download) return { state: download.state === "error" ? "error" : "building", completed: download.completed || 0, total: download.totalClips || 0, remainingSeconds: null, error: download.error || null, shared: true, download: { received: download.received || 0, total: download.bytes || 0 } };
  return null;
}
async function voiceCacheAvailable(voice) {
  return defaultPack(voice) || bundled(voice) || !!await remoteInfo(voice) || voiceCache.packs.has(voice);
}
const voiceCache = new VoiceCache(VOICE_DIR, async (entry, onProgress) => {
  // Only one background clip is queued; workout requests get the next turn.
  while (pending.size) await Promise.allSettled([...pending.values()].map((task) => task.promise));
  clips.set(entry.id, entry);
  const voice = entry.vid || ALL_VOICES.find((candidate) => candidate.sid === entry.sid)?.id;
  if (voice && bundled(voice)) await unpackVoice(voice, onProgress);
  else await audioFile(entry.id);
});

function startDownload(voice) {
  const running = downloads.get(voice);
  if (running?.state === "downloading") return;
  const state = { state: "downloading", received: 0, bytes: 0, completed: 0, totalClips: 0, error: null };
  downloads.set(voice, state);
  downloadVoice(voice, state).catch(async (err) => {
    state.state = "error";
    state.error = err.message;
    await rm(path.join(downloadDir, `${voice}.tar.gz`), { force: true }).catch(() => {});
    await rm(path.join(downloadDir, voice), { recursive: true, force: true }).catch(() => {});
    console.warn(`Voice download ${voice}: ${err.message}`);
  });
}

async function downloadVoice(voice, state) {
  const info = await remoteInfo(voice);
  if (!info?.url || !/^[a-f0-9]{64}$/.test(info.sha256 || "")) throw new Error("This voice is not in the download catalog");
  await mkdir(downloadDir, { recursive: true });
  const archive = path.join(downloadDir, `${voice}.tar.gz`);
  const staging = path.join(downloadDir, voice);
  await rm(archive, { force: true });
  await rm(staging, { recursive: true, force: true });
  state.bytes = info.bytes || 0;
  const response = await fetch(info.url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok) throw new Error(`Voice download failed (${response.status})`);
  const hash = createHash("sha256");
  let received = 0;
  const output = createWriteStream(archive);
  for await (const chunk of Readable.fromWeb(response.body)) {
    hash.update(chunk);
    received += chunk.length;
    state.received = received;
    if (!output.write(chunk)) await once(output, "drain");
  }
  output.end();
  await finished(output);
  if (info.bytes && received !== info.bytes) throw new Error("Voice download size did not match");
  if (hash.digest("hex") !== info.sha256) throw new Error("Voice download checksum failed");
  await mkdir(staging, { recursive: true });
  await new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archive, "-C", staging], { stdio: "ignore" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Could not unpack the voice download (${code})`)));
  });
  const metadata = await readBundle(voice, staging);
  state.totalClips = metadata.clips.length;
  await unpackBundle(voice, staging, cacheDir, null, (completed) => { state.completed = completed; });
  await voiceCache.start(voice, metadata.clips.map((clip) => ({ id: clip.id, text: clip.text || "", sid: voiceById(voice).sid, vid: voice, speed: 1 })));
  downloads.delete(voice);
  await rm(archive, { force: true });
  await rm(staging, { recursive: true, force: true });
}

function bad(message) { throw Object.assign(new Error(message), { status: 400 }); }
function integer(value, min, max) { return Number.isInteger(value) && value >= min && value <= max; }
async function modelInstalled() {
  try {
    const marker = JSON.parse(await readFile(path.join(VOICE_DIR, "ready.json"), "utf8"));
    return marker.sha256 === MODEL_SHA && existsSync(path.join(VOICE_DIR, "model/model.int8.onnx"));
  } catch { return false; }
}
function clip(text, voice, speed) {
  if (!text) return null;
  const id = createHash("sha256").update(JSON.stringify([MODEL_SHA, "sherpa-1.13.8", voice.id, 1, text])).digest("hex");
  clips.delete(id);
  clips.set(id, { text, sid: voice.sid, vid: voice.id, speed: 1 });
  while (clips.size > 3000) clips.delete(clips.keys().next().value);
  return { id, text, rate: speed, url: `/api/voice/audio/${id}.wav` };
}

function joinedParts(texts, voice, speed) {
  return texts.filter(Boolean).map((text) => {
    const part = clip(text, voice, 1);
    return { ...part, rate: speed };
  });
}

export function prepareManifest(body, savedProfile = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) bad("Expected a voice request");
  const voice = voiceById(body.voice || "af_heart");
  if (!voice || ![undefined, "steady", "brisk"].includes(body.pace)) bad("Unknown voice or pace");
  useVoiceLanguage(voice);
  const speed = body.pace === "brisk" ? 1.06 : 1;
  const cue = (text) => clip(text, voice, speed);
  if (body.preview === true) return { preview: cue(tr(PREVIEW)) };
  const entry = catalog.get(body.itemId);
  if (!entry || !integer(body.level, 0, 3)) bad("Unknown workout step or level");
  const { item, block, strength } = entry;
  const ex = EXERCISES[item.ex];
  const profile = { ...defaultProfile(), ...savedProfile };
  // Pending browser edits may not be saved yet. Only numeric and enum inputs cross this boundary.
  const p = body.profile || {};
  for (const [key, min, max] of [["age", 10, 110], ["weightKg", 1, 500], ["maxDumbbellKg", 0, 1000], ["hrMax", 100, 260]]) {
    if (p[key] === null && ["maxDumbbellKg", "hrMax"].includes(key)) profile[key] = null;
    else if (p[key] != null) {
      if (typeof p[key] !== "number" || !Number.isFinite(p[key]) || p[key] < min || p[key] > max) bad("Invalid profile value");
      profile[key] = p[key];
    }
  }
  for (const [key, values] of [["sex", ["male", "female", "other"]], ["units", ["metric", "imperial"]], ["level", ["new", "returning", "active", "trained"]]]) {
    if (p[key] != null) { if (!values.includes(p[key])) bad("Invalid profile choice"); profile[key] = p[key]; }
  }
  if (![undefined, "dose", "version"].includes(body.easier)) bad("Invalid easier choice");
  if (body.doseLevel != null && !integer(body.doseLevel, 0, 3)) bad("Invalid dose level");
  const rx = rxFor(item, body.doseLevel ?? (body.easier === "dose" && body.level > 0 ? body.level - 1 : body.level));
  if (!rx || rx === "—") bad("This exercise is not in this level");
  const script = exerciseScript({ item, rx, profile, level: body.level, easier: body.easier === "version" });
  if (body.easier === "version" && ex.easier) script.intro.push(...[speechText(ex.easier, profile)]);
  const result = {
    name: script.name, setCount: script.setCount,
    intro: script.intro.map(cue), safety: script.safety.map(cue),
    how: script.how.map((text) => clip(text, voice, 1)), sets: script.sets.map(cue),
    block: cue(tr("{block} is next.", { block: speechText(block, profile) })),
    effort: strength ? cue(tr(EFFORT[body.level])) : null,
    next: cue(tr("Next is {name}.", { name: script.name })),
    back: cue(tr("Back to {name}.", { name: script.name })),
    clock: Object.fromEntries(Object.entries(CLOCK).map(([key, text]) => [key, cue(tr(text))])),
  };
  if (body.timer) {
    const t = body.timer;
    let phases;
    if (t.type === "hold") {
      if (!integer(t.seconds, 1, 3600) || ![1, 2].includes(t.sides)) bad("Invalid hold");
      phases = [{ kind: "ready", sec: 5 }];
      for (let i = 0; i < t.sides; i++) {
        phases.push({ kind: "work", label: tr(t.sides === 2 ? i === 0 ? "First side" : "Other side" : "Hold"), sec: t.seconds });
        if (i === 0 && t.sides === 2) phases.push({ kind: "rest", label: tr("Switch"), sec: 5 });
      }
    } else if (t.type === "countdown") {
      if (typeof t.minutes !== "number" || !Number.isFinite(t.minutes) || t.minutes <= 0 || t.minutes > 240) bad("Invalid countdown");
      const label = tr(item.intensity === "light" ? "Easy pace" : ex.intensity === "hard" ? "Vigorous" : "Zone 2");
      phases = [{ kind: "ready", sec: 5 }, { kind: "work", label, sec: Math.round(t.minutes * 60), sub: tr("{label}: your prescribed heart-rate range", { label }) }];
    } else if (t.type === "intervals") {
      const presets = timerPresets(item, body.level);
      if (!integer(t.preset ?? 0, 0, presets.length - 1)) bad("Unknown interval preset");
      if (t.moves != null && (!Array.isArray(t.moves) || t.moves.length > 2 || !t.moves.every((id) => INTERVAL_MOVES.includes(id)))) bad("Unknown interval movement");
      const preset = presets[t.preset || 0];
      phases = intervalPhases(item.ex, preset, t.moves);
      for (const phase of phases) {
        const range = phase.kind === "work" ? preset.workHr : phase.kind === "rest" ? preset.restHr : null;
        phase.sub = range ? tr("Follow your prescribed heart-rate range.") : "";
      }
    } else bad("Unknown timer");
    result.phases = phases.map((phase) => {
      if (phase.kind === "ready" || (t.type === "hold" && phase.kind === "rest")) return [cue(phaseLine(phase, t.type, profile))];
      const duration = durationParts(phase.sec);
      if (t.type === "hold") return joinedParts([`${phase.label}.`, ...duration, tr("Breathe steadily throughout the hold.")], voice, speed);
      if (t.type === "countdown") return joinedParts([`${speechText(phase.label, profile)}.`, ...duration, tr("Follow your prescribed heart-rate range.")], voice, speed);
      if (phase.kind === "rest") return joinedParts([tr("Recover with easy marching."), ...duration, phase.sec > 30 ? phase.sub : ""], voice, speed);
      const movement = phase.ex ? cue(tr("For this interval, do {name}.", { name: speechText(EXERCISES[phase.ex].name, profile) })) : null;
      const round = phase.round ? cue(language() === "en" ? `Round ${numberWords(phase.round)} of ${numberWords(phase.total)}. Follow today's prescribed pace.` : tr("Round {round} of {total}. Follow today's prescribed pace.", { round: phase.round, total: phase.total })) : null;
      return [movement, round, ...joinedParts([...duration, phase.sec > 30 ? phase.sub : ""], voice, speed)].filter(Boolean);
    });
  }
  return result;
}

export function buildVoicePack(body, savedProfile = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) bad("Expected a voice cache request");
  const voice = voiceById(body.voice || "af_heart");
  if (!voice) bad("Unknown voice");
  useVoiceLanguage(voice);
  const profile = { ...defaultProfile(), ...savedProfile };
  const level = body.level ?? levelIndex(profile);
  if (!integer(level, 0, 3)) bad("Invalid training level");
  const addons = body.addons ?? ADDONS.filter((addon) => profile.addons?.[addon.id]).map((addon) => addon.id);
  if (!Array.isArray(addons) || addons.length > ADDONS.length || !addons.every((id) => ADDONS.some((addon) => addon.id === id))) bad("Unknown add-on");
  const entries = new Map();
  const collect = (value) => {
    if (value?.id) entries.set(value.id, { id: value.id, ...clips.get(value.id) });
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  const base = { voice: body.voice, pace: "steady", level, profile: body.profile };
  collect(prepareManifest({ ...base, preview: true }, profile));
  for (const { item, addon } of catalog.values()) {
    if (addon && !addons.includes(addon)) continue;
    if (!rxFor(item, level) || rxFor(item, level) === "—") continue;
    const request = { ...base, itemId: item.id };
    collect(prepareManifest(request, profile));
    collect(prepareManifest({ ...request, easier: "version" }, profile));
    const rx = personalize(rxFor(item, level), { ...profile, ...body.profile });
    const sec = /(?:\d+\s*×\s*)?\d+(?:–(\d+))?\s*s\b/.exec(rx);
    const minutes = /(\d+)(?:–\d+)?\s*min\b/.exec(rx);
    const type = EXERCISES[item.ex].log;
    if (type === "hold" || (type === "check" && sec)) {
      const seconds = sec ? Number(sec[1] || sec[0].match(/\d+(?=\s*s)/)?.[0]) : 30;
      collect(prepareManifest({ ...request, timer: { type: "hold", seconds, sides: /\/(side|leg|arm)\b/.test(rx) ? 2 : 1 } }, profile));
    }
    if (type === "cardio" && minutes) collect(prepareManifest({ ...request, timer: { type: "countdown", minutes: Number(minutes[1]) } }, profile));
    for (const [preset] of timerPresets(item, level).entries()) for (const move of item.ex === "shortint" ? INTERVAL_MOVES : ["highknees"]) {
      collect(prepareManifest({ ...request, timer: { type: "intervals", preset, moves: [move] } }, profile));
    }
  }
  return [...entries.values()];
}

export function buildSharedVoicePack(voice) {
  const entries = new Map();
  const collect = (entry) => {
    if (entry.parts) entry.parts.forEach(collect);
    else entries.set(entry.id, entry);
  };
  for (const [level, { id }] of LEVELS.entries()) for (const units of ["metric", "imperial"]) {
    const profile = { ...defaultProfile(), level: id, units };
    buildVoicePack({ voice, level, addons: ADDONS.map((addon) => addon.id) }, profile).forEach(collect);
  }
  const selected = voiceById(voice);
  if (!selected) bad("Unknown voice");
  for (let seconds = 1; seconds < 60; seconds++) for (const text of durationParts(seconds)) {
    const c = clip(text, selected, 1); collect({ id: c.id, ...clips.get(c.id) });
  }
  for (let minutes = 1; minutes <= 240; minutes++) for (const text of durationParts(minutes * 60)) {
    const c = clip(text, selected, 1); collect({ id: c.id, ...clips.get(c.id) });
  }
  const and = clip("and", selected, 1); collect({ id: and.id, ...clips.get(and.id) });
  // Edge voices reject a clip with no letters or numbers, and it would be
  // inaudible anyway. Punctuation-only fragments can survive a parenthetical.
  return [...entries.values()].filter((entry) => /[\p{L}\p{N}]/u.test(entry.text));
}

async function pruneCache() {
  const entries = await readdir(cacheDir).catch(() => []);
  const files = (await Promise.all(entries.filter((name) => /^[a-f0-9]{64}\.(?:wav|mp3)$/.test(name) && !voiceCache.pinned(name.slice(0, -4))).map(async (name) => {
    try { return { name, ...await stat(path.join(cacheDir, name)) }; } catch { return null; }
  }))).filter(Boolean);
  let size = files.reduce((total, f) => total + f.size, 0);
  for (const file of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (size <= 256 * 1024 * 1024) break;
    await unlink(path.join(cacheDir, file.name)).catch(() => {});
    size -= file.size;
  }
}

function startWorker() {
  if (workerReady) return workerReady;
  workerReady = new Promise((resolve, reject) => {
    const child = fork(path.join(ROOT, "voice/worker.js"), [], { env: nativeEnv(), stdio: ["ignore", "ignore", "pipe", "ipc"] });
    worker = child;
    let details = "";
    worker.stderr.on("data", (chunk) => { details = (details + chunk).slice(-2000); });
    worker.on("message", (message) => {
      if (message.ready) { engineError = ""; resolve(); }
      else {
        const task = pending.get(message.id);
        if (!task) return;
        pending.delete(message.id);
        if (message.error) task.reject(new Error(message.error));
        else task.resolve(message);
      }
    });
    const failed = () => {
      if (worker !== child) return;
      const err = new Error("Local voice stopped. Retry the preview or reinstall the voice.");
      engineError = err.message;
      if (details) console.warn(details);
      reject(err);
      for (const task of pending.values()) task.reject(err);
      pending.clear(); worker = null; workerReady = null;
    };
    worker.once("error", failed);
    worker.once("exit", failed);
  });
  return workerReady;
}

function cachedAudio(id) {
  for (const ext of ["wav", "mp3"]) {
    const file = path.join(cacheDir, `${id}.${ext}`);
    if (existsSync(file)) return file;
  }
  return null;
}

async function audioFile(id) {
  const included = await defaultAudio(id);
  if (included) return included;
  const cached = cachedAudio(id);
  if (cached) return cached;
  const file = path.join(cacheDir, `${id}.wav`);
  if (pending.has(id)) { await pending.get(id).promise; return cachedAudio(id) || file; }
  const data = clips.get(id);
  if (!data) throw Object.assign(new Error("Prepare this workout cue again"), { status: 404 });
  if (data.parts) {
    const waves = [];
    for (const part of data.parts) {
      clips.set(part.id, part);
      waves.push(await readFile(await audioFile(part.id)));
    }
    await mkdir(cacheDir, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    await writeFile(tmp, combineWaves(waves)); await rename(tmp, file);
    return file;
  }
  const voice = data.vid || ALL_VOICES.find((candidate) => candidate.sid === data.sid)?.id;
  if (voice && bundled(voice)) {
    await unpackBundle(voice, bundleDir, cacheDir, id);
    const unpacked = cachedAudio(id);
    if (unpacked) return unpacked;
    throw Object.assign(new Error("Shared voice audio is out of date. Update the app's voice packs."), { status: 503 });
  }
  if (voice && voiceById(voice)?.engine === "edge") {
    throw Object.assign(new Error("This language's coach audio is missing. Update the app's voice packs."), { status: 503 });
  }
  if (pending.size > 100) throw Object.assign(new Error("Voice is busy preparing cues"), { status: 429 });
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  pending.set(id, { promise, resolve, reject });
  clearTimeout(idle);
  queue = queue.catch(() => {}).then(async () => {
    try {
      await startWorker();
      const timeout = setTimeout(() => worker?.kill(), 180000);
      worker.send({ id, ...data, file });
      await promise.finally(() => clearTimeout(timeout));
    } catch (err) { pending.delete(id); reject(err); }
  });
  try { await promise; return file; }
  finally {
    if (!pending.size) {
      idle = setTimeout(() => { const child = worker; worker = null; workerReady = null; child?.kill(); }, 120000);
      idle.unref();
      pruneCache().catch((err) => console.warn("Voice cache:", err.message));
    }
  }
}

// URL.canParse needs Node 18.17+; a bad Origin gives null, which fails the host check.
function originHost(origin) {
  try { return new URL(origin).host; } catch { return null; }
}

export async function handleVoice(req, res, pathname, { readBody, send, fail, profile }) {
  const method = req.method;
  if (method !== "GET") {
    const origin = req.headers.origin;
    if (req.headers["sec-fetch-site"] === "cross-site" || (origin && originHost(origin) !== req.headers.host)) return fail(res, 403, "Use the voice controls from this app");
  }
  await migrateSharedPacks();
  if (pathname === "/api/voice/status" && method === "GET") {
    const voice = new URL(req.url, "http://localhost").searchParams.get("voice") || "af_heart";
    if (!ALL_VOICES.some((v) => v.id === voice)) return fail(res, 400, "Unknown voice");
    const remote = await remoteInfo(voice);
    const shared = defaultPack(voice) || bundled(voice) || !!remote;
    const cached = defaultPack(voice) || bundled(voice) || voiceCache.packs.has(voice);
    const ready = shared || await modelInstalled();
    if (ready && !installer) voiceCache.resume();
    return send(res, 200, { known: true, voice, installed: ready, installing: !!installer, error: !!engineError, message: installer ? installMessage : engineError || installMessage || (cached ? "Recorded coach voices are included. Audio works offline." : shared ? "Download the local voice to hear coaching." : ready ? "Local voice is ready. Speech works offline." : "Download the local voice to hear coaching."), model: MODEL, cacheEnabled: await voiceCacheAvailable(voice), defaultCached: defaultPack(DEFAULT_VOICE) || voiceCache.packs.has(DEFAULT_VOICE), cache: await cacheStatus(voice) });
  }
  if (pathname === "/api/voice/cache" && method === "POST") {
    const body = await readBody(req);
    const voice = body?.voice || DEFAULT_VOICE;
    const selected = voiceById(voice);
    if (!selected) return fail(res, 400, "Unknown voice");
    if (installer) return fail(res, 409, "Install the local voice first");
    if (defaultPack(voice)) {
      // Heart is shipped as plain files, so there is nothing to copy.
    } else if (bundled(voice)) {
      await voiceCache.start(voice, await sharedEntries(voice));
    } else if (await remoteInfo(voice)) {
      startDownload(voice);
    } else if (await modelInstalled()) {
      await loadCatalogue(selected.lang);
      await voiceCache.start(voice, buildVoicePack(body, await profile()));
    } else {
      return fail(res, 409, "Install the local voice first");
    }
    return send(res, 202, { cacheEnabled: true, defaultCached: defaultPack(DEFAULT_VOICE) || voiceCache.packs.has(DEFAULT_VOICE), cache: await cacheStatus(voice) });
  }
  if (pathname === "/api/voice/install" && method === "POST") {
    const body = await readBody(req).catch(() => null);
    const voice = voiceById(body?.voice || "af_heart");
    if (!voice) return fail(res, 400, "Unknown voice");
    // Translated voices and every included English voice already have shared
    // recordings. The speech model is only for rebuilds and old checkouts.
    if (defaultPack(voice.id) || bundled(voice.id) || await remoteInfo(voice.id)) return send(res, 200, { installed: true, installing: false, message: "Recorded coach voices are included. Audio works offline." });
    if (voice.engine === "edge") return fail(res, 409, "This language's coach audio is missing. Update the app's voice packs.");
    if (!installer) {
      if (worker || pending.size) return fail(res, 409, "Finish the voice preview or workout before reinstalling.");
      installMessage = "Installing the local speech runtime…";
      engineError = "";
      installer = fork(path.join(ROOT, "voice/install.js"), [], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
      installer.on("message", ({ message }) => { installMessage = message; });
      installer.once("error", (err) => { installMessage = `Voice installation failed: ${err.message}`; installer = null; });
      installer.once("exit", () => { installer = null; });
    }
    return send(res, 202, { installed: false, installing: true, message: installMessage });
  }
  if (pathname === "/api/voice/prepare" && method === "POST") {
    const body = await readBody(req);
    await loadCatalogue(voiceById(body?.voice || DEFAULT_VOICE)?.lang);
    return send(res, 200, prepareManifest(body, await profile()));
  }
  const match = pathname.match(/^\/api\/voice\/audio\/([a-f0-9]{64})\.wav$/);
  if (match && method === "GET") {
    const included = await defaultAudio(match[1]);
    if (included) return send(res, 200, await readFile(included), included.endsWith(".mp3") ? "audio/mpeg" : "audio/wav");
    const data = clips.get(match[1]);
    if (!data) return fail(res, 404, "Prepare this workout cue first");
    if (data.vid && bundled(data.vid) && !voiceCache.packs.has(data.vid)) return fail(res, 409, "Download this voice locally first");
    if (!voiceCache.packs.size && !(data.vid && bundled(data.vid))) return fail(res, 409, "Turn coaching on once to prepare and save voice audio");
    const file = await audioFile(match[1]);
    return send(res, 200, await readFile(file), file.endsWith(".mp3") ? "audio/mpeg" : "audio/wav");
  }
  return fail(res, 404, "Unknown voice route");
}

process.once("exit", () => { worker?.kill(); installer?.kill(); });

export async function resumeVoiceCache() {
  await migrateSharedPacks();
  if ([...voiceCache.packs.keys()].some(bundled)) { voiceCache.resume(); return; }
  if (await modelInstalled()) voiceCache.resume();
}
