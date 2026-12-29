"use strict";

/**
 * 统一小程序与微信云开发校验编排入口（零外部依赖）。
 *
 * 用法：
 *   node tools/miniprogram-check/run-all.js --scope=miniprogram
 *   node tools/miniprogram-check/run-all.js --scope=all
 *
 * 说明：
 * - --scope=miniprogram：依次执行 smoke.js、probe.js、player-canvas.js、p2-cloud.js、p3-pages.js、cloud-store-privacy.js、cloud-e2e.js；
 * - --scope=all：在 miniprogram 基础上串联 P0+P1 既有契约与云函数测试脚本（check:contracts / test:contracts、
 *   check:cloud / test:cloud）；若前置套件缺失，明确报告 MISSING_PREREQ 并返回非零退出码，绝不误报成功。
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "../..");
const CHECK_DIR = __dirname;
const PKG_PATH = path.join(REPO_ROOT, "package.json");

function parseScope(argv) {
  const arg = argv.find((a) => a.startsWith("--scope="));
  if (!arg) return "miniprogram";
  const val = arg.split("=")[1];
  return val === "all" ? "all" : "miniprogram";
}

function readPackageScripts() {
  try {
    const raw = fs.readFileSync(PKG_PATH, "utf8");
    const pkg = JSON.parse(raw);
    return (pkg && pkg.scripts) || {};
  } catch (e) {
    return {};
  }
}

function countPassFailLines(output) {
  const lines = String(output || "").split(/\r?\n/);
  let passed = 0;
  let failed = 0;
  for (const line of lines) {
    if (/^PASS\s+/.test(line)) passed += 1;
    else if (/^FAIL\s+/.test(line)) failed += 1;
  }
  return { passed, failed, total: passed + failed };
}

function countTapResults(output) {
  const text = String(output || "");
  const passMatch = text.match(/^# pass\s+(\d+)/m);
  const failMatch = text.match(/^# fail\s+(\d+)/m);
  if (passMatch && failMatch) {
    const passed = Number(passMatch[1]);
    const failed = Number(failMatch[1]);
    return { passed, failed, total: passed + failed };
  }
  return { passed: 0, failed: 0, total: 0 };
}

function runNodeScript(name, filePath, args) {
  const startedAt = Date.now();
  const res = spawnSync(process.execPath, [filePath].concat(args || []), {
    cwd: REPO_ROOT,
    encoding: "utf8"
  });
  const stdout = res.stdout || "";
  const stderr = res.stderr || "";
  const durationMs = Date.now() - startedAt;
  const ok = res.status === 0;
  return { name, ok, status: res.status, stdout, stderr, durationMs };
}

function runPnpmScript(name, scriptName) {
  const startedAt = Date.now();
  const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
  const res = spawnSync(pnpmBin, ["run", scriptName], {
    cwd: REPO_ROOT,
    encoding: "utf8"
  });
  const stdout = res.stdout || "";
  const stderr = res.stderr || "";
  const durationMs = Date.now() - startedAt;
  const ok = res.status === 0;
  return { name, scriptName, ok, status: res.status, stdout, stderr, durationMs };
}

function main() {
  const scope = parseScope(process.argv.slice(2));
  const suiteSummaries = [];
  let e2eMetrics = {
    t01ToT13Total: 13,
    t01ToT13Covered: 0,
    t01ToT13Passed: 0,
    duplicateSubmitFailures: 0,
    idorFailures: 0
  };
  let missingPrereqCount = 0;

  // 1. 小程序标准子套件（含零修改的 player-canvas.js）
  const standardSuites = [
    { name: "smoke", file: "smoke.js" },
    { name: "probe", file: "probe.js" },
    { name: "player-canvas", file: "player-canvas.js" },
    { name: "audio-engine", file: "audio-engine.js" },
    { name: "p2-cloud", file: "p2-cloud.js" },
    { name: "p3-pages", file: "p3-pages.js" },
    { name: "cloud-store-privacy", file: "cloud-store-privacy.js" },
    { name: "tab-render-gate", file: "tab-render-gate.js" }
  ];

  for (const suite of standardSuites) {
    const fullPath = path.join(CHECK_DIR, suite.file);
    if (!fs.existsSync(fullPath)) {
      missingPrereqCount += 1;
      suiteSummaries.push({
        name: suite.name,
        status: "MISSING_PREREQ",
        passed: 0,
        failed: 1,
        total: 1,
        durationMs: 0,
        note: `缺少测试脚本 ${suite.file}`
      });
      continue;
    }
    console.log(`\n--- [${suite.name}] ${suite.file} ---`);
    const run = runNodeScript(suite.name, fullPath);
    if (run.stdout) process.stdout.write(run.stdout);
    if (run.stderr) process.stderr.write(run.stderr);
    const counts = countPassFailLines(run.stdout);
    const passed = counts.total > 0 ? counts.passed : run.ok ? 1 : 0;
    const failed = counts.total > 0 ? counts.failed : run.ok ? 0 : 1;
    suiteSummaries.push({
      name: suite.name,
      status: run.ok && failed === 0 ? "PASS" : "FAIL",
      passed,
      failed,
      total: passed + failed,
      durationMs: run.durationMs
    });
  }

  // 2. T01–T13 端到端合成测试套件（结构化 JSON 输出）
  const e2ePath = path.join(CHECK_DIR, "cloud-e2e.js");
  console.log("\n--- [cloud-e2e] cloud-e2e.js (T01–T13) ---");
  const e2eRun = runNodeScript("cloud-e2e", e2ePath, ["--json"]);
  if (e2eRun.stderr) process.stderr.write(e2eRun.stderr);
  try {
    const parsed = JSON.parse(e2eRun.stdout);
    e2eMetrics = {
      t01ToT13Total: parsed.t01ToT13Total || 13,
      t01ToT13Covered: parsed.t01ToT13Covered || 0,
      t01ToT13Passed: parsed.t01ToT13Passed || 0,
      duplicateSubmitFailures: parsed.duplicateSubmitFailures || 0,
      idorFailures: parsed.idorFailures || 0
    };
    for (const sc of parsed.scenarios || []) {
      if (sc.status === "PASS") {
        console.log(`PASS ${sc.id} ${sc.title} (${sc.durationMs}ms)`);
      } else {
        console.log(`FAIL ${sc.id} ${sc.title} -> ${sc.error}`);
      }
    }
    suiteSummaries.push({
      name: "cloud-e2e",
      status: e2eRun.ok && parsed.failed === 0 ? "PASS" : "FAIL",
      passed: parsed.passed || 0,
      failed: parsed.failed || 0,
      total: parsed.total || 0,
      durationMs: e2eRun.durationMs
    });
  } catch (e) {
    if (e2eRun.stdout) process.stdout.write(e2eRun.stdout);
    suiteSummaries.push({
      name: "cloud-e2e",
      status: "FAIL",
      passed: 0,
      failed: 1,
      total: 1,
      durationMs: e2eRun.durationMs,
      note: "无法解析 cloud-e2e.js JSON 输出: " + e.message
    });
  }

  // 3. --scope=all 时串联 P0+P1 既有契约与云函数测试脚本
  if (scope === "all") {
    const scripts = readPackageScripts();
    const externalSuites = [
      {
        name: "contracts",
        candidateScripts: ["check:contracts", "test:contracts"],
        requiredPath: path.join(REPO_ROOT, "cloud/tests/contracts.test.js"),
        missingHint: "前置 P0+P1 契约套件（check:contracts / test:contracts 或 cloud/tests/contracts.test.js）尚未就绪"
      },
      {
        name: "cloud",
        candidateScripts: ["check:cloud", "test:cloud"],
        requiredPath: path.join(REPO_ROOT, "cloud/tests"),
        missingHint: "前置 P0+P1 云函数测试套件（check:cloud / test:cloud 或 cloud/tests/）尚未就绪"
      }
    ];

    for (const ext of externalSuites) {
      const scriptName = ext.candidateScripts.find((s) => typeof scripts[s] === "string" && scripts[s].trim());
      const pathExists = fs.existsSync(ext.requiredPath);
      if (!scriptName || !pathExists) {
        missingPrereqCount += 1;
        console.log(`\n--- [${ext.name}] MISSING_PREREQ ---`);
        console.log(`MISSING_PREREQ ${ext.missingHint}`);
        suiteSummaries.push({
          name: ext.name,
          status: "MISSING_PREREQ",
          passed: 0,
          failed: 1,
          total: 1,
          durationMs: 0,
          note: ext.missingHint
        });
        continue;
      }

      console.log(`\n--- [${ext.name}] pnpm run ${scriptName} ---`);
      const run = runPnpmScript(ext.name, scriptName);
      if (run.stdout) process.stdout.write(run.stdout);
      if (run.stderr) process.stderr.write(run.stderr);
      const counts = countTapResults(run.stdout);
      const passed = counts.total > 0 ? counts.passed : run.ok ? 1 : 0;
      const failed = counts.total > 0 ? counts.failed : run.ok ? 0 : 1;
      suiteSummaries.push({
        name: ext.name,
        status: run.ok && failed === 0 ? "PASS" : "FAIL",
        passed,
        failed,
        total: passed + failed,
        durationMs: run.durationMs
      });
    }
  }

  // 4. 聚合报告
  const totalPassed = suiteSummaries.reduce((acc, s) => acc + s.passed, 0);
  const totalFailed = suiteSummaries.reduce((acc, s) => acc + s.failed, 0);
  const totalCases = totalPassed + totalFailed;
  const overallPassRate = totalCases > 0 ? Number(((totalPassed / totalCases) * 100).toFixed(2)) : 0;
  const hasFailure = suiteSummaries.some((s) => s.status !== "PASS");

  console.log("\n============================================================");
  console.log(`Tilemo Miniprogram Verification Summary (scope=${scope})`);
  console.log("============================================================");
  for (const s of suiteSummaries) {
    const suffix = s.note ? ` — ${s.note}` : "";
    console.log(
      `  [${s.status}] ${s.name.padEnd(15)} ${String(s.passed).padStart(2)}/${String(s.total).padEnd(2)} (${s.durationMs}ms)${suffix}`
    );
  }
  console.log("------------------------------------------------------------");
  console.log(
    `  T01–T13 Coverage            : ${e2eMetrics.t01ToT13Covered}/${e2eMetrics.t01ToT13Total} (PASS: ${e2eMetrics.t01ToT13Passed})`
  );
  console.log(`  Duplicate Submit Failures   : ${e2eMetrics.duplicateSubmitFailures}`);
  console.log(`  Cross-Account IDOR Failures : ${e2eMetrics.idorFailures}`);
  console.log(`  Missing Prerequisite Suites : ${missingPrereqCount}`);
  console.log(`  Overall Pass Rate           : ${totalPassed}/${totalCases} (${overallPassRate}%)`);
  console.log("============================================================");

  process.exit(hasFailure ? 1 : 0);
}

main();
