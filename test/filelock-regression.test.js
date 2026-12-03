// test/filelock-regression.test.js - 「网关假死」根因回归测试（2026-11-23）
//
// 背景：三个进程（9080 网关 / 9081 管理端 / 9084 网页网关）共享 data/*.json，
// filelock.acquire 原用 10s 死限 + Atomics.wait 同步阻塞主线程。同进程对同一
// 目标嵌套 withLock 时，acquire 会去等「自己手里的锁」，Atomics.wait 阻塞事件
// 循环直到 10s 死限——期间 /health 与所有 agent 请求全部超时，表现为反复假死。
//
// 本文件用 TDD 锁定三条不变量：
//   1. 同进程嵌套锁瞬时完成（重入放行，绝不自锁）
//   2. 抢锁死限受控（单进程等他进程锁时，事件循环阻塞不超过一个上限）
//   3. 关键语义不回退（互斥/释放/孤儿回收在重入改造后仍成立）
//
// 这些测试对「修复前」代码必须是红的（见验证记录），对当前代码全绿。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const filelock = require('../src/filelock');

// 用系统临时目录，绝不污染项目 data/（正在被三个服务使用）
const os = require('os');
const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'fl-reg-'));
function target(name) { return path.join(TMPROOT, `${name}-${process.pid}.json`); }

process.on('exit', () => {
  try { for (const f of fs.readdirSync(TMPROOT)) fs.unlinkSync(path.join(TMPROOT, f)); fs.rmdirSync(TMPROOT); } catch (_) { /* ignore */ }
});

// ---------- 不变量 1：同进程嵌套锁不死锁 ----------

test('重入：同进程嵌套 withLock 同一目标瞬时完成，不自锁', () => {
  const t = target('reentrant');
  const t0 = Date.now();
  filelock.withLock(t, () => {
    filelock.withLock(t, () => { fs.appendFileSync(t, 'a\n'); });
    filelock.withLock(t, () => { fs.appendFileSync(t, 'b\n'); });
  });
  const elapsed = Date.now() - t0;
  // 修复前：内层 acquire 等自己手里的锁 → 10s 死限才超时。修复后应 < 200ms。
  assert.ok(elapsed < 500, `嵌套锁应瞬时完成，实际 ${elapsed}ms（疑似退化为自锁等待）`);
  assert.equal(fs.readFileSync(t, 'utf8'), 'a\nb\n');
  assert.ok(!fs.existsSync(`${t}.lock`), '退出后锁必须释放');
});

test('重入：三层嵌套计数正确，需三层全退出才真正解锁', () => {
  const t = target('reentrant3');
  filelock.withLock(t, () => {
    filelock.withLock(t, () => {
      filelock.withLock(t, () => {
        assert.ok(fs.existsSync(`${t}.lock`), '最内层持锁期间锁文件应在');
      });
      // 内层退出一层，计数未清零，锁仍应存在（不会提前解锁）
      assert.ok(fs.existsSync(`${t}.lock`), '部分退出后锁仍应持有');
    });
  });
  assert.ok(!fs.existsSync(`${t}.lock`), '全部退出后锁才释放');
});

test('重入：内层抛错被外层吞掉后，外层临界区继续、锁最终释放', () => {
  const t = target('reent-err');
  filelock.withLock(t, () => {
    try {
      filelock.withLock(t, () => { throw new Error('inner'); });
    } catch (_) { /* 外层吞掉内层错误，继续自己的临界区 */ }
    fs.appendFileSync(t, 'outer ran\n');
  });
  assert.equal(fs.readFileSync(t, 'utf8'), 'outer ran\n');
  assert.ok(!fs.existsSync(`${t}.lock`), '异常路径后锁必须释放');
});

test('重入：嵌套中抛错穿透时，release 计数归零、锁释放', () => {
  const t = target('reent-throw');
  assert.throws(() => {
    filelock.withLock(t, () => {
      filelock.withLock(t, () => { throw new Error('boom'); });
    });
  }, /boom/);
  assert.ok(!fs.existsSync(`${t}.lock`), '抛错穿透后锁必须释放（held 表已清空）');
  // 再拿一次锁必须成功（若上次 release 没清 held 计数，这里会误判为重入放行）
  filelock.withLock(t, () => { assert.ok(fs.existsSync(`${t}.lock`)); });
});

// ---------- 不变量 2：抢锁死限受控（事件循环阻塞上限） ----------

test('死限：他进程持新鲜锁时，单进程 acquire 在受控时间内快速失败', () => {
  const t = target('deadline');
  // 伪造一个活着的别的进程持锁，且锁新鲜（避免被 stealIfStale 拆掉）
  fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  const t0 = Date.now();
  assert.throws(() => filelock.acquire(t, Date.now() + 120), /timeout/);
  const elapsed = Date.now() - t0;
  fs.unlinkSync(`${t}.lock`);
  // 120ms 死限下不应显著超出（验证 Atomics.wait 循环不会失控）
  assert.ok(elapsed < 600, `抢锁阻塞 ${elapsed}ms，超出受控范围`);
});

test('死限：默认 WAIT_MS 是短窗口（源码级断言，防回退到 10s）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'filelock.js'), 'utf8');
  const m = src.match(/const\s+WAIT_MS\s*=\s*(\d+)/);
  assert.ok(m, '应能解析出 WAIT_MS 常量');
  const ms = Number(m[1]);
  assert.ok(ms > 0 && ms <= 500, `WAIT_MS=${ms} 已回退到长死限，事件循环会被长时间阻塞`);
});

// ---------- 不变量 3：核心语义在重入改造后不回退 ----------

test('互斥：本进程未持锁时，同目标已有新鲜锁 → 超时不拆锁', () => {
  const t = target('mutex-fresh');
  fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  assert.throws(() => filelock.acquire(t, Date.now() + 60), /timeout/);
  assert.ok(fs.existsSync(`${t}.lock`), '新鲜活跃锁不应被拆');
  fs.unlinkSync(`${t}.lock`);
});

test('孤儿回收：持锁进程已死 → 后来者拆锁成功', () => {
  const t = target('orphan');
  const child = spawnSync(process.execPath, ['-e', ''], { timeout: 5000 });
  assert.ok(child.pid > 0);
  fs.writeFileSync(`${t}.lock`, JSON.stringify({ pid: child.pid, ts: Date.now() }));
  filelock.withLock(t, () => { /* 拿到拆锁后的锁 */ });
  assert.ok(!fs.existsSync(`${t}.lock`));
});

test('release 幂等：无锁时重复调用不抛', () => {
  const t = target('idem');
  filelock.release(t);
  filelock.release(t);
});

// ---------- 不变量 4：日志 append 在锁竞争下降级，绝不拖垮主请求 ----------

test('jsonl.append：拿不到锁时快速降级不抛、不误删他人锁', () => {
  const jsonl = require('../src/jsonl');
  const f = target('append-lock');
  // 伪造他进程持新鲜锁，逼 append 走超时降级路径
  fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  const t0 = Date.now();
  let threw = false;
  try { jsonl.append(f, '{"x":1}\n'); } catch (_) { threw = true; }
  const elapsed = Date.now() - t0;
  assert.equal(threw, false, 'append 必须吞掉锁错误，绝不影响主请求');
  assert.ok(elapsed < 400, `append 降级应快速(${elapsed}ms)，80ms 死限不该拖成秒级`);
  assert.ok(fs.existsSync(`${f}.lock`), '降级时不能删掉他进程持有的锁');
  fs.unlinkSync(`${f}.lock`);
});

test('jsonl.append：正常情况照常写入（降级逻辑不影响成功路径）', () => {
  const jsonl = require('../src/jsonl');
  const f = target('append-ok');
  jsonl.append(f, '{"n":1}\n');
  jsonl.append(f, '{"n":2}\n');
  assert.equal(fs.readFileSync(f, 'utf8'), '{"n":1}\n{"n":2}\n');
});
