import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const AUDIO_DIR = path.join(WEB_ROOT, "public/audio");

const EXPECTED_CUES = [
  "prep_tick.mp3",
  "contract.mp3",
  "relax.mp3",
  "set_complete.mp3",
  "session_complete.mp3",
  "toggle_soft.mp3",
];

test("web public/audio contains all 6 mastered MP3 cues within size budget", () => {
  let totalBytes = 0;
  for (const file of EXPECTED_CUES) {
    const fullPath = path.join(AUDIO_DIR, file);
    assert.ok(fs.existsSync(fullPath), `missing web audio asset: ${file}`);
    const buf = fs.readFileSync(fullPath);
    assert.ok(buf.length >= 512, `unexpectedly tiny web audio asset: ${file}`);
    assert.equal(buf[0], 0xff, `${file} must start with MP3 sync header`);
    assert.equal(buf[1] & 0xe0, 0xe0, `${file} must have valid MP3 sync bits`);
    totalBytes += buf.length;
  }
  assert.ok(totalBytes <= 40 * 1024, `web audio bundle too large: ${totalBytes} bytes`);
});

test("Web Metronome delegates to WebAudioEngine and removes legacy OscillatorNode beep synthesis", () => {
  const src = fs.readFileSync(path.join(WEB_ROOT, "src/Metronome.tsx"), "utf8");
  assert.ok(src.includes("WebAudioEngine"), "Metronome.tsx must use WebAudioEngine");
  assert.ok(src.includes("AudioCueTracker"), "Metronome.tsx must use AudioCueTracker");
  assert.equal(src.includes("createOscillator"), false, "Metronome.tsx must not synthesize oscillator beeps");
});
