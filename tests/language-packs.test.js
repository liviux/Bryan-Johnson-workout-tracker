import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LANGUAGES, useCatalogue } from "../public/js/i18n.js";
import { ALL_VOICES, voicesForLanguage } from "../public/js/voice/script.js";
import { readBundle } from "../voice/bundles.js";
import { buildSharedVoicePack } from "../voice/service.js";

const dir = fileURLToPath(new URL("../voice/packs/", import.meta.url));

for (const language of LANGUAGES.filter((entry) => entry.id !== "en")) {
  test(`${language.name}: published clips match every translated instruction`, async (t) => {
    const voice = voicesForLanguage(language.id)[0];
    if (!existsSync(path.join(dir, `${voice.id}.json`))) return t.skip("voice pack is downloaded on demand");
    const catalogue = (await import(`../public/js/locales/${language.id}.js`)).default;
    useCatalogue(language.id, catalogue);
    try {
      const metadata = await readBundle(voice.id, dir);
      assert.equal(metadata.ext, "mp3");
      assert.equal(metadata.mime, "audio/mpeg");
      const expected = new Map(buildSharedVoicePack(voice.id).map((entry) => [entry.id, entry.text]));
      assert.deepEqual(metadata.clips.map((clip) => clip.id).sort(), [...expected.keys()].sort(), "Rebuild the language pack after editing spoken content");
      assert.deepEqual((await readdir(path.join(dir, voice.id))).sort(), metadata.clips.map((clip) => `${clip.id}.mp3.gz`).sort());
      for (let start = 0; start < metadata.clips.length; start += 32) {
        await Promise.all(metadata.clips.slice(start, start + 32).map(async (clip) => {
          assert.equal(clip.text, expected.get(clip.id), "Shared audio must use only the public script");
          assert.equal((await stat(path.join(dir, voice.id, `${clip.id}.mp3.gz`))).size, clip.bytes);
        }));
      }
    } finally {
      useCatalogue("en", {});
    }
  });
}

test("the release catalog covers every voice that is not included in Git", async () => {
  const catalog = JSON.parse(readFileSync(new URL("../voice/catalog.json", import.meta.url), "utf8"));
  const expected = ALL_VOICES.filter((voice) => voice.id !== "af_heart").map((voice) => voice.id).sort();
  assert.deepEqual(Object.keys(catalog.voices).sort(), expected);
  assert.equal(catalog.version, 1);
  assert.match(catalog.base, /^https:\/\/github\.com\/liviux\/Bryan-Johnson-workout-tracker\/releases\/download\/voices-v\d+$/);
  for (const [voice, entry] of Object.entries(catalog.voices)) {
    assert.equal(entry.file, `${voice}.tar.gz`);
    assert.equal(entry.url, `${catalog.base}/${entry.file}`);
    assert.match(entry.sha256, /^[a-f0-9]{64}$/);
    assert(entry.bytes > 0);
    assert(entry.clips > 0);
  }
});
