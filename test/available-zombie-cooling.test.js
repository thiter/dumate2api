// test/available-zombie-cooling.test.js
// 回归测试：9080 判据「内存僵尸冷却 + 磁盘健康 + mtime 不变」自锁（2026-12-02）
//
// 上次（2026-11-30）的补丁只处理了「磁盘被别的进程改动、mtime 变了」的场景：
// available() → syncState() → reloadIfChanged() 按 mtime 判断，无变化就跳过。
// 但这次的故障是反过来的：
//   1. 9080 进程内 noteError 把账号设成冷却（只写内存 + 置 dirty，等 5s flusher 落盘）
//   2. pool-state.json.lock 卡住（pid 是 9080 自己、age 39min），写盘一直失败
//   3. 磁盘 mtime 停在 14:42 没变 → reloadIfChanged 认为「无变化」直接跳过
//   4. 内存里的僵尸冷却永久保留 → available()=false → 入口 503 → 没有请求 →
//      没有 noteSuccess → dirty 永远清不掉 → 永久自锁，只能重启
//
// 根治：磁盘是权威、内存是缓存。判据快路径判定「不可用」时，强制读一次磁盘
// （忽略 mtime）再判；磁盘健康就放行，磁盘真禁用仍正确 false。
//
// 零依赖、零网络、不触碰真实 data/。用子进程 + 隔离 env 避免污染单例。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tmpDir } = require('./helpers/tmpdir');

const { createPool } = require('../src/pool');

function newFixture(name) {
  const dir = tmpDir(name);
  const file = path.join(dir, 'pool-state.json');
  return { dir, file };
}

// 在磁盘上建立健康基线（两个 enabled 账号、无冷却），并写 web-accounts.json
function seedHealthy(file, accounts) {
  const dir = path.dirname(file);
  const admin = createPool({ file, flushMs: 0 });
  for (const a of accounts) admin.noteSuccess(a.id);
  admin.flush(); // 同步落盘健康态
  admin.close();
  fs.writeFileSync(path.join(dir, 'web-accounts.json'), JSON.stringify({ accounts }));
  return fs.statSync(file).mtimeMs;
}

function runChild(file, dir, script) {
  const r = spawnSync(process.execPath, ['-e', script], {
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
  return JSON.parse(r.stdout.trim());
}

// ---------------------------------------------------------------------------
// 红灯 1：内存僵尸冷却 + 磁盘健康 + mtime 不变 → available() 必须自愈返回 true
// ---------------------------------------------------------------------------
test('内存未落盘冷却但磁盘健康时，available() 强制读盘后返回 true', () => {
  const { dir, file } = newFixture('dumate-zombie-cooling');
  const mtimeBefore = seedHealthy(file, [
    { id: 1, name: 'RoseyIce', enabled: true, cookie: 'x' },
  ]);

  const out = runChild(file, dir, `
    (() => {
      const fs = require('fs');
      const poolMod = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'pool'))});
      const pool = poolMod.pool;
      const fb = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'fallback-web'))});
      const file = ${JSON.stringify(file)};

      pool.reloadIfChanged();
      const before = fb.available();

      // 模拟上游失败：只在内存设长时间冷却，不落盘（flushMs=0，无 flusher）
      pool.noteError(1, { kind: 'hard', durationMs: 3600000, message: '模拟上游失败' });
      const cooledInMemory = pool.status(1).cooling;
      const mtimeAfterError = fs.statSync(file).mtimeMs;

      // 判据此刻必须自愈：磁盘是健康的，不能被内存僵尸冷却骗住
      const after = fb.available();

      process.stdout.write(JSON.stringify({ before, cooledInMemory, mtimeUnchanged: mtimeAfterError === ${mtimeBefore}, after }));
    })()
  `);

  assert.equal(out.before, true, '前置：磁盘健康时判据应为 true');
  assert.equal(out.cooledInMemory, true, '前置：noteError 让内存账号冷却');
  assert.equal(out.mtimeUnchanged, true, '前置：noteError 不写盘，磁盘 mtime 不变');
  assert.equal(out.after, true, '内存僵尸冷却不能骗过判据：强制读盘后应恢复 true（否则永久自锁）');
});

// ---------------------------------------------------------------------------
// 边界 2：磁盘真的禁用账号时，强制读盘后仍必须返回 false（不能误判可用）
// ---------------------------------------------------------------------------
test('磁盘账号真禁用时，强制读盘后 available() 仍为 false', () => {
  const { dir, file } = newFixture('dumate-zombie-disabled');
  seedHealthy(file, [{ id: 1, name: 'RoseyIce', enabled: true, cookie: 'x' }]);

  // 用户在 9081 关掉账号开关 = web-accounts.json 里 enabled=false（判据读的就是这个）
  const accFile = path.join(dir, 'web-accounts.json');
  const accDoc = JSON.parse(fs.readFileSync(accFile, 'utf8'));
  accDoc.accounts[0].enabled = false;
  fs.writeFileSync(accFile, JSON.stringify(accDoc));

  const out = runChild(file, dir, `
    (() => {
      const poolMod = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'pool'))});
      const pool = poolMod.pool;
      const fb = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'fallback-web'))});
      pool.reloadIfChanged();
      const available = fb.available();
      process.stdout.write(JSON.stringify({ available }));
    })()
  `);
  assert.equal(out.available, false, '磁盘真禁用时判据必须保持 false，不能因为自愈逻辑误放行');
});

// ---------------------------------------------------------------------------
// 边界 3：强制读盘保留在途帽（不能误清运行中的请求）
// ---------------------------------------------------------------------------
test('强制读盘保留在途帽，避免误清运行中请求', () => {
  const { dir, file } = newFixture('dumate-zombie-inflight');
  seedHealthy(file, [{ id: 1, name: 'RoseyIce', enabled: true, cookie: 'x' }]);

  const out = runChild(file, dir, `
    (() => {
      const poolMod = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'pool'))});
      const pool = poolMod.pool;
      pool.reloadIfChanged();
      pool.acquire(1);
      pool.acquire(1);
      const before = pool.status(1).in_flight;

      // 触发一次「不可用 → 强制读盘」路径（内存冷却后判据自愈）
      pool.noteError(1, { kind: 'hard', durationMs: 3600000, message: 'x' });
      require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'fallback-web'))}).available();
      const after = pool.status(1).in_flight;

      process.stdout.write(JSON.stringify({ before, after }));
    })()
  `);
  assert.equal(out.before, 2, '前置：两个在途请求');
  assert.equal(out.after, 2, '强制读盘不能清掉本进程在途请求');
});

// ---------------------------------------------------------------------------
// 边界 4：磁盘文件损坏/不存在时，判据回退到内存判断，不抛异常、不崩溃
// ---------------------------------------------------------------------------
test('磁盘不可用时不崩溃，回退到内存判断', () => {
  const { dir, file } = newFixture('dumate-zombie-corrupt');
  seedHealthy(file, [{ id: 1, name: 'RoseyIce', enabled: true, cookie: 'x' }]);

  const out = runChild(file, dir, `
    (() => {
      const fs = require('fs');
      const poolMod = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'pool'))});
      const pool = poolMod.pool;
      const fb = require(${JSON.stringify(path.resolve(__dirname, '..', 'src', 'fallback-web'))});
      pool.reloadIfChanged();
      // 破坏磁盘状态文件
      fs.writeFileSync(${JSON.stringify(file)}, '{broken json');
      const available = fb.available();
      process.stdout.write(JSON.stringify({ available }));
    })()
  `);
  assert.equal(typeof out.available, 'boolean', '磁盘损坏时判据仍应返回布尔值，不抛异常');
});
