// test/jsonl-lockfree.test.js - 日志写入去锁化回归测试（2026-11-24 事故）
//
// 事故：requests.jsonl 从 16:06 起停写 6 小时，管理端"今日请求"冻结在中位数。
// 根因：append-only 日志用跨进程文件锁；高并发抢锁时 stealIfStale 误拆+重建
//       形成活锁，且陈旧锁长期不被清 → 所有 append 在死限内失败 → 日志停写。
//
// 修复：append-only 日志的写入本质上不需要文件锁——O_APPEND + 单次 Buffer
//       write 在 POSIX/Windows 都是原子的（见 jsonl.js 注释）。去锁后：
//       (1) 任何锁文件的存在都不能阻塞 append；(2) 零阻塞（毫秒级）；
//       (3) 并发写入不丢行。
//
// 这些测试对修复前 jsonl.append 是红的（新鲜锁阻塞写入），修复后全绿。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const jsonl = require('../src/jsonl');
const TMPROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'jl-lockfree-'));
function target(name) { return path.join(TMPROOT, `${name}-${process.pid}.jsonl`); }
process.on('exit', () => {
  try { for (const f of fs.readdirSync(TMPROOT)) fs.unlinkSync(path.join(TMPROOT, f)); fs.rmdirSync(TMPROOT); } catch (_) {}
});

// ---------- 红灯核心：锁文件不得阻塞日志写入 ----------

test('新鲜活跃锁存在时，append 仍能写入且毫秒级（去锁化前必失败）', () => {
  const f = target('freshlock');
  // pid=1（init，活着且非本进程）、ts=now → stealIfStale 判据不成立，旧实现必超时
  fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: 1, ts: Date.now() }));
  const t0 = Date.now();
  jsonl.append(f, '{"n":1}\n');
  const dt = Date.now() - t0;
  assert.ok(fs.existsSync(f), 'append 必须写入，不能被锁文件阻塞');
  assert.equal(fs.readFileSync(f, 'utf8'), '{"n":1}\n');
  assert.ok(dt < 100, `append 应毫秒级，实际 ${dt}ms`);
});

test('陈旧锁(超龄)存在时，append 照常写入', () => {
  const f = target('stalelock');
  fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: 999999, ts: Date.now() - 6 * 3600 * 1000 }));
  jsonl.append(f, '{"n":2}\n');
  assert.equal(fs.readFileSync(f, 'utf8'), '{"n":2}\n');
});

test('本进程持有的锁存在时，append 照常写入（重入场景不再依赖锁）', () => {
  const f = target('ownlock');
  fs.writeFileSync(`${f}.lock`, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  jsonl.append(f, '{"n":3}\n');
  assert.equal(fs.readFileSync(f, 'utf8'), '{"n":3}\n');
});

// ---------- 正确性不变量：并发不丢行 ----------

test('多进程并发 append 到同一文件，行数完整（O_APPEND 原子性）', async () => {
  const f = target('concurrent');
  const { fork } = require('child_process');
  const CHILDREN = 4, EACH = 50;
  // 子进程：各自 append EACH 行
  const script = `
    const jsonl=require(${JSON.stringify(path.join(__dirname,'..','src','jsonl'))});
    const f=${JSON.stringify(f)};
    for(let i=0;i<${EACH};i++) jsonl.append(f, '{"c":'+process.pid+',"i":'+i+'}\\n');
  `;
  const kids = [];
  for (let i = 0; i < CHILDREN; i++) {
    kids.push(new Promise((resolve) => {
      const c = fork('-e', [script], { stdio: 'ignore' });
      c.on('exit', resolve);
    }));
  }
  await Promise.all(kids);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, CHILDREN * EACH, `并发写入应无丢行，实际 ${lines.length}/${CHILDREN * EACH}`);
  // 每行必须是完整 JSON（不能交错撕裂）
  for (const l of lines) assert.doesNotThrow(() => JSON.parse(l), `行被撕裂: ${l}`);
});

// ---------- 轮转语义不回退 ----------

test('append：超上限仍归档 .old 再写新行', () => {
  const f = target('rotate');
  fs.writeFileSync(f, 'A'.repeat(64));
  jsonl.append(f, 'B\n', 32);
  assert.equal(fs.readFileSync(`${f}.old`, 'utf8'), 'A'.repeat(64));
  assert.equal(fs.readFileSync(f, 'utf8'), 'B\n');
});

test('append：正常多次追加内容完整', () => {
  const f = target('normal');
  jsonl.append(f, 'a\n');
  jsonl.append(f, 'b\n');
  assert.equal(fs.readFileSync(f, 'utf8'), 'a\nb\n');
});
