import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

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

function createFakeAudioEnv() {
  const sources = [];
  let resumeCalls = 0;
  let closeCalls = 0;
  let state = "suspended";

  class FakeAudioContext {
    destination = { kind: "destination" };
    get state() {
      return state;
    }
    async resume() {
      resumeCalls += 1;
      state = "running";
    }
    async close() {
      closeCalls += 1;
      state = "closed";
    }
    createGain() {
      return {
        gain: { value: 1 },
        connected: false,
        disconnected: false,
        connect() { this.connected = true; return this; },
        disconnect() { this.disconnected = true; },
      };
    }
    createDynamicsCompressor() {
      return {
        connect() { return this; },
      };
    }
    createBufferSource() {
      const src = {
        buffer: null,
        started: false,
        stopped: false,
        disconnected: false,
        onended: null,
        connect() { return this; },
        disconnect() { this.disconnected = true; },
        start() { this.started = true; },
        stop() { this.stopped = true; },
      };
      sources.push(src);
      return src;
    }
    decodeAudioData(buf, ok) {
      const decoded = { byteLength: buf.byteLength };
      if (ok) ok(decoded);
      return Promise.resolve(decoded);
    }
  }

  const listeners = new Map();
  const doc = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emitVisibility(next) {
      this.visibilityState = next;
      for (const fn of listeners.get("visibilitychange") || []) fn();
    },
  };

  return {
    FakeAudioContext,
    doc,
    sources,
    listeners,
    get resumeCalls() { return resumeCalls; },
    get closeCalls() { return closeCalls; },
  };
}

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

test("WebAudioEngine unlocks, retries transient fetch failures, enforces monophonic choke, stops on hide, and cleans up on dispose", async () => {
  const viteServer = await createServer({
    root: WEB_ROOT,
    logLevel: "silent",
    server: { middlewareMode: true },
  });
  try {
    const { WebAudioEngine } = await viteServer.ssrLoadModule("/src/audio/engine.ts");
    const env = createFakeAudioEnv();
    let contractAttempts = 0;
    const fetchImpl = async (url) => {
      if (String(url).endsWith("/contract.mp3") && contractAttempts === 0) {
        contractAttempts += 1;
        throw new Error("transient network error");
      }
      contractAttempts += 1;
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return new Uint8Array([1, 2, 3, 4]).buffer;
        },
      };
    };

    const engine = new WebAudioEngine({
      baseUrl: "/",
      fetchImpl,
      AudioContextCtor: env.FakeAudioContext,
      doc: env.doc,
    });

    // Unlock resumes suspended AudioContext inside user gesture
    engine.unlock();
    assert.equal(env.resumeCalls, 1);

    // First contract play fails transiently, second play retries and succeeds
    assert.equal(await engine.play("contract"), false);
    assert.equal(await engine.play("contract"), true);
    assert.equal(env.sources.length, 1);
    assert.equal(env.sources[0].started, true);
    assert.equal(env.sources[0].stopped, false);

    // Playing relax stops and disconnects active contract source (monophonic choke)
    assert.equal(await engine.play("relax"), true);
    assert.equal(env.sources[0].stopped, true);
    assert.equal(env.sources[0].disconnected, true);
    assert.equal(env.sources[1].started, true);

    // Hiding document immediately stops active source and blocks playback until visible
    env.doc.emitVisibility("hidden");
    assert.equal(env.sources[1].stopped, true);
    assert.equal(await engine.play("prep_tick"), false);

    env.doc.emitVisibility("visible");
    assert.equal(await engine.play("prep_tick"), true);

    // Dispose stops audio, removes visibility listener, and closes AudioContext
    engine.dispose();
    assert.equal(env.sources[2].stopped, true);
    assert.equal(env.closeCalls, 1);
    assert.equal(env.listeners.get("visibilitychange")?.size ?? 0, 0);
  } finally {
    await viteServer.close();
  }
});

test("Web Metronome and Shell unlock/delegate without OscillatorNode synthesis", () => {
  const metroSrc = fs.readFileSync(path.join(WEB_ROOT, "src/Metronome.tsx"), "utf8");
  const shellSrc = fs.readFileSync(path.join(WEB_ROOT, "src/Shell.tsx"), "utf8");
  assert.ok(shellSrc.includes("unlockWebAudio"), "Shell.tsx must unlock WebAudio inside start click handler");
  assert.ok(metroSrc.includes("getWebAudioEngine"), "Metronome.tsx must use shared WebAudioEngine");
  assert.equal(metroSrc.includes("createOscillator"), false, "Metronome.tsx must not synthesize oscillator beeps");
});
