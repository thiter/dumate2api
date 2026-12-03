// test/checkin-balance-refresh.test.js - 签到后余额刷新回归（TDD 红灯用例）
//
// Bug：doCheckin 走 already / claimed 两条成功分支时，都会用 pointsSnapshot
// 取一次上游实时余额（存进 account._pointsBefore 或 pd.after），但**从不把它
// 写回 account.points**。列表页 GET /web-accounts 只读磁盘缓存的 points，
// 于是一键签到后 checkin 显示「今日已签」，积分余额却停在昨天甚至更早——
// 用户看到的就是「签到成功了但余额不对」。
//
// 这里把 doCheckin 依赖的网络与记账模块全部 stub 掉，只验证一条不变量：
//   签到成功后，patchInternal 必须带上 points{left,total,used} 与 points_at。
// 两个分支（already / claimed）各一个用例，先红灯，再修实现转绿。
const test = require('node:test');
const assert = require('node:assert/strict');

// ---- stub 依赖（在 require 被测模块之前写入 require.cache）----
const ACCOUNT = { id: 7, name: '测试号', cookie: 'fake=cookie', checkin: {} };
let patched = [];
let appended = [];
let ledgerAppended = [];
let observed = [];
let scenario = 'claimed';

const fakeWeb = {
  agentFor: () => null,
  api: {
    // 签到前快照：left=100；签到后快照：left=600（+500 登录奖励）
    loginBonusInfo: async () => ({
      ok: true,
      has_issued: scenario === 'already',
      total_times: 3,
      sign_in_days: ['2026-11-25'],
      month_points: 500,
    }),
    claimLoginBonus: async () => ({ ok: true }),
    quotaOverview: async () => ({
      ok: true, left: 600, total: 1000, used: 400, packages: [],
      // already 分支的 recordAutoGrant 要找当天 login_bonus 包
    }),
    userInfo: async () => ({ ok: true, nickname: '测试号', uid: 'u7' }),
  },
};
const fakeAccounts = {
  displayName: (a) => (a && a.name) || '测试号',
  patchInternal: (id, patch) => { patched.push({ id, patch }); },
};
const fakeRecords = {
  // 用调用计数区分「签到前」与「签到后」两次快照
  pointsSnapshot: (() => {
    let n = 0;
    return async () => {
      n += 1;
      return n <= 1
        ? { left: 100, total: 500, used: 400, at: Date.now() }
        : { left: 600, total: 1000, used: 400, at: Date.now() };
    };
  })(),
  pointsDelta: (before, after) => {
    const b = before ? before.left : null;
    const a = after ? after.left : null;
    const d = b === null || a === null ? null : Math.round((a - b) * 100) / 100;
    return { delta: d, before: b, after: a };
  },
  append: (e) => { appended.push(e); },
  read: () => ({ rows: [] }),
};
const fakeLedger = { append: (e) => { ledgerAppended.push(e); } };
const fakeBalanceHist = { observe: (e) => { observed.push(e); } };
const fakeAuth = { audit: () => {} };

function stub(modPath, exports) {
  const p = require.resolve(modPath);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('../src/dumate-web', fakeWeb);
stub('../src/accounts', fakeAccounts);
stub('../src/records', fakeRecords);
stub('../src/checkin-ledger', fakeLedger);
stub('../src/balance-hist', fakeBalanceHist);
stub('../src/admin/auth', fakeAuth);

const { doCheckin } = require('../src/admin/routes/accounts');

function reset(scenarioName) {
  scenario = scenarioName;
  patched = [];
  appended = [];
  ledgerAppended = [];
  observed = [];
  // claimed：签到前 100 → 签到后 600；already：没有发放动作，单次查询就是当前余额 600
  const seq = scenarioName === 'already'
    ? [{ left: 600, total: 1000, used: 400 }]
    : [{ left: 100, total: 500, used: 400 }, { left: 600, total: 1000, used: 400 }];
  let n = 0;
  fakeRecords.pointsSnapshot = async () => {
    const v = seq[Math.min(n, seq.length - 1)];
    n += 1;
    return { ...v, at: Date.now() };
  };
}

function assertPointsPatched(label) {
  const pointPatch = patched.find((p) => p.patch && p.patch.points);
  assert.ok(pointPatch, `${label}: patchInternal 必须回写 points`);
  const pts = pointPatch.patch.points;
  assert.ok(Number.isFinite(pts.left), `${label}: points.left 必须是有限数值`);
  assert.ok(Number.isFinite(pts.total), `${label}: points.total 必须是有限数值`);
  assert.ok(Number.isFinite(pts.used), `${label}: points.used 必须是有限数值`);
  assert.equal(pts.left, 600, `${label}: points.left 必须是上游实时余额 600（签到后）`);
  assert.equal(pts.total, 1000, `${label}: points.total 必须是上游实时总量 1000`);
  assert.ok(Number.isFinite(pointPatch.patch.points_at), `${label}: 必须刷新 points_at`);
}

test('claimed 分支：签到成功后把上游实时余额回写 account.points', async () => {
  reset('claimed');
  const acc = { ...ACCOUNT, checkin: {} };
  const r = await doCheckin(acc);
  assert.equal(r.ok, true, '签到应成功');
  assertPointsPatched('claimed');
});

test('already 分支：今日已签也把当前余额回写 account.points', async () => {
  reset('already');
  const acc = { ...ACCOUNT, checkin: {} };
  const r = await doCheckin(acc);
  assert.equal(r.ok, true, '已签到分支也应返回 ok');
  assert.equal(r.already, true, '应标记为 already');
  assertPointsPatched('already');
});
