// @tilemo/web — 节拍器 overlay。
// core.Metro 状态机 + subscribe(snapshot) + WebAudio/navigator.vibrate 反馈。
// 双通道视觉编码：收紧（暖红向心） vs 放松（鼠尾草绿舒展）；
// 暂停态中央明确标注「已暂停」，完成页停留至用户主动操作。

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AudioCueTracker,
  Metro,
  type MetroSnapshot,
  completedCountOfDay,
  formatPlanDuration,
  getPandaCopy,
  recordSession,
  todayKey,
} from "@tilemo/core";
import { detectStreakMilestone, type MilestoneCopy } from "@tilemo/share-card";
import type { Plan } from "@tilemo/data";
import { getWebAudioEngine, type WebAudioEngine } from "./audio/engine";
import { useDataStore } from "./data";
import { useOpenShare } from "./share/ShareContext";
import { PandaStage } from "./PandaStage";

export function Metronome({ plan, onClose }: { plan: Plan; onClose: (goHome?: boolean) => void }) {
  const store = useDataStore((s) => s.store);
  const refresh = useDataStore((s) => s.refresh);
  const settings = useDataStore((s) => s.settings);

  const [snap, setSnap] = useState<MetroSnapshot | null>(null);
  const closedRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const lastPhaseRef = useRef("");
  const lastRepsRef = useRef(0);
  const audioRef = useRef<WebAudioEngine | null>(null);
  const cueTrackerRef = useRef<AudioCueTracker>(new AudioCueTracker());
  const milestoneRef = useRef<MilestoneCopy | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openShare = useOpenShare();
  const openShareRef = useRef(openShare);
  openShareRef.current = openShare;

  const handleClose = (goHome = false) => {
    if (closedRef.current) return;
    closedRef.current = true;
    onCloseRef.current(goHome);
  };

  const metro = useMemo(
    () =>
      new Metro({
        onRecord: (p, reps, dur, finished) => {
          lastRepsRef.current = reps;
          if (store) {
            const prev = store.getStreak().current;
            recordSession(store, p, reps, dur, finished);
            refresh();
            if (finished) {
              const m = detectStreakMilestone(prev, store.getStreak().current);
              if (m) milestoneRef.current = m;
            }
          }
        },
        onAfterClose: (completion) => {
          handleClose(completion);
          if (completion && milestoneRef.current) {
            const m = milestoneRef.current;
            milestoneRef.current = null;
            setTimeout(() => openShareRef.current({ type: "milestone", milestone: m }), 400);
          }
        },
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [store, refresh],
  );

  useEffect(() => {
    const engine = getWebAudioEngine();
    audioRef.current = engine;
    cueTrackerRef.current.reset();
    if (settings?.sound) {
      engine.unlock();
      engine.preload();
    }
    const unsub = metro.subscribe(setSnap);
    metro.open(plan);
    return () => {
      unsub();
      metro.dispose();
      engine.stopAll();
      if (audioRef.current === engine) {
        audioRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan.id, metro]);

  useEffect(() => {
    const engine = audioRef.current;
    if (!engine) return;
    if (settings?.sound) {
      engine.preload();
    } else {
      engine.stopAll();
    }
  }, [settings?.sound]);

  // 键盘控制（Space 暂停/继续、Esc 退出或返回今日）与初始焦点管理
  useEffect(() => {
    rootRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (document.querySelector(".share-overlay.is-open")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (snap?.stage === "done") metro.close(true);
        else metro.endEarly();
      } else if (e.key === " " || e.code === "Space") {
        if (snap?.stage === "breath") {
          e.preventDefault();
          metro.togglePause();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [metro, snap?.stage]);

  useEffect(() => {
    if (!snap) return;

    const cueAction = cueTrackerRef.current.next(snap);
    if (cueAction.type === "stop") {
      audioRef.current?.stopAll();
    } else if (cueAction.type === "play") {
      if (settings?.sound) {
        void audioRef.current?.play(cueAction.cue);
      } else {
        audioRef.current?.stopAll();
      }
    }

    if (snap.stage !== "breath") {
      lastPhaseRef.current = "";
      if (cueAction.type === "play" && cueAction.cue === "session_complete") {
        vibrate(6);
      }
      return;
    }

    if (snap.state === "running" && snap.phase !== lastPhaseRef.current) {
      lastPhaseRef.current = snap.phase;
      vibrate(snap.phase === "contract" ? 8 : 4);
    }
    const sec = snap.phase === "contract" ? plan.contract : plan.relax;
    document.documentElement.style.setProperty("--dur-breath", sec * 1000 + "ms");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap, plan]);

  function vibrate(ms: number) {
    if (settings?.haptics && navigator.vibrate) {
      try {
        navigator.vibrate(ms);
      } catch {
        /* ignore */
      }
    }
  }

  if (!snap) return null;
  const stage = snap.stage;
  const isPaused = snap.state === "paused";
  const copy = getPandaCopy(snap, plan.contract);
  const rootClass =
    "metronome is-open" +
    (stage === "breath" ? (snap.phase === "contract" ? " is-contract" : " is-relax") : "") +
    (isPaused ? " is-paused" : "");

  const todayDone = completedCountOfDay(store?.getDay(todayKey()) ?? null);
  const goal = settings?.dailyGoalGroups ?? 3;

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={rootClass}
      id="metronome"
      role="dialog"
      aria-modal="true"
      aria-label={`${plan.name} 训练节拍器`}
    >
      <div className="metronome-top">
        <div className="progress-text">
          {plan.name} · {formatPlanDuration(plan)}
        </div>
        {stage === "breath" && (
          <div className="progress-text">
            {snap.sets > 1 && (
              <>
                第 <span className="num">{snap.setIdx + 1}</span>/<span className="num">{snap.sets}</span> 组 ·{" "}
              </>
            )}
            <span className="num">{snap.startedReps}</span>
            <span className="sep">/</span>
            <span className="num">{snap.totalReps}</span> 次
          </div>
        )}
      </div>

      <div className="metronome-stage">
        {/* 小熊猫舞台全程保持挂载，确保 prep / breath / done 之间无缝阻尼过渡 */}
        <PandaStage
          snap={snap}
          contractSec={plan.contract}
          relaxSec={plan.relax}
          className={stage === "done" ? "is-done" : ""}
        />

        {stage === "prep" && (
          <div className="panda-readout">
            <div className="breath-phase" aria-live="polite">{copy.pillText}</div>
            <div className="prep-count-inline">{snap.prepN}</div>
            <div className="panda-cue">{copy.cueText}</div>
          </div>
        )}

        {stage === "breath" && (
          <div className="panda-readout">
            <div className="panda-readout-row">
              <div className="breath-phase" aria-live="polite">
                {copy.pillText}
              </div>
              <div className="breath-count">
                {isPaused ? "—" : snap.remaining}
                {!isPaused && <span className="breath-unit">秒</span>}
              </div>
            </div>
            <div className="panda-cue">{copy.cueText}</div>
          </div>
        )}

        {stage === "done" && (
          <div className="done">
            <h2 className="title">
              今天，<span className="em">提了</span>。
            </h2>
            <p className="sub">{snap.doneSub}</p>
            <div className="done-summary">
              今日进度：<strong>{todayDone} / {goal} 组</strong>
              {todayDone >= goal ? "（已达标）" : ""}
            </div>
          </div>
        )}
      </div>

      <div className="metronome-bottom">
        {stage === "prep" && (
          <button className="mbtn mbtn-ghost" id="metro-end" onClick={() => metro.endEarly()}>
            取消
          </button>
        )}
        {stage === "breath" && (
          <>
            <button
              className={"mbtn " + (isPaused ? "mbtn-primary" : "mbtn-soft")}
              id="metro-pause"
              onClick={() => {
                if (settings?.sound) audioRef.current?.unlock();
                metro.togglePause();
              }}
            >
              {isPaused ? "继续训练" : "暂停"}
            </button>
            <button className="mbtn mbtn-weak" id="metro-end" onClick={() => metro.endEarly()}>
              结束
            </button>
          </>
        )}
        {stage === "done" && (
          <>
            <button
              className="mbtn mbtn-ghost"
              onClick={() =>
                openShare({
                  type: "daily",
                  sessionReps: lastRepsRef.current || snap.totalReps,
                })
              }
            >
              分享这次
            </button>
            <button className="mbtn mbtn-primary" id="metro-close" onClick={() => metro.close(true)}>
              返回今日
            </button>
          </>
        )}
      </div>
    </div>
  );
}
