// @tilemo/mobile — expo-av audio cue engine backed by mastered audio1.0 MP3 assets.
//
// Features:
// - Preloads all 6 cues with playsInSilentModeIOS enabled
// - Monophonic voice stealing (stops active cue before starting the next)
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
  private disposed = false;
  private interrupted = false;
  private appStateSub: NativeEventSubscription | null = null;
  private preloadPromise: Promise<void> | null = null;

  preload(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.preloadPromise) return this.preloadPromise;

    this.bindAppState();
    Audio.setAudioModeAsync({
      playsInSilentModeIOS: true,
      shouldDuckAndroid: true,
      staysActiveInBackground: false,
    }).catch(() => {});

    this.preloadPromise = (async () => {
      await Promise.all(
        AUDIO_CUE_IDS.map(async (cueId) => {
          try {
            const { sound } = await Audio.Sound.createAsync(CUE_ASSETS[cueId], {
              shouldPlay: false,
              volume: AUDIO_CUE_SPECS[cueId].volume,
            });
            if (this.disposed) {
              await sound.unloadAsync().catch(() => {});
              return;
            }
            this.sounds.set(cueId, sound);
          } catch {
            /* degrade silently per cue */
          }
        }),
      );

      if (!this.disposed && !this.interrupted && this.pendingCue) {
        const queued = this.pendingCue;
        this.pendingCue = null;
        void this.play(queued);
      }
    })();

    return this.preloadPromise;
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
    this.activeCue = cueId;
    try {
      await sound.setVolumeAsync(spec.volume);
      await sound.replayAsync();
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
