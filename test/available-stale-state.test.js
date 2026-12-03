// test/available-stale-state.test.js
// 回归测试：9080 网关「进程内冷却态 vs 磁盘已解冻」自锁 bug（2026-11-30）
//
// 事故复盘：
//   判据 fallback-web.available() → web-pool.snapshot() → pool.status() 只读
//   进程内存。一旦某账号在 9080 内存里被标记 cooling/disabled，判据立刻 false，
//   入口 503 拦掉所有请求；请求不进池层就没有 noteSuccess，进程再也没有机会
//   把磁盘上管理端已做的 revive 同步进来 —— 永久自锁，只能靠重启打破。
//
// 本测试用两个 createPool 实例模拟「网关进程」与「管理端进程」共读同一状态文件：
//   - gateway：内存里是旧冷却态（模拟长期未刷新的 9080）
//   - admin：在磁盘上写了解冻（revive，rev 递增）
// 断言：判据在判定前必须把磁盘状态同步进内存，否则会误判 unavailable。
//
// 零依赖、零网络、不触碰真实 data/。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir } = require('./helpers/tmpdir');

const { createPool } = require('../src/pool');

function newStateFile() {
  return path.join(tmpDir('dumate-stale-available'), 'pool-state.json');
}

// ---------------------------------------------------------------------------
// 单元层：判据依赖的状态同步函数（修复后新增）
// ---------------------------------------------------------------------------

test('pool.reloadIfChanged 能吸纳另一个进程写的 revive', () => {
  const file = newStateFile();
  // 管理端进程：先冻结，再解冻（两次运维写盘，rev 递增）
  const admin = createPool({ file, flushMs: 0 });
  admin.freeze(1, 60 * 60 * 1000, '人工冻结');
  assert.equal(admin.status(1).cooling, true);

  // 网关进程：先加载冻结态到内存
  const gateway = createPool({ file, flushMs: 0 });
  gateway.reloadIfChanged();
  assert.equal(gateway.status(1).cooling, true, '前置：网关内存里是旧冷却态');

  // 管理端在磁盘上 revive；网关进程此时不知情
  admin.revive(1);
  assert.equal(admin.status(1).cooling, false, '管理端内存已解冻');

  // 网关不主动 reload 时，仍旧停留在旧冷却态 —— 这就是 bug 的现场
  assert.equal(gateway.status(1).cooling, true, '未同步前网关仍是旧冷却态');

  // 判据在判定前调用同步后，应吸纳磁盘的 revive
  gateway.reloadIfChanged();
  assert.equal(gateway.status(1).cooling, false, '同步磁盘后网关应看到解冻');
});

test('磁盘无变更时同步是无操作，不冲掉本进程未落盘的热状态', () => {
  const file = newStateFile();
  // 运维写盘建立基线文件，网关进程加载成健康态
  const admin = createPool({ file, flushMs: 0 });
  admin.freeze(3, 1000, 'seed');
  const gw = createPool({ file, flushMs: 0 });
  gw.reloadIfChanged();
  const mtimeBefore = fs.statSync(file).mtimeMs;

  // 本进程内一次上游失败：noteError 只写内存 + 置脏，不落盘
  gw.noteError(3, { kind: 'hard', message: '模拟刚刚失败', durationMs: 60 * 60 * 1000 });
  assert.equal(gw.status(3).cooling, true, '前置：热路径刚让账号冷却');

  // 判据同步：磁盘没被别的进程改过 → 应无操作，保留内存冷却态
  const changed = gw.reloadIfChanged();
  assert.equal(changed, false, 'mtime 未变时 reloadIfChanged 应返回 false');
  assert.equal(gw.status(3).cooling, true, '不能冲掉本进程刚写入的未落盘冷却态');
  assert.equal(fs.statSync(file).mtimeMs, mtimeBefore, '同步不应触发写盘');
});

test('reloadIfChanged 保留在途帽，避免误清运行中请求', () => {
  const file = newStateFile();
  const admin = createPool({ file, flushMs: 0 });
  admin.freeze(2, 60 * 60 * 1000, '人工冻结');

  const gateway = createPool({ file, flushMs: 0 });
  gateway.reloadIfChanged();
  assert.equal(gateway.acquire(2), true);
  assert.equal(gateway.acquire(2), true);
  assert.equal(gateway.status(2).in_flight, 2);

  admin.revive(2);
  gateway.reloadIfChanged();
  assert.equal(gateway.status(2).in_flight, 2, '同步磁盘不能清掉本进程在途请求');
});

// ---------------------------------------------------------------------------
// 集成层：判据 available() 判定前必须触发同步（红灯光标）
// ---------------------------------------------------------------------------

test('available() 在判定前同步磁盘，磁盘已解冻时返回 true', async () => {
  const file = newStateFile();

  // 用隔离的 DATA_DIR + POOL_STATE 起一个子进程，避免污染测试进程里的单例
  // 预置状态文件：账号 1 冷却；同时造一个 enabled 账号
  const admin = createPool({ file, flushMs: 0 });
  admin.freeze(1, 60 * 60 * 1000, '上游失败');
  const dir = path.dirname(file);
  fs.writeFileSync(path.join(dir, 'web-accounts.json'), JSON.stringify({
    accounts: [{ id: 1, name: 'RoseyIce', enabled: true, cookie: 'x' }],
  }));

  // 子进程里：先只读旧内存判一次（false），管理端 revive 后再判一次（应为 true）
  const script2 = `
    (async () => {
      const poolMod = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'pool'))});
      const file = ${JSON.stringify(file)};
      const webPool = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'web-pool'))});
      const admin = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'pool'))}).createPool({ file, flushMs: 0 });
      // 让网关单例读盘加载旧冷却态
      poolMod.pool.reloadIfChanged();
      const fb = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'fallback-web'))});
      const before = fb.available();
      // 管理端在磁盘解冻
      admin.revive(1);
      // 判据必须在此刻同步磁盘 —— 修复前不同步，会拿到旧冷却态
      const after = fb.available();
      process.stdout.write(JSON.stringify({ before, after }));
      poolMod.pool.close();
    })().catch(e => { process.stderr.write(String(e && e.stack || e)); process.exit(1); });
  `;

  const { spawnSync } = require('node:child_process');
  const r = spawnSync(process.execPath, ['-e', script2], {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    env: {
      ...process.env,
      DUMATE_POOL_STATE: file,
      DUMATE_ADMIN_DATA: dir,
      DUMATE_WEB_FALLBACK: '1',
    },
  });
  assert.equal(r.status, 0, `子进程失败: ${r.stderr}`);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.before, false, '前置：网关内存冷却时判据应为 false');
  assert.equal(out.after, true, '磁盘已 revive，判据判定前同步后应返回 true（否则永久自锁）');
});
