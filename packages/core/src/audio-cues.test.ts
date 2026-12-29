import { describe, expect, it } from "vitest";
import { AUDIO_CUE_IDS, AUDIO_CUE_SPECS, AudioCueTracker } from "./audio-cues";
import type { MetroSnapshot } from "./metro";

function snap(overrides: Partial<MetroSnapshot>): MetroSnapshot {
  return {
    state: "running",
    stage: "breath",
    phase: "contract",
    remaining: 3,
    prepN: 3,
    setIdx: 0,
    sets: 2,
    startedReps: 0,
    totalReps: 20,
    doneSub: "",
    planId: "plan_steady",
    ...overrides,
  };
}

describe("AUDIO_CUE_SPECS & AudioCueTracker", () => {
  it("exposes all 6 mastered audio cues with valid filenames and bounded gains", () => {
    expect(AUDIO_CUE_IDS).toHaveLength(6);
    for (const id of AUDIO_CUE_IDS) {
      const spec = AUDIO_CUE_SPECS[id];
      expect(spec.id).toBe(id);
      expect(spec.file).toBe(`${id}.mp3`);
      expect(spec.volume).toBeGreaterThan(0);
      expect(spec.volume).toBeLessThanOrEqual(1);
    }
  });

  it("deduplicates prep countdown 3-3-2-1 and stays silent during hold ticks", () => {
    const tracker = new AudioCueTracker();
    expect(tracker.next(snap({ stage: "prep", state: "prep", prepN: 3 }))).toEqual({ type: "play", cue: "prep_tick" });
    expect(tracker.next(snap({ stage: "prep", state: "prep", prepN: 3 }))).toEqual({ type: "none" });
    expect(tracker.next(snap({ stage: "prep", state: "prep", prepN: 2 }))).toEqual({ type: "play", cue: "prep_tick" });
    expect(tracker.next(snap({ stage: "prep", state: "prep", prepN: 1 }))).toEqual({ type: "play", cue: "prep_tick" });

    expect(tracker.next(snap({ phase: "contract", remaining: 3 }))).toEqual({ type: "play", cue: "contract" });
    expect(tracker.next(snap({ phase: "contract", remaining: 2 }))).toEqual({ type: "none" });
    expect(tracker.next(snap({ phase: "contract", remaining: 1 }))).toEqual({ type: "none" });
    expect(tracker.next(snap({ phase: "relax", remaining: 3 }))).toEqual({ type: "play", cue: "relax" });
    expect(tracker.next(snap({ phase: "relax", remaining: 2 }))).toEqual({ type: "none" });
  });

  it("handles pause stop, resume soft cue, multi-set rollover, and single completion chime", () => {
    const tracker = new AudioCueTracker();
    expect(tracker.next(snap({ phase: "contract", setIdx: 0 }))).toEqual({ type: "play", cue: "contract" });
    expect(tracker.next(snap({ state: "paused", phase: "contract", setIdx: 0 }))).toEqual({ type: "stop" });
    expect(tracker.next(snap({ state: "paused", phase: "contract", setIdx: 0 }))).toEqual({ type: "none" });
    expect(tracker.next(snap({ state: "running", phase: "contract", setIdx: 0 }))).toEqual({ type: "play", cue: "toggle_soft" });
    expect(tracker.next(snap({ state: "running", phase: "relax", setIdx: 0 }))).toEqual({ type: "play", cue: "relax" });
    // Rollover from set 0 -> set 1 plays set_complete instead of overlapping contract
    expect(tracker.next(snap({ state: "running", phase: "contract", setIdx: 1 }))).toEqual({ type: "play", cue: "set_complete" });
    expect(tracker.next(snap({ stage: "done", state: "done", setIdx: 2 }))).toEqual({ type: "play", cue: "session_complete" });
    expect(tracker.next(snap({ stage: "done", state: "done", setIdx: 2 }))).toEqual({ type: "none" });
    expect(tracker.next(snap({ stage: "done", state: "idle", setIdx: 2 }))).toEqual({ type: "stop" });
  });
});
