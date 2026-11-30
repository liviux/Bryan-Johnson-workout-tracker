import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { VOICES } from "../public/js/voice/script.js";
import { readBundle } from "../voice/bundles.js";
import { buildSharedVoicePack } from "../voice/service.js";

const bundles = fileURLToPath(new URL("../voice/packs/", import.meta.url));
const included = fileURLToPath(new URL("../voice/default/", import.meta.url));

test("the included Heart recordings cover every current spoken instruction", async () => {
  const metadata = await readBundle("af_heart", included);
  assert.equal(metadata.ext, "mp3");
  assert.equal(metadata.mime, "audio/mpeg");
  assert.equal(metadata.plain, true);
  const expected = new Map(buildSharedVoicePack("af_heart").map((entry) => [entry.id, entry.text]));
  assert.deepEqual(metadata.clips.map((clip) => clip.id).sort(), [...expected.keys()].sort(), "Rebuild changed voice clips after editing spoken content");
  assert.deepEqual((await readdir(path.join(included, "af_heart"))).sort(), metadata.clips.map((clip) => `${clip.id}.mp3`).sort());
  for (let start = 0; start < metadata.clips.length; start += 16) {
    await Promise.all(metadata.clips.slice(start, start + 16).map(async (clip) => {
      assert.equal(clip.text, expected.get(clip.id), "Shared audio must use only the public script");
      assert.equal((await stat(path.join(included, "af_heart", `${clip.id}.mp3`))).size, clip.bytes);
    }));
  }
});

for (const voice of VOICES.filter((entry) => entry.id !== "af_heart")) test(`${voice.name}'s published clips match every current spoken instruction`, async (t) => {
  if (!existsSync(path.join(bundles, `${voice.id}.json`))) return t.skip("voice pack is downloaded on demand");
  const metadata = await readBundle(voice.id, bundles);
  assert.equal(metadata.ext, "mp3");
  const expected = new Map(buildSharedVoicePack(voice.id).map((entry) => [entry.id, entry.text]));
  assert.deepEqual(metadata.clips.map((clip) => clip.id).sort(), [...expected.keys()].sort(), "Rebuild changed voice clips after editing spoken content");
  assert.deepEqual((await readdir(path.join(bundles, voice.id))).sort(), metadata.clips.map((clip) => `${clip.id}.mp3.gz`).sort());
  for (let start = 0; start < metadata.clips.length; start += 16) {
    await Promise.all(metadata.clips.slice(start, start + 16).map(async (clip) => {
      assert.equal(clip.text, expected.get(clip.id), "Shared audio must use only the public script");
      assert.equal((await stat(path.join(bundles, voice.id, `${clip.id}.mp3.gz`))).size, clip.bytes);
    }));
  }
});
