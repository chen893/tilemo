// @tilemo/core — Unified audio cue manifest and Metro state-to-cue tracker.
//
// Pure TypeScript with zero platform dependencies so Web and Mobile share the
// exact same cue semantics as the WeChat Miniprogram engine (lib/audio.js).

import type { MetroPhase, MetroSnapshot, MetroStage, MetroState } from "./metro";

export type AudioCueId =
  | "prep_tick"
  | "contract"
  | "relax"
  | "set_complete"
  | "session_complete"
  | "toggle_soft";

export interface AudioCueSpec {
  readonly id: AudioCueId;
  readonly file: string;
  readonly volume: number;
  readonly preload: boolean;
}

export const AUDIO_CUE_IDS: readonly AudioCueId[] = [
  "prep_tick",
  "contract",
  "relax",
  "set_complete",
  "session_complete",
  "toggle_soft",
];

export const AUDIO_CUE_SPECS: Readonly<Record<AudioCueId, AudioCueSpec>> = {
  prep_tick: {
    id: "prep_tick",
    file: "prep_tick.mp3",
    volume: 0.58,
    preload: true,
  },
  contract: {
    id: "contract",
    file: "contract.mp3",
    volume: 0.80,
    preload: true,
  },
  relax: {
    id: "relax",
    file: "relax.mp3",
    volume: 0.74,
    preload: true,
  },
  set_complete: {
    id: "set_complete",
    file: "set_complete.mp3",
    volume: 0.78,
    preload: true,
  },
  session_complete: {
    id: "session_complete",
    file: "session_complete.mp3",
    volume: 0.84,
    preload: true,
  },
  toggle_soft: {
    id: "toggle_soft",
    file: "toggle_soft.mp3",
    volume: 0.50,
    preload: false,
  },
};

export type AudioCueAction =
  | { readonly type: "none" }
  | { readonly type: "stop" }
  | { readonly type: "play"; readonly cue: AudioCueId };

const NONE_ACTION: AudioCueAction = { type: "none" };
const STOP_ACTION: AudioCueAction = { type: "stop" };

/**
 * Deterministic state-machine adapter converting Metro snapshots into discrete
 * audio actions:
 * - Deduplicates Metro.open() + runPrep(3) double prep emit
 * - Keeps hold ticks silent (remaining countdown emits no sound)
 * - Plays set_complete instead of contract on multi-set rollover to avoid overlap
 * - Stops immediately on pause or early exit/idle
 * - Plays toggle_soft on resume without replaying the active phase cue
 * - Plays session_complete once when transitioning from breath -> done
 */
export class AudioCueTracker {
  private prevStage: MetroStage | "" = "";
  private prevState: MetroState | "" = "";
  private lastPrepN: number | null = null;
  private lastPhase: MetroPhase | "" = "";
  private lastSetIdx = 0;
  private donePlayed = false;

  reset(): void {
    this.prevStage = "";
    this.prevState = "";
    this.lastPrepN = null;
    this.lastPhase = "";
    this.lastSetIdx = 0;
    this.donePlayed = false;
  }

  next(snap: MetroSnapshot | null | undefined): AudioCueAction {
    if (!snap) return NONE_ACTION;

    if (snap.state === "idle") {
      const wasActive = this.prevState !== "" && this.prevState !== "idle";
      this.reset();
      return wasActive ? STOP_ACTION : NONE_ACTION;
    }

    if (snap.stage === "prep") {
      this.prevStage = "prep";
      this.prevState = snap.state;
      this.lastPhase = "";
      this.lastSetIdx = 0;
      this.donePlayed = false;
      if (snap.state === "prep" && snap.prepN > 0 && snap.prepN !== this.lastPrepN) {
        this.lastPrepN = snap.prepN;
        return { type: "play", cue: "prep_tick" };
      }
      return NONE_ACTION;
    }

    if (snap.stage === "breath") {
      if (snap.state === "paused") {
        const shouldStop = this.prevState === "running";
        this.prevStage = "breath";
        this.prevState = "paused";
        return shouldStop ? STOP_ACTION : NONE_ACTION;
      }

      if (snap.state === "running") {
        const resumedFromPause = this.prevStage === "breath" && this.prevState === "paused";
        this.prevStage = "breath";
        this.prevState = "running";
        this.lastPrepN = null;
        this.donePlayed = false;

        if (resumedFromPause) {
          return { type: "play", cue: "toggle_soft" };
        }

        const setIdx = typeof snap.setIdx === "number" ? snap.setIdx : 0;
        if (this.lastPhase !== "" && setIdx > this.lastSetIdx) {
          this.lastSetIdx = setIdx;
          this.lastPhase = snap.phase;
          return { type: "play", cue: "set_complete" };
        }

        if (snap.phase !== this.lastPhase) {
          this.lastSetIdx = setIdx;
          this.lastPhase = snap.phase;
          return { type: "play", cue: snap.phase };
        }
      }
      return NONE_ACTION;
    }

    if (snap.stage === "done") {
      const shouldCelebrate = !this.donePlayed && this.prevStage === "breath";
      this.prevStage = "done";
      this.prevState = snap.state;
      this.lastPhase = "";
      this.lastPrepN = null;
      this.donePlayed = true;
      return shouldCelebrate ? { type: "play", cue: "session_complete" } : NONE_ACTION;
    }

    return NONE_ACTION;
  }
}

export function createAudioCueTracker(): AudioCueTracker {
  return new AudioCueTracker();
}
