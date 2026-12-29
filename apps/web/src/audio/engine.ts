// @tilemo/web — WebAudio cue engine backed by mastered audio1.0 MP3 assets.
//
// Features:
// - Preloads and decodes AudioBuffers with deduplicated fetch + copy-safe decodeAudioData
// - Transient load/decode failures clear in-flight state so later attempts retry cleanly
// - Monophonic voice stealing (stops active cue before starting the next to prevent overlap/clipping)
// - Optional DynamicsCompressorNode safety bus (feature-detected)
// - Shared singleton helpers so user-gesture click handlers unlock AudioContext synchronously
// - Immediate stopAll() on visibilitychange (tab hidden), pause, early exit, or dispose()

import { AUDIO_CUE_SPECS, type AudioCueId } from "@tilemo/core";

export interface WebAudioEngineDeps {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  AudioContextCtor?: typeof AudioContext | null;
  doc?: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;
}

function defaultBaseUrl(): string {
  const metaEnv = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
  const raw = metaEnv?.BASE_URL || "/";
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function defaultAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext || win.webkitAudioContext || null;
}

function decodeAudioBufferSafe(ctx: AudioContext, raw: ArrayBuffer): Promise<AudioBuffer> {
  // Copy buffer before decodeAudioData to avoid detached ArrayBuffer across retries/hosts.
  const copy = raw.slice(0);
  return new Promise<AudioBuffer>((resolve, reject) => {
    let settled = false;
    const ok = (buf: AudioBuffer) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    try {
      const maybePromise = ctx.decodeAudioData(copy, ok, fail);
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(ok, fail);
      }
    } catch (err) {
      fail(err);
    }
  });
}

export class WebAudioEngine {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | null;
  private readonly AudioContextCtor: typeof AudioContext | null;
  private readonly doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> | null;

  private ctx: AudioContext | null = null;
  private bus: AudioNode | null = null;
  private readonly buffers = new Map<AudioCueId, AudioBuffer>();
  private readonly inFlight = new Map<AudioCueId, Promise<AudioBuffer | null>>();
  private activeSource: AudioBufferSourceNode | null = null;
  private activeGain: GainNode | null = null;
  private playSeq = 0;
  private interrupted = false;
  private disposed = false;
  private visibilityBound = false;

  private readonly onVisibilityChange = () => {
    if (!this.doc) return;
    if (this.doc.visibilityState === "hidden") {
      this.interrupted = true;
      this.stopAll();
    } else {
      this.interrupted = false;
    }
  };

  constructor(deps: WebAudioEngineDeps = {}) {
    this.baseUrl = deps.baseUrl ?? defaultBaseUrl();
    this.fetchImpl = deps.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.AudioContextCtor =
      deps.AudioContextCtor !== undefined ? deps.AudioContextCtor : defaultAudioContextCtor();
    this.doc = deps.doc !== undefined ? deps.doc : typeof document !== "undefined" ? document : null;
  }

  private bindVisibility(): void {
    if (this.visibilityBound || !this.doc) return;
    this.visibilityBound = true;
    this.interrupted = this.doc.visibilityState === "hidden";
    this.doc.addEventListener("visibilitychange", this.onVisibilityChange);
  }

  private unbindVisibility(): void {
    if (!this.visibilityBound || !this.doc) return;
    this.visibilityBound = false;
    this.doc.removeEventListener("visibilitychange", this.onVisibilityChange);
  }

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.ctx) return this.ctx;
    if (!this.AudioContextCtor) return null;
    try {
      const ctx = new this.AudioContextCtor();
      const masterGain = ctx.createGain();
      masterGain.gain.value = 1;
      if (typeof ctx.createDynamicsCompressor === "function") {
        const comp = ctx.createDynamicsCompressor();
        masterGain.connect(comp);
        comp.connect(ctx.destination);
      } else {
        masterGain.connect(ctx.destination);
      }
      this.ctx = ctx;
      this.bus = masterGain;
      this.bindVisibility();
      return ctx;
    } catch {
      return null;
    }
  }

  private cueUrl(cueId: AudioCueId): string {
    return `${this.baseUrl}audio/${AUDIO_CUE_SPECS[cueId].file}`;
  }

  private loadBuffer(cueId: AudioCueId): Promise<AudioBuffer | null> {
    if (this.disposed) return Promise.resolve(null);
    const cached = this.buffers.get(cueId);
    if (cached) return Promise.resolve(cached);
    const pending = this.inFlight.get(cueId);
    if (pending) return pending;

    const ctx = this.ensureContext();
    if (!ctx || !this.fetchImpl) {
      return Promise.resolve(null);
    }

    const req = this.fetchImpl(this.cueUrl(cueId))
      .then((res) => {
        if (!res || !res.ok) throw new Error(`HTTP ${res?.status ?? 0}`);
        return res.arrayBuffer();
      })
      .then((raw) => {
        if (this.disposed || !this.ctx) return null;
        return decodeAudioBufferSafe(this.ctx, raw);
      })
      .then((decoded) => {
        this.inFlight.delete(cueId);
        if (!decoded || this.disposed) return null;
        this.buffers.set(cueId, decoded);
        return decoded;
      })
      .catch(() => {
        // Clear inFlight without permanently blacklisting so transient failures retry cleanly.
        this.inFlight.delete(cueId);
        return null;
      });

    this.inFlight.set(cueId, req);
    return req;
  }

  /**
   * Call synchronously inside user-activation handlers (e.g. session start click,
   * pause/resume click, settings sound toggle) to unlock suspended AudioContext.
   */
  unlock(): void {
    const ctx = this.ensureContext();
    if (ctx && ctx.state === "suspended" && typeof ctx.resume === "function") {
      ctx.resume().catch(() => {});
    }
  }

  preload(cues?: readonly AudioCueId[]): void {
    if (this.disposed) return;
    const list =
      cues && cues.length > 0
        ? cues
        : (Object.keys(AUDIO_CUE_SPECS) as AudioCueId[]).filter((id) => AUDIO_CUE_SPECS[id].preload);
    for (const cueId of list) {
      void this.loadBuffer(cueId);
    }
  }

  stopAll(): void {
    this.playSeq += 1;
    const src = this.activeSource;
    const gain = this.activeGain;
    this.activeSource = null;
    this.activeGain = null;
    if (src) {
      try {
        src.onended = null;
        src.stop();
      } catch {
        /* already stopped */
      }
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    if (gain) {
      try {
        gain.disconnect();
      } catch {
        /* ignore */
      }
    }
  }

  async play(cueId: AudioCueId): Promise<boolean> {
    if (this.disposed || this.interrupted) return false;
    const spec = AUDIO_CUE_SPECS[cueId];
    if (!spec) return false;

    const ctx = this.ensureContext();
    if (!ctx || !this.bus) return false;

    // Monophonic choke + sequence token to discard stale async decodes.
    this.stopAll();
    const seq = this.playSeq;

    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch {
        /* ignore autoplay block */
      }
    }
    if (this.disposed || this.interrupted || seq !== this.playSeq) return false;

    const buffer = await this.loadBuffer(cueId);
    if (!buffer || this.disposed || this.interrupted || seq !== this.playSeq || !this.ctx || !this.bus) {
      return false;
    }

    try {
      const source = this.ctx.createBufferSource();
      const gain = this.ctx.createGain();
      source.buffer = buffer;
      gain.gain.value = spec.volume;
      source.connect(gain);
      gain.connect(this.bus);
      source.onended = () => {
        if (this.activeSource === source) {
          this.activeSource = null;
          this.activeGain = null;
        }
        try {
          source.disconnect();
        } catch {
          /* ignore */
        }
        try {
          gain.disconnect();
        } catch {
          /* ignore */
        }
      };
      this.activeSource = source;
      this.activeGain = gain;
      source.start(0);
      return true;
    } catch {
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAll();
    this.unbindVisibility();
    this.buffers.clear();
    this.inFlight.clear();
    if (this.ctx) {
      const toClose = this.ctx;
      this.ctx = null;
      this.bus = null;
      if (typeof toClose.close === "function") {
        toClose.close().catch(() => {});
      }
    }
  }
}

let sharedEngine: WebAudioEngine | null = null;

export function getWebAudioEngine(): WebAudioEngine {
  if (!sharedEngine) {
    sharedEngine = new WebAudioEngine();
  }
  return sharedEngine;
}

export function unlockWebAudio(): void {
  getWebAudioEngine().unlock();
}

export function preloadWebAudio(cues?: readonly AudioCueId[]): void {
  getWebAudioEngine().preload(cues);
}

export function playWebCue(cueId: AudioCueId): Promise<boolean> {
  return getWebAudioEngine().play(cueId);
}

export function stopWebAudio(): void {
  if (sharedEngine) {
    sharedEngine.stopAll();
  }
}
