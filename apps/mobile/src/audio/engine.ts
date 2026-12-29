// @tilemo/mobile — expo-av audio cue engine backed by mastered audio1.0 MP3 assets.
//
// Features:
// - Preloads all 6 cues with playsInSilentModeIOS enabled; retries missing cues after transient failures
// - Monophonic voice stealing + playSeq invalidation so stale async starts never play after stop/pause/background
// - Immediate stopAll() on AppState backgrounding, pause, or early exit
// - Full unloadAsync() & listener cleanup on dispose() to prevent native leaks

import { AppState, type NativeEventSubscription } from "react-native";
import { Audio, type AVPlaybackSource } from "expo-av";
import { AUDIO_CUE_IDS, AUDIO_CUE_SPECS, type AudioCueId } from "@tilemo/core";

const CUE_ASSETS: Record<AudioCueId, AVPlaybackSource> = {
  prep_tick: require("../../assets/audio/prep_tick.mp3"),
  contract: require("../../assets/audio/contract.mp3"),
  relax: require("../../assets/audio/relax.mp3"),
  set_complete: require("../../assets/audio/set_complete.mp3"),
  session_complete: require("../../assets/audio/session_complete.mp3"),
  toggle_soft: require("../../assets/audio/toggle_soft.mp3"),
};

export class MobileAudioEngine {
  private readonly sounds = new Map<AudioCueId, Audio.Sound>();
  private activeCue: AudioCueId | null = null;
  private pendingCue: AudioCueId | null = null;
  private playSeq = 0;
  private disposed = false;
  private interrupted = false;
  private appStateSub: NativeEventSubscription | null = null;
  private preloadPromise: Promise<void> | null = null;

  preload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.preloadPromise) return this.preloadPromise;

    const missing = AUDIO_CUE_IDS.filter((id) => !this.sounds.has(id));
    if (missing.length === 0) return Promise.resolve();

    this.bindAppState();
    Audio.setAudioModeAsync({
      playsInSilentModeIOS: true,
      shouldDuckAndroid: true,
      staysActiveInBackground: false,
    }).catch(() => {});

    const run = (async () => {
      let hadFailure = false;
      await Promise.all(
        missing.map(async (cueId) => {
          try {
            const { sound } = await Audio.Sound.createAsync(CUE_ASSETS[cueId], {
              shouldPlay: false,
              volume: AUDIO_CUE_SPECS[cueId].volume,
            });
            if (this.disposed) {
              await sound.unloadAsync().catch(() => {});
              return;
            }
            if (this.sounds.has(cueId)) {
              await sound.unloadAsync().catch(() => {});
              return;
            }
            this.sounds.set(cueId, sound);
          } catch {
            hadFailure = true;
          }
        }),
      );

      // Reset preloadPromise if any cue failed so subsequent attempts can retry missing assets.
      if (hadFailure && this.preloadPromise === run) {
        this.preloadPromise = null;
      }

      if (!this.disposed && !this.interrupted && this.pendingCue && this.sounds.has(this.pendingCue)) {
        const queued = this.pendingCue;
        this.pendingCue = null;
        void this.play(queued);
      }
    })();

    this.preloadPromise = run;
    return run;
  }

  private bindAppState(): void {
    if (this.appStateSub) return;
    this.interrupted = AppState.currentState !== "active";
    this.appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState !== "active") {
        this.interrupted = true;
        this.stopAll();
      } else {
        this.interrupted = false;
      }
    });
  }

  stopAll(): void {
    this.playSeq += 1;
    this.pendingCue = null;
    const current = this.activeCue;
    this.activeCue = null;
    if (current) {
      const s = this.sounds.get(current);
      if (s) {
        s.stopAsync().catch(() => {});
      }
    }
  }

  async play(cueId: AudioCueId): Promise<boolean> {
    if (this.disposed || this.interrupted) return false;
    const spec = AUDIO_CUE_SPECS[cueId];
    if (!spec) return false;

    const sound = this.sounds.get(cueId);
    if (!sound) {
      this.pendingCue = cueId;
      void this.preload();
      return false;
    }

    this.stopAll();
    const seq = this.playSeq;
    this.activeCue = cueId;
    try {
      await sound.setVolumeAsync(spec.volume);
      if (this.disposed || this.interrupted || seq !== this.playSeq) {
        if (this.activeCue === cueId) this.activeCue = null;
        return false;
      }
      await sound.replayAsync();
      if (this.disposed || this.interrupted || seq !== this.playSeq) {
        sound.stopAsync().catch(() => {});
        if (this.activeCue === cueId) this.activeCue = null;
        return false;
      }
      return true;
    } catch {
      if (this.activeCue === cueId) this.activeCue = null;
      return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAll();
    this.preloadPromise = null;
    if (this.appStateSub) {
      this.appStateSub.remove();
      this.appStateSub = null;
    }
    for (const sound of this.sounds.values()) {
      sound.unloadAsync().catch(() => {});
    }
    this.sounds.clear();
  }
}

let sharedMobileEngine: MobileAudioEngine | null = null;

export function getMobileAudioEngine(): MobileAudioEngine {
  if (!sharedMobileEngine) {
    sharedMobileEngine = new MobileAudioEngine();
  }
  return sharedMobileEngine;
}

export function playMobileCue(cueId: AudioCueId): Promise<boolean> {
  return getMobileAudioEngine().play(cueId);
}

export function stopMobileAudio(): void {
  if (sharedMobileEngine) {
    sharedMobileEngine.stopAll();
  }
}
