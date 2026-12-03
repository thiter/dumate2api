'use strict';

// 2026-12-03：上游把成长计划（tasks / draw/status / task/complete）迁到
// dumate.baidu.com，老域 www.dumate.cn 对这些路径统一回 403 {"error":"forbidden"}。
// 单元测试只锁常量（不依赖网络）；真机接口连通性由 test/verify-dumate-web-base.js 验证。
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const WEB = path.resolve(__dirname, '..', 'src', 'dumate-web.js');

function baseFrom(env) {
  return execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(require(${JSON.stringify(WEB)}).BASE)`],
    { env: { ...process.env, ...env }, encoding: 'utf8' },
  ).trim();
}

test('默认网页域名指向 dumate.baidu.com（成长计划接口仍可用）', () => {
  assert.equal(baseFrom({ DUMATE_WEB_BASE: '' }), 'https://dumate.baidu.com');
});

test('DUMATE_WEB_BASE 仍可覆盖默认域名', () => {
  assert.equal(baseFrom({ DUMATE_WEB_BASE: 'https://example.test' }), 'https://example.test');
});
