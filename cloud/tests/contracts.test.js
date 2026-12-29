"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const contractValidator = require("../../contracts/v1/validator");
const contractConstants = require("../../contracts/v1/constants.json");
const fixtures = require("../../contracts/v1/fixtures/all-actions.json");
const envelopeSchema = require("../../contracts/v1/envelope.schema.json");
const errorsSchema = require("../../contracts/v1/errors.schema.json");
const actionsSchema = require("../../contracts/v1/actions.schema.json");

const apiConstants = require("../functions/tilemoApi/src/constants");
const collectionsSchema = require("../schema/collections.json");
const securityRules = require("../schema/security-rules.json");
const configExample = require("../config.example.json");

test("契约常量、Schema 与云函数自包含常量完全一致", () => {
  assert.equal(contractConstants.protocolVersion, 1);
  assert.equal(contractConstants.storageNamespace, "tilemo:wx:v1");
  assert.equal(apiConstants.PROTOCOL_VERSION, contractConstants.protocolVersion);
  assert.equal(apiConstants.STORAGE_NAMESPACE, contractConstants.storageNamespace);

  assert.deepEqual(apiConstants.ACTIONS, contractConstants.actions);
  assert.deepEqual(Object.values(apiConstants.ERROR_CODES), contractConstants.errorCodes);
  assert.deepEqual(envelopeSchema.$defs.requestEnvelope.properties.action.enum, contractConstants.actions);
  assert.deepEqual(errorsSchema.$defs.errorCode.enum, contractConstants.errorCodes);
  assert.deepEqual(Object.keys(actionsSchema.actions), contractConstants.actions);

  // 内置方案 v1 校验表（10 / 12 / 15 / 8）
  assert.equal(contractConstants.plans["1"].plan_beginner.totalReps, 10);
  assert.equal(contractConstants.plans["1"].plan_steady.totalReps, 12);
  assert.equal(contractConstants.plans["1"].plan_advanced.totalReps, 15);
  assert.equal(contractConstants.plans["1"].plan_quick.totalReps, 8);
  assert.deepEqual(apiConstants.PLANS_V1, contractConstants.plans["1"]);
});

test("contracts/v1 全部 9 个动作的合成请求与响应样例均通过校验", () => {
  for (const action of contractConstants.actions) {
    const sample = fixtures.samples[action];
    assert.ok(sample, `缺少动作样例: ${action}`);

    const reqRes = contractValidator.validateRequestEnvelope(sample.request);
    assert.equal(reqRes.valid, true, `${action} 请求样例校验失败: ${reqRes.errors.join("; ")}`);

    const respRes = contractValidator.validateResponseEnvelope(sample.response, action);
    assert.equal(respRes.valid, true, `${action} 响应样例校验失败: ${respRes.errors.join("; ")}`);
  }

  for (const errSample of fixtures.errorSamples) {
    const errRes = contractValidator.validateResponseEnvelope(errSample);
    assert.equal(errRes.valid, true, `错误样例校验失败: ${errRes.errors.join("; ")}`);
  }
});

test("云数据库 6 个集合结构、安全规则与配置样板符合安全要求", () => {
  const expectedCollections = [
    "identities",
    "accounts",
    "preferences",
    "sessions",
    "daily_stats",
    "deletion_jobs"
  ];
  assert.deepEqual(Object.keys(collectionsSchema.collections), expectedCollections);
  assert.deepEqual(Object.keys(securityRules.rules), expectedCollections);

  // 全部集合必须禁止客户端直接读写
  for (const name of expectedCollections) {
    assert.equal(securityRules.rules[name].read, false, `${name} 必须禁止客户端直读`);
    assert.equal(securityRules.rules[name].write, false, `${name} 必须禁止客户端直写`);
  }

  // 配置样板检查：分页默认 30、上限 100，降级开关默认关闭，不含真实密钥
  assert.equal(configExample.storageNamespace, "tilemo:wx:v1");
  assert.equal(configExample.pagination.defaultLimit, 30);
  assert.equal(configExample.pagination.maxLimit, 100);
  assert.equal(configExample.degradation.writesDisabled, false);
  assert.equal(configExample.degradation.readsAndExportDisabled, false);
  assert.equal(configExample.degradation.writesDisabledEnvVar, "TILEMO_WRITES_DISABLED");
  assert.equal(configExample.degradation.readsAndExportDisabledEnvVar, "TILEMO_READS_AND_EXPORT_DISABLED");
  assert.ok(!JSON.stringify(configExample).includes("appsecret"), "配置样板不得含真实密钥");
});
