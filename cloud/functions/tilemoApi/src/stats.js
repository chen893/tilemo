"use strict";

/**
 * 权威日期与连续天数统计计算模块（纯函数）。
 * 规则：
 * 1. dayKey 由 endedAtMs + offsetMin * 60000 按 UTC 年月日得出。
 * 2. 当日 completedCount >= goalGroups 才算达标。
 * 3. 当前连续天数：若今天达标则从今天倒数，否则从昨天倒数，遇未达标日停止。
 * 4. 最长连续天数：按全部达标日期升序遍历，支持跨月及晚到补交补齐中间缺口。
 */

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

function dayKeyFromMs(utcMs, offsetMin) {
  const shifted = new Date(utcMs + offsetMin * 60000);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

function parseDayKeyToUtcDayNumber(dayKey) {
  const [y, m, d] = dayKey.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function dayKeyFromUtcDayNumber(dayNum) {
  const dt = new Date(dayNum * 86400000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function computeStreaksFromSortedDays(sortedDays, todayNum) {
  const yesterdayNum = todayNum - 1;
  let longest = 0;
  let run = 0;
  let prev = null;
  let runEndingAtToday = 0;
  let runEndingAtYesterday = 0;

  for (const dayNum of sortedDays) {
    if (prev !== null && dayNum === prev + 1) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longest) longest = run;
    if (dayNum === todayNum) runEndingAtToday = run;
    else if (dayNum === yesterdayNum) runEndingAtYesterday = run;
    prev = dayNum;
  }

  return {
    current: runEndingAtToday > 0 ? runEndingAtToday : runEndingAtYesterday,
    longest
  };
}

function computeStreaks(dailyStatsList, todayKey) {
  const todayNum = parseDayKeyToUtcDayNumber(todayKey);
  const yesterdayNum = todayNum - 1;

  let longest = 0;
  let run = 0;
  let prev = null;
  let runEndingAtToday = 0;
  let runEndingAtYesterday = 0;
  let outOfOrder = false;

  for (const stat of dailyStatsList || []) {
    if (!stat || typeof stat.dayKey !== "string") continue;
    if (!(stat.goalGroups > 0 && stat.completedCount >= stat.goalGroups)) continue;

    const dayNum = parseDayKeyToUtcDayNumber(stat.dayKey);
    if (prev !== null) {
      if (dayNum === prev) {
        continue;
      }
      if (dayNum < prev) {
        outOfOrder = true;
        break;
      }
      run = dayNum === prev + 1 ? run + 1 : 1;
    } else {
      run = 1;
    }

    if (run > longest) longest = run;
    if (dayNum === todayNum) runEndingAtToday = run;
    else if (dayNum === yesterdayNum) runEndingAtYesterday = run;
    prev = dayNum;
  }

  if (!outOfOrder) {
    return {
      current: runEndingAtToday > 0 ? runEndingAtToday : runEndingAtYesterday,
      longest
    };
  }

  const metDayNumbers = new Set();
  for (const stat of dailyStatsList || []) {
    if (!stat || typeof stat.dayKey !== "string") continue;
    if (stat.goalGroups > 0 && stat.completedCount >= stat.goalGroups) {
      metDayNumbers.add(parseDayKeyToUtcDayNumber(stat.dayKey));
    }
  }
  const sortedDays = Array.from(metDayNumbers).sort((a, b) => a - b);
  return computeStreaksFromSortedDays(sortedDays, todayNum);
}

function buildAccountSummary(dailyStatsList, todayKey, defaultGoalGroups) {
  let todayStat = null;
  let totalDays = 0;
  let completedSessions = 0;
  let partialSessions = 0;
  let metDays = 0;

  for (const stat of dailyStatsList || []) {
    if (!stat) continue;
    if (stat.dayKey === todayKey) {
      todayStat = stat;
    }
    const c = stat.completedCount || 0;
    const p = stat.partialCount || 0;
    if (c > 0 || p > 0) totalDays += 1;
    completedSessions += c;
    partialSessions += p;
    if (stat.goalGroups > 0 && c >= stat.goalGroups) {
      metDays += 1;
    }
  }

  const today = todayStat
    ? {
        dayKey: todayStat.dayKey,
        goalGroups: todayStat.goalGroups,
        completedCount: todayStat.completedCount,
        partialCount: todayStat.partialCount,
        revision: todayStat.revision
      }
    : {
        dayKey: todayKey,
        goalGroups: defaultGoalGroups,
        completedCount: 0,
        partialCount: 0
      };

  return {
    today,
    streak: computeStreaks(dailyStatsList, todayKey),
    totals: {
      totalDays,
      completedSessions,
      partialSessions,
      metDays
    }
  };
}

module.exports = {
  dayKeyFromMs,
  parseDayKeyToUtcDayNumber,
  dayKeyFromUtcDayNumber,
  computeStreaks,
  buildAccountSummary
};
