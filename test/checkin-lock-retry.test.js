// test/checkin-lock-retry.test.js - 一键签到锁超时回归（TDD 红灯用例）
//
// 事故（2026-12-03 10:00，9081 /web-accounts）：
//   一键签到 POST /api/admin/web-accounts/checkin-all 全程 500 internal_error，
//   单账号签到也随机 500。CDP 抓到真实异常：
//     route error: filelock: acquire timeout for data/web-accounts.json.lock
//     at accounts.patchInternal (src/accounts.js:252)
//     at doCheckin (src/admin/routes/accounts.js:230)
//     at Promise.all (index 0/1)
//   锁文件 pid 就是 9081 自己、age 高达 90s、stale=true 却拆不掉——长跑进程
//   内部锁状态漂移 + checkin-all 用 Promise.all 并发两个账号同时写同一份
//   web-accounts.json，200ms 死限内互相抢锁，全部抛错。
//
// 磁盘上并没有真死锁（shell 里 unlink 秒删、干净新进程同数据同代码 2/2 成功），
// 但**签到链路对这种瞬时锁超时毫无韧性**：一次 acquire 抛错就整个接口 500，
// 用户看到的就是「一键签到不好使了」。
//
// 不变量（先红灯，修完转绿）：
//   1. doCheckin 的 patchInternal 遇到 filelock acquire timeout 必须有限重试，
//      而不是把异常冒泡成 500；
//   2. 非锁错误不重试，照常抛出；
//   3. 一键签到两个账号并发写同一文件，也不能因个别锁超时整体失败。
const test = require('node:test');
const assert = require('node:assert/strict');

const ACCOUNT = { id: 7, name: '测试号', cookie: 'fake=cookie', checkin: {} };

let patchCalls = [];
let patchFailTimes = 0;
let appended = [];
let ledgerAppended = [];
let concurrentPatch = 0;
let maxConcurrentPatch = 0;

const LOCK_ERR = 'filelock: acquire timeout for /tmp/web-accounts.json.lock';
const lockTimeout = () => new Error(LOCK_ERR);

const fakeWeb = {
  agentFor: () => null,
  api: {
    loginBonusInfo: async () => ({
      ok: true,
      has_issued: true,
      total_times: 3,
      sign_in_days: ['2026-12-03'],
      month_points: 500,
    }),
    claimLoginBonus: async () => ({ ok: true }),
    quotaOverview: async () => ({
      ok: true, left: 600, total: 1000, used: 400, packages: [],
    }),
    userInfo: async () => ({ ok: true, nickname: '测试号', uid: 'u7' }),
  },
};

function patchInternalImpl(id, patch) {
  concurrentPatch += 1;
  maxConcurrentPatch = Math.max(maxConcurrentPatch, concurrentPatch);
  patchCalls.push({ id, patch });
  if (patchCalls.length <= patchFailTimes) {
    concurrentPatch -= 1;
    throw lockTimeout();
  }
  concurrentPatch -= 1;
  return { id, ...patch };
}

const fakeAccounts = {
  displayName: (a) => (a && a.name) || '测试号',
  load: () => ({
    accounts: [
      { ...ACCOUNT, id: 7, name: '测试号A', enabled: true },
      { ...ACCOUNT, id: 8, name: '测试号B', enabled: true },
    ],
  }),
  patchInternal: patchInternalImpl,
};

const fakeRecords = {
  pointsSnapshot: async () => ({ left: 600, total: 1000, used: 400, at: Date.now() }),
  pointsDelta: (before, after) => ({
    delta: null,
    before: before ? before.left : null,
    after: after ? after.left : null,
  }),
  append: (e) => { appended.push(e); },
  read: () => ({ rows: [] }),
};
const fakeLedger = { append: (e) => { ledgerAppended.push(e); } };
const fakeBalanceHist = { observe: () => {} };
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

const accountsRoutes = require('../src/admin/routes/accounts');
const { doCheckin } = accountsRoutes;
const checkinAll = accountsRoutes.routes.find((r) => r.path === '/checkin-all');

function reset(failTimes) {
  patchFailTimes = failTimes;
  patchCalls = [];
  appended = [];
  ledgerAppended = [];
  concurrentPatch = 0;
  maxConcurrentPatch = 0;
}

function okResult() {
  const res = {
    __code: 0,
    body: '',
    writeHead(code) { this.__code = code; },
    end(s) { this.body = s; },
  };
  return res;
}

test('doCheckin：patchInternal 前两次锁超时，第三次成功 → 不再冒泡 500', async () => {
  reset(2);
  const r = await doCheckin({ ...ACCOUNT, checkin: {} });
  assert.equal(r.ok, true, '签到最终必须成功');
  assert.equal(r.already, true, 'already 分支标记不变');
  assert.ok(patchCalls.length >= 3, `应至少重试到第三次，实际 ${patchCalls.length} 次`);
});

test('doCheckin：非锁错误照常抛出，不吞异常', async () => {
  reset(0);
  fakeAccounts.patchInternal = () => { throw new Error('disk full'); };
  await assert.rejects(
    () => doCheckin({ ...ACCOUNT, checkin: {} }),
    /disk full/,
    '非 filelock 错误不应被重试逻辑吞掉',
  );
  fakeAccounts.patchInternal = patchInternalImpl;
});

test('一键签到：两个账号并发写同一文件，也不能整体失败', async () => {
  reset(2);
  const res = okResult();
  await checkinAll.handler({ res });
  assert.equal(res.__code, 200, '一键签到必须返回 200');
  const body = JSON.parse(res.body);
  assert.equal(body.ok_count, 2, '两个账号都应签到成功');
  assert.equal(body.fail_count, 0, '不应有账号因锁超时失败');
});

test('一键签到：锁超时在重试上限内耗尽时，仍返回结构化失败而非整进程异常', async () => {
  reset(999);
  const res = okResult();
  await checkinAll.handler({ res });
  assert.equal(res.__code, 200, 'handler 本身不应抛出未捕获异常');
  const body = JSON.parse(res.body);
  assert.equal(body.ok_count + body.fail_count, 2, '结果必须覆盖全部账号');
});
