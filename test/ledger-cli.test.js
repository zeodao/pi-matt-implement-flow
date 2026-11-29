'use strict';

// 票 02/03：ledger CLI 黑盒测试——在 fixture 临时仓上真实调用 CLI，
// 断言退出码、stdout、生成的台账内容与事件流增量。
// 唯一缝（spec 已确认）：add / build / check 三个子命令的黑盒面。
// 不测内部函数；「模拟破坏」一律发生在 fixture 仓（git 真值、票文件、事件流）里。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// fixture 基元（makeFixture/ledger/addAll/initRun/mergeTicket 等）在共享模块里——
// 包级系统回归以 MATT_IMPLEMENT_LEDGER 注入 tarball 解包脚本复用同一套铺底。
const {
  sh, writeTicketFile, makeFixture, ledger, addAll, readEvents, readLedger,
  initRun, initRun2nd, initAll, makeWorktree, mergeTicket,
} = require('./fixtures/ledger-fixture');

// ====================================================================
// CLI 使用面
// ====================================================================

test('--help 打印用法并以 0 退出', (t) => {
  const r = ledger(['--help'], { cwd: os.tmpdir() });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /add/);
  assert.match(r.stdout, /build/);
  assert.match(r.stdout, /check/);
  assert.match(r.stdout, /runtime-dir/);
});

test('无参数或未知子命令以非零退出并给出用法提示', (t) => {
  const none = ledger([], { cwd: os.tmpdir() });
  assert.notEqual(none.status, 0);
  assert.match(none.stdout, /用法|usage/i);
  const bogus = ledger(['frobnicate'], { cwd: os.tmpdir() });
  assert.notEqual(bogus.status, 0);
});

test('缺 --runtime-dir 以非零退出', (t) => {
  const r = ledger(['build'], { cwd: os.tmpdir() });
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /runtime-dir/);
});

// ====================================================================
// add：信封字段由脚本生成（时间戳 / 序号 / 版本 / HEAD 锚点）
// ====================================================================

test('init: 事件行含脚本盖的版本/序号/时间戳/HEAD 锚点，台账落盘（契约驱动：tracker 来自识别）', (t) => {
  const f = makeFixture(t);
  const r = initRun(f);
  const events = readEvents(f);
  assert.equal(events.length, 1);
  const e = events[0];
  assert.equal(e.v, 4, '信封版本随事件分类学演进（close outcome → v=4）');
  assert.equal(e.seq, 1);
  assert.match(e.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(e.ts, /(Z|[+-]\d{2}:\d{2})$/, '时间戳必须含时区');
  assert.equal(e.head, f.baseline());
  assert.equal(e.type, 'init');
  assert.deepEqual(e.payload, {
    branch: 'feat/demo',
    branchBase: 'main',
    baselineSha: f.baseline(),
    spec: '.scratch/demo/spec.md',
    testCommand: 'npm test',
    tracker: 'local',
  });
  assert.ok(fs.existsSync(f.ledgerPath), '记账成功后台账应已自动再生');
  assert.match(r.stdout, /seq=1/);
});

test('序号单调递增、时间戳由脚本盖（LLM 无法提供时间字段）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const r = addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  assert.equal(r.status, 0, r.stdout);
  const r2 = addAll(f, 'dispatch', {
    ticket: '02',
    key: 't-02',
    'run-id': 'bbbbbbbb',
    ts: '2020-01-01T00:00:00Z',
  });
  assert.notEqual(r2.status, 0, '不存在提供时间的旗标——--ts 必须被当作未知旗标拒绝');
  assert.match(r2.stdout, /未知旗标|unknown/i);
  const events = readEvents(f);
  assert.equal(events.length, 2);
  assert.deepEqual(
    events.map((e) => e.seq),
    [1, 2]
  );
  assert.ok(events[1].ts >= events[0].ts, '时间戳由脚本盖章且单调');
});

test('非 init 事件在空事件流上被拒绝；init 重复记账被拒绝', (t) => {
  const f = makeFixture(t);
  const early = addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  assert.equal(early.status, 1);
  assert.match(early.stdout, /init/);
  assert.ok(!fs.existsSync(f.eventsPath), '被拒绝的事件不得落盘');
  initRun(f);
  const again = initRun2nd(f);
  assert.equal(again.status, 1, 'init 重复执行被拒（init 只能是第一条事件）');
  assert.match(again.stdout, /init/);
  assert.equal(readEvents(f).length, 1);
});

// ====================================================================
// add：坏载荷当场拒绝（退出非零 + 原因 + 不落盘）
// ====================================================================

test('坏载荷：缺必选参数被拒绝并说明缺什么，事件流与台账不被改动', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const before = readLedger(f);
  const r = addAll(f, 'dispatch', { ticket: '01', key: 't-01' }); // 缺 run-id
  assert.equal(r.status, 1);
  assert.match(r.stdout, /run-id|runId/i);
  assert.equal(readEvents(f).length, 1, '被拒绝的事件不得 append');
  assert.equal(readLedger(f), before, '被拒绝的记账不得触发台账再生');
});

test('坏载荷：未知旗标与未知事件类型被拒绝（无任何绕过旗标）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const unknownFlag = addAll(f, 'dispatch', {
    ticket: '01',
    key: 't-01',
    'run-id': 'aaaaaaaa',
    force: 'true',
  });
  assert.equal(unknownFlag.status, 1);
  assert.match(unknownFlag.stdout, /--force/);
  assert.equal(readEvents(f).length, 1);
  const skip = addAll(f, 'merge', {
    ticket: '01',
    'head-sha': '0'.repeat(40),
    'merge-sha': '0'.repeat(40),
    'skip-validation': 'true',
  });
  assert.equal(skip.status, 1);
  assert.match(skip.stdout, /skip-validation/);
  const badType = ledger(['add', 'secrets', '--runtime-dir', f.runtime, '--note', 'x'], { cwd: f.dir });
  assert.equal(badType.status, 1);
  assert.match(badType.stdout, /secrets/);
  assert.equal(readEvents(f).length, 1);
});

test('坏载荷：非法枚举值（verdict / pr state / tracker）被拒绝', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const v = addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'blocked' });
  assert.equal(v.status, 1);
  assert.match(v.stdout, /approved|changes_requested/);
  const p = addAll(f, 'pr', { state: 'merged' });
  assert.equal(p.status, 1);
  assert.match(p.stdout, /opened-draft|ready/);
  // --tracker 不再是任何事件的旗标（票 04）：识别是唯一来源，schema 硬拒重复声明。
  const tr = addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa', tracker: 'jira' });
  assert.equal(tr.status, 1);
  assert.match(tr.stdout, /--tracker/);
  assert.equal(readEvents(f).length, 1);
});

test('anomaly 是唯一逃生通道：带 --note 的事件即使在校验器会皱眉的时刻也可入账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const r = addAll(f, 'anomaly', {
    note: '与校验器分歧：票 01 分支此刻不可见，但 coder 报告工作已完成；停下上报用户',
  });
  assert.equal(r.status, 0, r.stdout);
  const events = readEvents(f);
  assert.equal(events[1].type, 'anomaly');
  assert.match(events[1].payload.note, /分歧/);
});

// ====================================================================
// add：警告档（此刻尚不可核实的 git 事实）——警告不拒绝
// ====================================================================

test('派发时 worktree 尚不可见 → 警告但入账；可见 → 无警告（两档区分）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const invisible = addAll(f, 'dispatch', {
    ticket: '01',
    key: 't-01',
    'run-id': 'aaaaaaaa',
    worktree: '/definitely/not/a/worktree',
  });
  assert.equal(invisible.status, 0, '不可核实 → 警告，不是拒绝');
  assert.match(invisible.stdout, /⚠|警告/);
  assert.ok(readEvents(f)[1].warn.length > 0, '警告应记入事件信封');
  const wt = makeWorktree(f, 'wt-02');
  const visible = addAll(f, 'dispatch', {
    ticket: '02',
    key: 't-02',
    'run-id': 'bbbbbbbb',
    worktree: wt,
  });
  assert.equal(visible.status, 0, visible.stdout);
  assert.doesNotMatch(visible.stdout, /⚠|警告/);
  assert.equal(readEvents(f)[2].warn, undefined);
});

// ====================================================================
// build：四段台账（头部 / 表格 / 时间线 / 对账结论）
// ====================================================================

test('完整一轮：add 链路自动再生台账，四段结构与 11 列表格齐备', (t) => {
  const f = makeFixture(t);
  const baseSha = f.baseline();
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  const wt = makeWorktree(f, 'wt-01');
  assert.equal(addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': '9ea3e64b', worktree: wt }).status, 0);
  assert.equal(
    addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head, worktree: wt, gate: 'npm test 17/17' }).status,
    0
  );
  assert.equal(
    addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved', 'rev-run-id': 'bbc1daa6' }).status,
    0
  );
  assert.equal(addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge }).status, 0);
  // 按协议收尾（关票 + 清理），否则对账必然报差异：票 Status→resolved、删票分支、移除 coder worktree
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  f.git('worktree remove --force wt-01');
  f.git('branch -D ticket-01');
  const rebuilt = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(rebuilt.status, 0, rebuilt.stdout);

  const md = readLedger(f);
  // 头部：state 与两分立的 base 字段
  assert.match(md, /state: running/);
  assert.match(md, /branch: feat\/demo/);
  assert.match(md, /^branchBase: main/m);
  assert.match(md, new RegExp(`^baselineSha: ${baseSha}`, 'm'));
  // 表格：11 列
  assert.match(
    md,
    /\| ticket \| title \| status \| blockedBy \| coderRunId \| coderWorktree \| branch \| headSha \| mergedIn \| fixes \| escalated \|/
  );
  const row = md.split('\n').find((l) => l.startsWith('| 01 '));
  assert.ok(row, '票 01 应有表格行');
  assert.match(row, /done/);
  assert.match(row, /9ea3e64b/);
  assert.match(row, new RegExp(head.slice(0, 7)));
  assert.match(row, new RegExp(merge.slice(0, 7)));
  assert.match(row, /已清理/, '已移除的 worktree 由真相层标注');
  // 时间线：5 条事件、序号与紧凑时刻
  assert.match(md, /## 时间线/);
  assert.match(md, /\[1\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} init /);
  assert.match(md, /\[5\] .* merge ticket=01/);
  assert.match(md, /revRunId=bbc1daa6/, 'reviewer 的派发与 runId 在时间线有迹可循');
  // 对账结论
  assert.match(md, /## 对账结论/);
  assert.match(md, /账实一致/);
});

test('build 全量再生：删除台账后重跑，产物一致（确定性重建）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': '9ea3e64b' });
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  const first = readLedger(f);
  fs.rmSync(f.ledgerPath);
  const r = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(readLedger(f), first, 'build 必须从事件流 + 真相层确定性再生');
  assert.match(r.stdout, /state: running/, 'build 把台账全文打到 stdout 供 compaction 恢复读取');
});

test('台账重建是原子的：不留撕裂文件，陈旧临时文件被清走', (t) => {
  const f = makeFixture(t);
  initRun(f);
  fs.writeFileSync(f.ledgerPath + '.tmp', 'stale garbage');
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  assert.ok(!fs.existsSync(f.ledgerPath + '.tmp'), '中断不留撕裂文件——陈旧 .tmp 必须消失');
  const md = readLedger(f);
  assert.match(md, /state: running/);
  assert.match(md, /## 时间线/);
  assert.match(md, /## 对账结论/);
  fs.writeFileSync(f.ledgerPath + '.tmp', 'stale garbage');
  const r = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, r.stdout);
  assert.ok(!fs.existsSync(f.ledgerPath + '.tmp'));
});

// ====================================================================
// 降级路径：可见的降级，不静默编造
// ====================================================================

test('事件流丢失 → build 降级再生：git 可导出列保留，平台态列标 unknown 并告警', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': '9ea3e64b' });
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  fs.rmSync(f.eventsPath);
  const r = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, '降级再生不失败，但必须可见');
  assert.match(r.stdout, /⚠|警告/);
  const md = readLedger(f);
  assert.match(md, /自检基线/, '票文件可导出的 title 保留');
  assert.match(md, /unknown/, '平台态列（coderRunId 等）标 unknown');
  assert.doesNotMatch(md, /9ea3e64b/, '不得编造丢失的 runId');
});

test('gh 离线 → PR 状态标 unknown；无 remote → none；gh 在线 → 真实状态（票 05：探测走契约 prProbe 模板）', (t) => {
  // 契约收尾面探测的前提：github 契约（prProbe 模板在）；local 契约无收尾面 → 恒 unknown。
  const offline = makeFixture(t, { remote: 'https://github.com/x/y.git', trackerDoc: 'issue-tracker-github.md' });
  initRun(offline);
  const fakeBin = path.join(offline.dir, 'fakebin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'gh'), '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(fakeBin, 'gh'), 0o755);
  let r = ledger(['build', '--runtime-dir', offline.runtime], {
    cwd: offline.dir,
    env: { PATH: `${fakeBin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^pr: unknown/m, 'gh 不可用时标 unknown，不编造');

  const bare = makeFixture(t);
  initRun(bare);
  r = ledger(['build', '--runtime-dir', bare.runtime], { cwd: bare.dir });
  assert.match(r.stdout, /^pr: none/m, '无 remote 不探测 gh');

  const online = makeFixture(t, { remote: 'https://github.com/x/y.git', trackerDoc: 'issue-tracker-github.md' });
  // onlineBin 既是 init 记账的 PATH（票 05 起探测走契约模板，仍认 PATH 桩）也是 build 探测的桩。
  const onlineBin = path.join(online.dir, 'fakebin');
  fs.mkdirSync(onlineBin);
  fs.writeFileSync(
    path.join(onlineBin, 'gh'),
    '#!/bin/sh\necho \'[{"state":"OPEN","isDraft":true}]\'\n'
  );
  fs.chmodSync(path.join(onlineBin, 'gh'), 0o755);
  initRun(online, {}, { env: { PATH: `${onlineBin}:${process.env.PATH}` } });
  r = ledger(['build', '--runtime-dir', online.runtime], {
    cwd: online.dir,
    env: { PATH: `${onlineBin}:${process.env.PATH}` },
  });
  assert.match(r.stdout, /^pr: opened-draft/m);
});

// ====================================================================
// check：账实核验
// ====================================================================

test('check：账实一致 → 退出 0；check 无需重建台账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': '9ea3e64b' });
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  f.git('branch -D ticket-01');
  const before = readLedger(f);
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /一致/);
  assert.equal(readLedger(f), before, 'check 只读，不写台账');
});

// ====================================================================
// 票 03：执法与对账闭环（写点执法 / git 交叉核对 / check 差异清单 / 逃生通道）
// ====================================================================

// 在 feat/demo 上制造一个真实提交（执法测试不需要 ticket 分支与 worktree）
function step(f, msg) {
  f.git(`commit -q --allow-empty -m "${msg}"`);
  return f.git('rev-parse HEAD');
}

// 票 01 铺到「第 k 轮评审 changes_requested 后已记账 k 次 fix」的状态
function seedFixes(f, k) {
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  for (let r = 1; r <= k; r++) {
    const sha = step(f, `work r${r}`);
    addAll(f, 'settled', { ticket: '01', round: String(r), 'head-sha': sha });
    addAll(f, 'verdict', {
      ticket: '01',
      round: String(r),
      verdict: 'changes_requested',
      findings: `findings/01-r${r}.md`,
    });
    addAll(f, 'fix', {
      ticket: '01',
      'fix-no': String(r),
      key: `fix-01-r${r + 1}`,
      'resume-run-id': 'aaaaaaaa',
    });
  }
}

test('init 前置核验：spec 文件不存在被拒（未经验证的结论不得进账）', (t) => {
  const f = makeFixture(t);
  f.git('checkout -q -b feat/demo');
  const r = initAll(f, {
    branch: 'feat/demo',
    'branch-base': 'main',
    'baseline-sha': f.baseline(),
    spec: '.scratch/nonexistent/spec.md',
    'test-command': 'npm test',
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /spec 文件不存在/);
  assert.ok(!fs.existsSync(f.eventsPath));
});

test('fix 尝试无默认配额：第 3、4 次修复仍可在同一 run 入账', (t) => {
  const f = makeFixture(t);
  seedFixes(f, 2);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  for (const n of [3, 4]) {
    const r = addAll(f, 'fix', {
      ticket: '01', 'fix-no': String(n), key: `fix-01-${n}`, 'resume-run-id': 'aaaaaaaa',
    });
    assert.equal(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /预算已耗尽|应升级/);
  }
  assert.equal(readEvents(f).filter((e) => e.type === 'fix').length, 4);
  assert.ok(fs.readFileSync(f.eventsPath, 'utf8').startsWith(before), '既有事件行保持原字节');
});

test('结算被拒（坏 SHA）不归零 fixNo，下一次尝试仍按顺序入账', (t) => {
  const f = makeFixture(t);
  seedFixes(f, 2);
  const badSettle = addAll(f, 'settled', {
    ticket: '01',
    round: '3',
    'head-sha': 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
  });
  assert.equal(badSettle.status, 1, 'headSha 不存在是确定矛盾');
  assert.match(badSettle.stdout, /不存在/);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  for (const fixNo of ['1', '2', '4']) {
    const invalid = addAll(f, 'fix', {
      ticket: '01', 'fix-no': fixNo, key: 'fix-01', 'resume-run-id': 'aaaaaaaa',
    });
    assert.equal(invalid.status, 1, invalid.stdout);
    assert.match(invalid.stdout, /期望 3/);
  }
  assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before, '坏结算和非法修复序号不改历史');
  const third = addAll(f, 'fix', {
    ticket: '01', 'fix-no': '3', key: 'fix-01-r4', 'resume-run-id': 'aaaaaaaa',
  });
  assert.equal(third.status, 0, third.stdout);
  assert.equal(readEvents(f).filter((e) => e.type === 'fix').length, 3);
});

test('无新增 fix 可正式重评，同票同轮 verdict 仍去重', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const sha = step(f, 'work r1');
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': sha });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'changes_requested' });
  const dup = addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  assert.equal(dup.status, 1);
  assert.match(dup.stdout, /去重/);
  const second = addAll(f, 'verdict', { ticket: '01', round: '2', verdict: 'approved' });
  assert.equal(second.status, 0, second.stdout);
  const again = addAll(f, 'verdict', { ticket: '01', round: '2', verdict: 'changes_requested' });
  assert.equal(again.status, 1);
  assert.match(again.stdout, /去重/);
  assert.equal(readEvents(f).filter((e) => e.type === 'verdict').length, 2);
  assert.equal(readEvents(f).filter((e) => e.type === 'fix').length, 0);
});

test('一次评审后多次修复再重评，settled 不以 fix 数推导轮次', (t) => {
  const f = makeFixture(t);
  initRun(f);
  assert.equal(addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' }).status, 0);
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'changes_requested' }).status, 0);
  for (const n of [1, 2]) {
    const fix = addAll(f, 'fix', {
      ticket: '01', 'fix-no': String(n), key: `fix-01-${n}`, 'resume-run-id': 'aaaaaaaa',
    });
    assert.equal(fix.status, 0, fix.stdout);
  }
  const sha = step(f, 'candidate after two fixes');
  const settled = addAll(f, 'settled', { ticket: '01', round: '2', 'head-sha': sha });
  assert.equal(settled.status, 0, settled.stdout);
  assert.doesNotMatch(settled.stdout, /fix 事件数|非常规轮次/);
  assert.equal(readEvents(f).at(-1).warn, undefined);
  const review = addAll(f, 'verdict', { ticket: '01', round: '2', verdict: 'approved' });
  assert.equal(review.status, 0, review.stdout);
  assert.match(readLedger(f), /verdict ticket=01 round=2 verdict=approved/);
});

test('merge 门：无 verdict / 最近 verdict 非 approved 被拒', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  const noVerdict = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(noVerdict.status, 1);
  assert.match(noVerdict.stdout, /verdict/);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'changes_requested' });
  const cr = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(cr.status, 1);
  assert.match(cr.stdout, /changes_requested/);
});

test('#11 恢复：旧预算两次修复与升级后无需第三次 fix，正式批准后显示完成并保留升级历史', (t) => {
  const f = makeFixture(t);
  seedFixes(f, 2);
  // 旧未封账 run fixture：预算与既有裁决/修复原样导入，不迁移历史。
  const legacy = fs.readFileSync(f.eventsPath, 'utf8').split('\n');
  const init = JSON.parse(legacy[0]);
  init.payload.maxFixRounds = '2';
  legacy[0] = JSON.stringify(init);
  fs.writeFileSync(f.eventsPath, legacy.join('\n'));
  const blocked = addAll(f, 'verdict', { ticket: '01', round: '3', verdict: 'changes_requested' });
  assert.equal(blocked.status, 0, blocked.stdout);
  assert.equal(addAll(f, 'escalate', { ticket: '01', note: '阻塞问题需要用户澄清' }).status, 0);
  const history = fs.readFileSync(f.eventsPath, 'utf8');
  fs.writeFileSync(path.join(f.runtime, 'notes.md'), '用户澄清；单个问题撤回，等待新的完整正式评审。\n');
  const { head, merge } = mergeTicket(f, '01');
  const premature = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(premature.status, 1, premature.stdout);
  assert.match(premature.stdout, /最近 verdict=approved.*changes_requested/);
  assert.equal(addAll(f, 'settled', { ticket: '01', round: '4', 'head-sha': head, gate: 'validated candidate' }).status, 0);
  const approved = addAll(f, 'verdict', {
    ticket: '01', round: '4', verdict: 'approved', findings: 'findings/01-r4.md', 'rev-run-id': 'bbbbbbbb',
  });
  assert.equal(approved.status, 0, approved.stdout);
  const merged = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(merged.status, 0, merged.stdout);
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  f.git('branch -D ticket-01');
  assert.equal(ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir }).status, 0);
  assert.equal(readEvents(f).filter((e) => e.type === 'fix').length, 2, '不伪造第三次代码修复');
  assert.equal(readEvents(f).filter((e) => e.type === 'merge').length, 1);
  assert.ok(fs.readFileSync(f.eventsPath, 'utf8').startsWith(history));
  assert.match(readLedger(f), /escalate ticket=01 note="阻塞问题需要用户澄清"/);
  assert.match(readLedger(f), /verdict ticket=01 round=4 verdict=approved/);
  const row = readLedger(f).split('\n').find((line) => line.startsWith('| 01 |'));
  assert.match(row, /^\| 01 \| 自检基线 \| done \|/, '实际合并后的当前状态是完成');
  assert.match(row, /\| 2 \| escalated \|$/, '修复次数与交接历史仍保留在独立列');
  const bytes = fs.readFileSync(f.eventsPath);
  const build = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(build.status, 0, build.stdout);
  assert.match(build.stdout, /^\| 01 \| 自检基线 \| done \|/m);
  assert.match(build.stdout, /escalate ticket=01 note="阻塞问题需要用户澄清"/);
  assert.deepEqual(fs.readFileSync(f.eventsPath), bytes, '再生不改写新旧事件的任何字节');
});

test('#15 未合并的升级仍是交接历史：notes 与正式重评不完成票、不解除依赖或允许正常封账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  assert.equal(addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' }).status, 0);
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'changes_requested' }).status, 0);
  assert.equal(addAll(f, 'escalate', { ticket: '01', note: '等待用户澄清需求' }).status, 0);
  const ticketPath = path.join(f.dir, '.scratch/demo/issues/01-x.md');
  const ticketBefore = fs.readFileSync(ticketPath);
  const history = fs.readFileSync(f.eventsPath);
  fs.writeFileSync(path.join(f.runtime, 'notes.md'), '用户澄清需求，允许继续；问题撤回，等待核验候选代码。\n');
  const built = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(built.status, 0, built.stdout);
  assert.match(built.stdout, /^\| 01 \| 自检基线 \| escalated \|/m);
  assert.match(built.stdout, /^\| 02 \| README 速览 \| open \| 01 \|/m, '下游依赖仍引用未完成票');
  assert.deepEqual(fs.readFileSync(f.eventsPath), history, '用户决定仅在 notes 中，不补造恢复事件');
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '2', verdict: 'approved' }).status, 0);
  const reviewed = readLedger(f);
  assert.match(reviewed, /^\| 01 \| 自检基线 \| escalated \|/m, '批准不等于实际合并');
  assert.match(reviewed, /^\| 02 \| README 速览 \| open \| 01 \|/m);
  assert.match(reviewed, /escalate ticket=01 note="等待用户澄清需求"/);
  const beforeClose = fs.readFileSync(f.eventsPath);
  const closed = addAll(f, 'close', {});
  assert.equal(closed.status, 1, closed.stdout);
  assert.match(closed.stdout, /票 01.*无 merge/);
  assert.match(closed.stdout, /票 02.*无 merge/);
  assert.deepEqual(fs.readFileSync(f.eventsPath), beforeClose);
  assert.deepEqual(fs.readFileSync(ticketPath), ticketBefore, '恢复说明和正式重评都不关闭未合并票');
  assert.match(readLedger(f), /^state: running$/m);
});

test('最新正式裁决才是批准门：旧 approved、notes 与 anomaly 不覆盖后续阻塞裁决', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' }).status, 0);
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '2', verdict: 'changes_requested' }).status, 0);
  fs.writeFileSync(path.join(f.runtime, 'notes.md'), '用户说继续，不代表正式批准。\n');
  assert.equal(addAll(f, 'anomaly', { note: '此前对账差异的处置证据见 notes；这不是完整 approved' }).status, 0);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  const denied = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(denied.status, 1);
  assert.match(denied.stdout, /最近 verdict=approved.*changes_requested/);
  assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
});

test('独立轮次与修复序号仍拒绝非法正数、非法字段，拒绝时历史不变', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  for (const n of ['0', '-1', '1.5', 'abc']) {
    for (const type of ['settled', 'verdict', 'fix']) {
      const flags = type === 'fix'
        ? { ticket: '01', 'fix-no': n, key: 'fix-01', 'resume-run-id': 'aaaaaaaa' }
        : type === 'verdict'
          ? { ticket: '01', round: n, verdict: 'approved' }
          : { ticket: '01', round: n, 'head-sha': f.baseline() };
      const denied = addAll(f, type, flags);
      assert.equal(denied.status, 1, `${type} ${n}: ${denied.stdout}`);
      assert.match(denied.stdout, /正整数/);
    }
  }
  const extra = addAll(f, 'verdict', { ticket: '01', round: '2', verdict: 'approved', 'fix-no': '1' });
  assert.equal(extra.status, 1);
  assert.match(extra.stdout, /不属于事件 verdict/);
  assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
});

test('旧封账 run 的预算与 close 原样可读，所有后续写入仍拒绝', (t) => {
  const f = makeFixture(t);
  initRun(f);
  // 导入没有 outcome 的旧 close（不追溯执行新写入门），保持已有历史字节。
  const init = readEvents(f)[0];
  init.payload.maxFixRounds = '2';
  const close = { v: 3, seq: 2, ts: init.ts, head: init.head, type: 'close', payload: { note: '旧封账' } };
  fs.writeFileSync(f.eventsPath, JSON.stringify(init) + '\n' + JSON.stringify(close) + '\n');
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  const build = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(build.status, 0, build.stdout);
  assert.match(build.stdout, /state: complete/);
  assert.match(build.stdout, /historicalMaxFixRounds: 2（历史记录，不再生效）/);
  const check = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(check.status, 0, check.stdout);
  const attempts = [
    ['fix', { ticket: '01', 'fix-no': '1', key: 'fix-01', 'resume-run-id': 'aaaaaaaa' }],
    ['verdict', { ticket: '01', round: '2', verdict: 'approved' }],
    ['anomaly', { note: '不能重开' }],
    ['close', {}],
  ];
  for (const [type, flags] of attempts) {
    const denied = addAll(f, type, flags);
    assert.equal(denied.status, 1, denied.stdout);
    assert.match(denied.stdout, /已封账/);
  }
  assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
});

test('merge git 交叉核对：不存在 / 非祖先 / 无令牌 / headSha 非被合并工作，全部矛盾拒绝', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });

  const ghost = addAll(f, 'merge', {
    ticket: '01',
    'head-sha': head,
    'merge-sha': '1234567890abcdef1234567890abcdef12345678',
  });
  assert.equal(ghost.status, 1);
  assert.match(ghost.stdout, /mergeSha/);

  // 存在但不在特性分支历史上的提交（旁支）
  f.git('checkout -q -b stray main');
  const stray = step(f, 'stray work');
  f.git('checkout -q feat/demo');
  const notAncestor = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': stray });
  assert.equal(notAncestor.status, 1);
  assert.match(notAncestor.stdout, /祖先/);

  // 无 ticket-01 令牌的合并提交：从旁支制造一次真实的无令牌合并
  f.git('checkout -q -b stray2 feat/demo');
  step(f, 'stray2 work');
  f.git('checkout -q feat/demo');
  f.git(`merge --no-ff -q -m "chore: combine branches" stray2`);
  const tokenless = f.git('rev-parse HEAD');
  const noToken = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': tokenless });
  assert.equal(noToken.status, 1);
  assert.match(noToken.stdout, /ticket-01 令牌/);

  // headSha 与 mergeSha 对不上（记录的合并与被合并工作不对应）
  const later = step(f, 'post-merge work');
  const mismatch = addAll(f, 'merge', { ticket: '01', 'head-sha': later, 'merge-sha': tokenless });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stdout, /不对应/);
  assert.equal(readEvents(f).filter((e) => e.type === 'merge').length, 0);
});

test('close 门：升级不替代完成，有 ready 仍逐票拒绝普通封账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const blocked = addAll(f, 'close', {});
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /票 01/);
  assert.match(blocked.stdout, /票 02/);
  const { head, merge } = mergeTicket(f, '01');
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' }).status, 0);
  assert.equal(addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge }).status, 0);
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  assert.equal(addAll(f, 'escalate', { ticket: '02', note: '等待用户决定' }).status, 0);
  assert.equal(addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID }).status, 0);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  for (const flags of [{}, { outcome: 'completed' }]) {
    const r = addAll(f, 'close', flags);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /票 02/);
    assert.doesNotMatch(r.stdout, /票 01（/);
    assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
  }
  assert.match(readLedger(f), /^state: running/m);
});

test('close 非任务票排除：spec 母票、resolved 研究票和 wontfix 不阻塞', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '01', '不实施', { status: 'wontfix' });
  writeTicketFile(f.dir, '02', '研究结论', { status: 'resolved', type: 'research' });
  writeTicketFile(f.dir, '03', '母票——spec 本体', { status: 'ready-for-agent', type: 'spec' });
  initRun(f);
  const ok = addAll(f, 'close', {});
  assert.equal(ok.status, 0, `非任务票不应阻塞封账：${ok.stdout}`);
});

test('封账后拒绝一切记账；completed / abandoned 都不可重开', (t) => {
  for (const outcome of ['completed', 'abandoned']) {
    const f = makeFixture(t);
    completeRun(f);
    assert.equal(addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID }).status, 0);
    assert.equal(addAll(f, 'close', { outcome }).status, 0);
    const before = fs.readFileSync(f.eventsPath, 'utf8');
    const head = f.baseline();
    const attempts = [
      ['dispatch', { ticket: '01', key: 't-01', 'run-id': 'a' }],
      ['settled', { ticket: '01', round: '2', 'head-sha': head }],
      ['verdict', { ticket: '01', round: '2', verdict: 'approved' }],
      ['fix', { ticket: '01', 'fix-no': '1', key: 't-01', 'resume-run-id': 'a' }],
      ['merge', { ticket: '01', 'head-sha': head, 'merge-sha': head }],
      ['escalate', { ticket: '01' }],
      ['anomaly', { note: '封账后发现遗漏' }],
      ['final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID }],
      ['pr', { state: 'ready' }],
      ['close', {}],
      ['close', { outcome: 'abandoned' }],
      ['close', { outcome: 'completed' }],
    ];
    for (const [type, flags] of attempts) {
      const r = addAll(f, type, flags);
      assert.equal(r.status, 1, `${outcome}: ${type}: ${r.stdout}`);
      assert.match(r.stdout, /封账/);
      assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
    }
    const again = initRun2nd(f);
    assert.equal(again.status, 1, again.stdout);
    assert.match(again.stdout, /封账/);
    assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
  }
});

test('事件流丢失时的执法降级：拒绝无记忆的续写', (t) => {
  const f = makeFixture(t);
  initRun(f);
  fs.rmSync(f.eventsPath);
  const r = addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /init/);
});

test('check：仅派发未结算的票不要求 ticket 分支存在（派发时分支尚未锚定）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, `派发后、结算前不应有分支差异：${r.stdout}`);
});

test('check：已锚定票的分支被删 → 非零退出 + 差异清单', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const sha = step(f, 'work');
  f.git(`branch ticket-01 ${sha}`);
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': sha });
  assert.equal(ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir }).status, 0);
  f.git('branch -D ticket-01');
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1, '账实不符必须非零退出');
  assert.match(r.stdout, /票 01 未合并但分支 ticket-01 不存在/);
});

test('check：票文件 Status 与账不符 → 逐条差异', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  f.git('branch -D ticket-01');
  // 账上有 merge，票文件仍是 ready-for-agent
  let r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /票 01 文件 Status 为 ready-for-agent，账上已有 merge（应 resolved）/);
  // 反向：文件 resolved 而账上无 merge/escalate（票 02）
  writeTicketFile(f.dir, '02', 'README 速览', { status: 'resolved', blockedBy: '01' });
  r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /票 02 文件 Status 为 resolved，账上无 merge\/escalate 事件/);
});

test('check：git 有合并提交而事件流无 merge 事件 → 差异（表格停在中间态不可再现）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  mergeTicket(f, '01'); // 真相层有合并提交，但故意不记账
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /git 有票 01 的合并提交/);
});

test('check：事件流被手改（序号跳变）→ 差异；损坏 JSON → 三个子命令全部拒绝', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const tampered = fs
    .readFileSync(f.eventsPath, 'utf8')
    .replace('"seq":2', '"seq":9');
  fs.writeFileSync(f.eventsPath, tampered);
  let r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /seq=9/);
  fs.writeFileSync(f.eventsPath, tampered + '{corrupt\n');
  for (const cmd of ['add', 'build', 'check']) {
    const args = cmd === 'add' ? ['add', 'settled', '--runtime-dir', f.runtime, '--ticket', '01', '--round', '1', '--head-sha', f.baseline()] : [cmd, '--runtime-dir', f.runtime];
    r = ledger(args, { cwd: f.dir });
    assert.equal(r.status, 1, `${cmd} 必须拒绝损坏的事件流`);
    assert.match(r.stdout, /不是合法 JSON/);
  }
});

// ====================================================================
// 评审发现回归：事件流里的票若没有票文件，台账不得静默吞掉（全量再生保证）
// ====================================================================

test('事件流里的票没有票文件：表格有行、对账报缺失、封账被阻塞', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '07', key: 't-07', 'run-id': 'cccccccc' });
  let r = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /\| 07 \| \(票文件缺失\) \|/, 'event-only 票必须有表格行');
  r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /票 07 在事件流中出现，但票文件缺失/);
  const close = addAll(f, 'close', {});
  assert.equal(close.status, 1, 'event-only 票无 merge/escalate，必须阻塞封账');
  assert.match(close.stdout, /票 07/);
});

// ====================================================================
// 流程形态快照（init 旗标）：reviewer 开关 / 历史预算兼容
// ====================================================================

test('reviewer=off：verdict/fix 被拒、merge 无 verdict 放行、台账 header 标注形态', (t) => {
  const f = makeFixture(t);
  f.git('checkout -q -b feat/demo');
  const r = initAll(f, {
    branch: 'feat/demo',
    'branch-base': 'main',
    'baseline-sha': f.baseline(),
    spec: '.scratch/demo/spec.md',
    'test-command': 'npm test',
    reviewer: 'off',
    'max-concurrent': '5',
  });
  assert.equal(r.status, 0, r.stdout);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const sha = step(f, 'work r1');
  assert.equal(addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': sha }).status, 0);
  const v = addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  assert.equal(v.status, 1, 'off 形态不得记 verdict');
  assert.match(v.stdout, /reviewer=off/);
  const fix = addAll(f, 'fix', { ticket: '01', 'fix-no': '1', key: 'fix-01-r2', 'resume-run-id': 'bbbbbbbb' });
  assert.equal(fix.status, 1, 'off 形态不得记 fix');
  assert.match(fix.stdout, /reviewer=off/);
  const { head, merge } = mergeTicket(f, '01');
  const m = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(m.status, 0, 'off 形态 merge 无需 verdict——平台测试门 + 集成门是仅存防线');
  const md = readLedger(f);
  assert.match(md, /flow: reviewer=off, maxConcurrent=5/);
  assert.doesNotMatch(md, /maxFixRounds/);
  assert.match(md, /reviewer=off maxConcurrent=5/, 'init 时间线行带快照旗标（缺省旗标不进 payload，header 显示补全后的形态）');
});

test('旧 init 预算仅显示为历史无效值，超出旧配额仍可修复且 build/check 不改旧行', (t) => {
  const f = makeFixture(t);
  initRun(f);
  // 导入旧事件 fixture；运行中的事件写入仍全部经真实 CLI。
  const legacy = readEvents(f)[0];
  legacy.payload.maxFixRounds = '3';
  fs.writeFileSync(f.eventsPath, JSON.stringify(legacy) + '\n');
  const original = fs.readFileSync(f.eventsPath, 'utf8');
  assert.equal(addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' }).status, 0);
  for (const n of [1, 2, 3, 4]) {
    const fix = addAll(f, 'fix', {
      ticket: '01', 'fix-no': String(n), key: `fix-01-${n}`, 'resume-run-id': 'aaaaaaaa',
    });
    assert.equal(fix.status, 0, fix.stdout);
  }
  const build = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(build.status, 0, build.stdout);
  const check = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(check.status, 0, check.stdout);
  const md = readLedger(f);
  assert.match(md, /^flow: reviewer=on, maxConcurrent=3$/m);
  assert.match(md, /^historicalMaxFixRounds: 3（历史记录，不再生效）$/m);
  assert.match(md, /init .*maxFixRounds=3（历史记录，不再生效）/);
  assert.equal(readEvents(f).filter((e) => e.type === 'fix').length, 4);
  assert.ok(fs.readFileSync(f.eventsPath, 'utf8').startsWith(original));
});

test('init 非法快照值被 schema 拒绝（枚举 / 正整数）——成功基线与坏载荷同屏对照', (t) => {
  const f = makeFixture(t);
  f.git('checkout -q -b feat/demo');
  const base = {
    branch: 'feat/demo',
    'branch-base': 'main',
    'baseline-sha': f.baseline(),
    spec: '.scratch/demo/spec.md',
    'test-command': 'npm test',
  };
  const ok = initAll(f, base);
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(JSON.parse(fs.readFileSync(f.eventsPath, 'utf8')).payload.tracker, 'local', '识别结果已入账');
  const f2 = makeFixture(t);
  f2.git('checkout -q -b feat/demo');
  assert.equal(initAll(f2, { ...base, reviewer: 'maybe' }).status, 1);
  assert.equal(initAll(f2, { ...base, 'max-fix-rounds': '0' }).status, 1);
  assert.equal(initAll(f2, { ...base, 'max-concurrent': 'x' }).status, 1);
  assert.ok(!fs.existsSync(f2.eventsPath), '三条全部未入账——事件流文件都未创建');
});

// ====================================================================
// 票 01：final 事件——整分支终审裁决入账（schema / 校验 / 时间线 / --help）
// ====================================================================

const FINAL_RUN_ID = '89656ee2-8603-4407-957b-9d7f24e0f364';

test('add final: 三值裁决全部入账，事件行含信封四件套（v=4 / 单调序号 / 权威时间戳 / HEAD 锚点）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  for (const verdict of ['ready', 'ready_with_fixes', 'not_ready']) {
    const r = addAll(f, 'final', { 'final-verdict': verdict, 'run-id': FINAL_RUN_ID });
    assert.equal(r.status, 0, r.stdout);
  }
  const finals = readEvents(f).filter((e) => e.type === 'final');
  assert.equal(finals.length, 3, '三值裁决各入账一条');
  assert.deepEqual(
    finals.map((e) => e.payload.finalVerdict),
    ['ready', 'ready_with_fixes', 'not_ready']
  );
  assert.deepEqual(
    finals.map((e) => e.seq),
    [2, 3, 4],
    '序号由脚本单调盖章'
  );
  const head = f.git('rev-parse HEAD');
  for (const e of finals) {
    assert.equal(e.v, 4, '事件分类学演进 → 信封版本升为 4（旧账按 v 识别）');
    assert.equal(e.payload.runId, FINAL_RUN_ID);
    assert.match(e.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, '权威时间戳由脚本盖');
    assert.equal(e.head, head, '写入时刻 HEAD 锚点由脚本盖');
  }
});

test('add final: 缺 --run-id / 非法裁决值 / 未知旗标 / 空旗标值 → 非零退出 + 中文原因 + 不入账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const before = readLedger(f);
  const cases = [
    {
      name: '缺 --run-id',
      args: ['add', 'final', '--runtime-dir', f.runtime, '--final-verdict', 'ready'],
      reason: /缺少必选参数 --run-id/,
    },
    {
      name: '非法裁决值',
      args: ['add', 'final', '--runtime-dir', f.runtime, '--final-verdict', 'approved', '--run-id', FINAL_RUN_ID],
      reason: /finalVerdict 必须是 ready \| ready_with_fixes \| not_ready/,
    },
    {
      name: '未知旗标',
      args: ['add', 'final', '--runtime-dir', f.runtime, '--final-verdict', 'ready', '--run-id', FINAL_RUN_ID, '--force', 'true'],
      reason: /未知旗标 --force/,
    },
    {
      name: '空旗标值',
      args: ['add', 'final', '--runtime-dir', f.runtime, '--final-verdict=', '--run-id', FINAL_RUN_ID],
      reason: /旗标 --final-verdict 的值为空/,
    },
    {
      name: '旗标缺值',
      args: ['add', 'final', '--runtime-dir', f.runtime, '--run-id', FINAL_RUN_ID, '--final-verdict'],
      reason: /旗标 --final-verdict 缺少值/,
    },
  ];
  for (const c of cases) {
    const r = ledger(c.args, { cwd: f.dir });
    assert.equal(r.status, 1, `${c.name} 必须被拒绝：${r.stdout}`);
    assert.match(r.stdout, /拒绝/, c.name);
    assert.match(r.stdout, c.reason, c.name);
  }
  assert.equal(readEvents(f).length, 1, '被拒的 final 不得入账');
  assert.equal(readLedger(f), before, '被拒的记账不得触发台账再生');
});

test('add final: 尚无 merge 事件 → 警告入账（warn 字段可见，不拒绝）；已有 merge → 无警告', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const early = addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID });
  assert.equal(early.status, 0, `流程异常非事实矛盾——警告不拒绝：${early.stdout}`);
  assert.match(early.stdout, /⚠/, '警告必须打在 stdout 上，编排器当场可见');
  const earlyEvent = readEvents(f).at(-1);
  assert.equal(earlyEvent.type, 'final');
  assert.ok(earlyEvent.warn?.length, '警告应记入事件信封（warn 字段）');
  assert.match(earlyEvent.warn.join('；'), /merge/);
  assert.match(readLedger(f), /⚠.*merge/, '台账时间线同步可见警告');

  // 铺一票到 merge 之后：终审发生在闭环之后，不应再有该警告
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  const m = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(m.status, 0, m.stdout);
  const late = addAll(f, 'final', { 'final-verdict': 'ready_with_fixes', 'run-id': FINAL_RUN_ID });
  assert.equal(late.status, 0, late.stdout);
  assert.doesNotMatch(late.stdout, /⚠/, '有 merge 的 run 记 final 无流程异常警告');
  assert.equal(readEvents(f).at(-1).warn, undefined);
});

test('add final: 多轮终审各记一条——同裁决同 runId 也照常入账（无同事件去重）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const round = { 'final-verdict': 'ready_with_fixes', 'run-id': FINAL_RUN_ID };
  const first = addAll(f, 'final', { ...round, findings: 'findings/final-r1.md' });
  const second = addAll(f, 'final', { ...round, findings: 'findings/final-r2.md' });
  assert.equal(first.status, 0, first.stdout);
  assert.equal(second.status, 0, `多轮终审不去重（seq 顺序即轮次）：${second.stdout}`);
  const finals = readEvents(f).filter((e) => e.type === 'final');
  assert.deepEqual(
    finals.map((e) => [e.seq, e.payload.findings]),
    [
      [2, 'findings/final-r1.md'],
      [3, 'findings/final-r2.md'],
    ]
  );
});

test('add final: 封账后拒记（封账拒一切事件的既有语义对新事件同样生效）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  for (const num of ['01', '02']) {
    addAll(f, 'dispatch', { ticket: num, key: `t-${num}`, 'run-id': 'aaaaaaaa' });
    addAll(f, 'escalate', { ticket: num });
  }
  assert.equal(addAll(f, 'close', { outcome: 'abandoned' }).status, 0);
  const r = addAll(f, 'final', { 'final-verdict': 'not_ready', 'run-id': FINAL_RUN_ID });
  assert.equal(r.status, 1, '封账后不再接受任何事件');
  assert.match(r.stdout, /封账/);
  assert.equal(readEvents(f).filter((e) => e.type === 'final').length, 0);
});

test('台账时间线逐条渲染 final：紧凑裁决形式 + runId 短码，无键名 stutter', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'final', {
    'final-verdict': 'ready_with_fixes',
    'run-id': FINAL_RUN_ID,
    findings: 'findings/final-r1.md',
    note: '修复后重审',
  });
  addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID });
  const md = readLedger(f);
  const lines = md.split('\n').filter((l) => /^- \[\d+\] .* final /.test(l));
  assert.equal(lines.length, 2, '多轮终审逐条渲染');
  assert.match(
    lines[0],
    /\[2\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} final verdict=ready_with_fixes runId=89656ee2 findings=findings\/final-r1\.md note="修复后重审"/
  );
  assert.match(lines[1], /\[3\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} final verdict=ready runId=89656ee2( |$).*$/);
  assert.doesNotMatch(md, /finalVerdict=/, '紧凑形式：final finalVerdict=… 键名 stutter 不得出现');
  assert.doesNotMatch(md, new RegExp(FINAL_RUN_ID), '时间线显示 runId 短码（前 8 位）');
});

test('--help 的事件清单与参数说明含 final 与旗标集（记账语法不靠会话记忆）', (t) => {
  const r = ledger(['--help'], { cwd: os.tmpdir() });
  assert.equal(r.status, 0, r.stdout);
  assert.match(
    r.stdout,
    /^\s+final\s+--final-verdict\(ready\|ready_with_fixes\|not_ready\) --run-id <runId> \[--findings\] \[--note\]$/m
  );
  assert.match(r.stdout, /runId 必选/, '帮助必须说明 runId 为何必选，而不是只列旗标');
  assert.match(r.stdout, /终审/);
});

test('add final: reviewer=off 的运行终审照跑照记（final 不进流程形态快照）', (t) => {
  const f = makeFixture(t);
  f.git('checkout -q -b feat/demo');
  const init = initAll(f, {
    branch: 'feat/demo',
    'branch-base': 'main',
    'baseline-sha': f.baseline(),
    spec: '.scratch/demo/spec.md',
    'test-command': 'npm test',
    reviewer: 'off',
  });
  assert.equal(init.status, 0, init.stdout);
  const r = addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID });
  assert.equal(r.status, 0, `终审不随流程形态开关漂移：${r.stdout}`);
  assert.equal(readEvents(f).filter((e) => e.type === 'final').length, 1);
});

// ====================================================================
// 票 02：封账门（分层）与终审可见性——close 三态 / 头部 final: 行 / check 证据核验
// ====================================================================

const FINAL_RUN_ID_2 = 'f1cea05a-0d3b-4f8e-9a11-2c6b7d8e9f01';

// 两张任务票均实际合并、记账并完成清理，尚未终审/封账。
function completeRun(f) {
  initRun(f);
  let first;
  for (const num of ['01', '02']) {
    const { head, merge } = mergeTicket(f, num);
    first ??= { head, merge };
    assert.equal(addAll(f, 'dispatch', { ticket: num, key: `t-${num}`, 'run-id': '9ea3e64b' }).status, 0);
    assert.equal(addAll(f, 'settled', { ticket: num, round: '1', 'head-sha': head }).status, 0);
    assert.equal(addAll(f, 'verdict', { ticket: num, round: '1', verdict: 'approved' }).status, 0);
    assert.equal(addAll(f, 'merge', { ticket: num, 'head-sha': head, 'merge-sha': merge }).status, 0);
    writeTicketFile(f.dir, num, `完成票 ${num}`, { status: 'resolved' });
    f.git(`branch -D ticket-${num}`);
  }
  return first;
}

// 伪造平台证据：HOME 指向 fixture 目录。会话产物目录约定与审计工具同源——
//   <HOME>/.pi/agent/sessions/--<仓库路径各段以 '-' 连接>--/subagent-artifacts/<runId>_*
// 不传 repoDir = 连会话根都没有的 home（证据完全不可核验）；传了 repoDir 但不给 runIds =
// 目录在、该 runId 的产物不在（已被清理）。
function fakeHome(t, { repoDir = null, runIds = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (!repoDir) return home;
  const dir = path.join(
    home,
    '.pi/agent/sessions',
    `--${fs.realpathSync(repoDir).split(path.sep).filter(Boolean).join('-')}--`,
    'subagent-artifacts'
  );
  fs.mkdirSync(dir, { recursive: true });
  for (const id of runIds) {
    fs.writeFileSync(path.join(dir, `${id}_meta.json`), JSON.stringify({ agent: 'final-reviewer', exitCode: 0 }));
    fs.writeFileSync(path.join(dir, `${id}_output.md`), '# final review\n');
  }
  return home;
}

test('close 门：有 merge 无 final → 拒绝，拒绝消息同时列出票闭环缺口与终审缺口', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': '9ea3e64b' });
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' });
  addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  // 票 02 未闭环 + 尚无终审裁决：两个缺口必须出现在同一条拒绝消息里
  const r = addAll(f, 'close', {});
  assert.equal(r.status, 1);
  assert.match(r.stdout, /票 02/, '票闭环缺口照旧逐票列出');
  assert.match(r.stdout, /终审/, '终审缺口与票闭环缺口合并给出');
  assert.match(r.stdout, /final/, '拒绝消息给出补救动作（记账 final）');
  assert.ok(!readEvents(f).some((e) => e.type === 'close'), '被拒的 close 不得入账');
});

test('close 门：有 merge 无 final 且票已全闭环 → 仍拒绝（终审缺口单独成因）', (t) => {
  const f = makeFixture(t);
  completeRun(f);
  const r = addAll(f, 'close', {});
  assert.equal(r.status, 1, '封账门：有合并工作的运行须已有终审裁决入账');
  assert.match(r.stdout, /终审/);
  assert.doesNotMatch(r.stdout, /未闭环/, '票已全闭环，不应再报票闭环缺口');
  assert.ok(!readEvents(f).some((e) => e.type === 'close'));
});

test('close 门：最新 not_ready 拒绝正常完成，不采用旧 ready 或 notes 的放弃意图', (t) => {
  const f = makeFixture(t);
  completeRun(f);
  assert.equal(addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID }).status, 0);
  assert.equal(addAll(f, 'final', {
    'final-verdict': 'not_ready', 'run-id': FINAL_RUN_ID_2, note: '用户拍板放弃',
  }).status, 0);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  for (const flags of [{}, { outcome: 'completed' }]) {
    const r = addAll(f, 'close', flags);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /not_ready/);
    assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
  }
  assert.match(readLedger(f), /^state: running/m);
});

test('close 门：latest∈{ready, ready_with_fixes} → 正常放行、无终审警告', (t) => {
  for (const verdict of ['ready', 'ready_with_fixes']) {
    const f = makeFixture(t);
    completeRun(f);
    assert.equal(addAll(f, 'final', { 'final-verdict': 'not_ready', 'run-id': FINAL_RUN_ID_2 }).status, 0);
    const fin = addAll(f, 'final', { 'final-verdict': verdict, 'run-id': FINAL_RUN_ID });
    assert.equal(fin.status, 0, fin.stdout);
    const r = addAll(f, 'close', {});
    assert.equal(r.status, 0, r.stdout);
    assert.doesNotMatch(r.stdout, /⚠/, `latest=${verdict} 视为已过终审，不得有终审警告`);
    assert.equal(readEvents(f).filter((e) => e.type === 'final').length, 2);
  }
});

test('close 门：零 merge（全 escalate）无 final → 拒绝未完成票，不要求终审', (t) => {
  const f = makeFixture(t);
  initRun(f);
  for (const num of ['01', '02']) {
    assert.equal(addAll(f, 'escalate', { ticket: num }).status, 0);
  }
  const r = addAll(f, 'close', {});
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /票 01/);
  assert.match(r.stdout, /票 02/);
  assert.doesNotMatch(r.stdout, /终审|final/);
  assert.match(readLedger(f), /^state: running/m);
});

test('close 门：零 merge 但 latest=not_ready 也拒绝正常完成', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '01', '母票', { type: 'spec' });
  writeTicketFile(f.dir, '02', '不实施', { status: 'wontfix' });
  initRun(f);
  assert.equal(addAll(f, 'final', { 'final-verdict': 'not_ready', 'run-id': FINAL_RUN_ID }).status, 0);
  const r = addAll(f, 'close', {});
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /not_ready/);
  assert.match(readLedger(f), /^state: running/m);
});

test('台账头部 final: 行：多轮取最新裁决与 runId 短码；无 final 显示 none（与 pr: 行对称）', (t) => {
  const f = makeFixture(t);
  completeRun(f);
  let md = readLedger(f);
  assert.match(md, /^pr: [^\n]*\nfinal: none$/m, '无 final 事件时按最小形态显示 none，紧跟 pr: 行');

  addAll(f, 'final', { 'final-verdict': 'ready_with_fixes', 'run-id': FINAL_RUN_ID });
  md = readLedger(f);
  assert.match(md, /^final: ready_with_fixes \(89656ee2\)$/m, '短码取 runId 前 8 位');

  addAll(f, 'final', { 'final-verdict': 'not_ready', 'run-id': FINAL_RUN_ID_2 });
  md = readLedger(f);
  assert.match(md, /^final: not_ready \(f1cea05a\)$/m, '多轮终审一律取最新裁决');
  assert.doesNotMatch(md, /^final: .*89656ee2/m, '头部只显示最新一条裁决');
});

test('check 正路径：HOME 指向伪造平台证据 fixture → 证据可核验、零警告、退出码 0', (t) => {
  const f = makeFixture(t);
  completeRun(f);
  assert.equal(addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID }).status, 0);
  assert.equal(addAll(f, 'close', {}).status, 0);
  const home = fakeHome(t, { repoDir: f.dir, runIds: [FINAL_RUN_ID] });
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: home } });
  assert.equal(r.status, 0, r.stdout);
  assert.doesNotMatch(r.stdout, /⚠/, `证据在手时不得有任何警告：${r.stdout}`);
});

test('check 负路径：终审 runId 证据缺失/不可核验 → 一条警告、退出码 0（不误杀不可核验的账）', (t) => {
  const f = makeFixture(t);
  completeRun(f);
  assert.equal(addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID }).status, 0);
  assert.equal(addAll(f, 'close', {}).status, 0);

  // 目录在、该 runId 的产物不在（已被清理）
  const cleaned = fakeHome(t, { repoDir: f.dir });
  let r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: cleaned } });
  assert.equal(r.status, 0, `证据缺失不得影响退出码：${r.stdout}`);
  assert.equal((r.stdout.match(/⚠/g) ?? []).length, 1, '证据缺失逐条可见（此处一条）');
  assert.match(r.stdout, /终审/);
  assert.match(r.stdout, /89656ee2/, '警告点出是哪个 runId 的证据');

  // 连会话根都不存在（不可核验）
  const bare = fakeHome(t);
  r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: bare } });
  assert.equal(r.status, 0, `不可核验不得影响退出码：${r.stdout}`);
  assert.equal((r.stdout.match(/⚠/g) ?? []).length, 1, '不可核验逐条可见（此处一条）');
  assert.match(r.stdout, /终审/);
});

test('旧账兼容：无 final 事件的完整旧账（v=1 信封）build/check 零新增报错、零新增警告', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const { head, merge } = mergeTicket(f, '01');
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  writeTicketFile(f.dir, '02', 'README 速览', { status: 'escalated', blockedBy: '01' });
  // 手写工具升级前的旧账：v=1 信封、无 final 事件（升级后的脚本不得对它新增报错或警告）
  const ts = (i) => new Date(Date.UTC(2026, 8, 18, 3, i, 0)).toISOString();
  const legacy = [
    { v: 1, seq: 1, ts: ts(0), head: f.baseline(), type: 'init', payload: { branch: 'feat/demo', branchBase: 'main', baselineSha: f.baseline(), spec: '.scratch/demo/spec.md', testCommand: 'npm test', tracker: 'local' } },
    { v: 1, seq: 2, ts: ts(1), head, type: 'dispatch', payload: { ticket: '01', key: 't-01', runId: '9ea3e64b' } },
    { v: 1, seq: 3, ts: ts(2), head, type: 'settled', payload: { ticket: '01', round: 1, headSha: head } },
    { v: 1, seq: 4, ts: ts(3), head, type: 'verdict', payload: { ticket: '01', round: 1, verdict: 'approved' } },
    { v: 1, seq: 5, ts: ts(4), head: merge, type: 'merge', payload: { ticket: '01', headSha: head, mergeSha: merge } },
    { v: 1, seq: 6, ts: ts(5), head, type: 'escalate', payload: { ticket: '02', note: '两轮修复后仍 changes_requested' } },
    { v: 1, seq: 7, ts: ts(6), head, type: 'close', payload: {} },
  ];
  fs.writeFileSync(f.eventsPath, legacy.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const originalBytes = fs.readFileSync(f.eventsPath);
  const check = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: fakeHome(t) } });
  assert.equal(check.status, 0, `旧账 check 必须照旧零差异：${check.stdout}`);
  assert.doesNotMatch(check.stdout, /⚠/, '旧账不得新增警告');
  assert.doesNotMatch(check.stdout, /✗/, '旧账不得新增报错');

  const build = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: fakeHome(t) } });
  assert.equal(build.status, 0, build.stdout);
  assert.doesNotMatch(build.stdout, /⚠/, '旧账 build 不得新增警告');
  assert.doesNotMatch(build.stdout, /✗/, '旧账 build 不得新增报错');
  assert.match(build.stdout, /^state: complete/m);
  assert.match(build.stdout, /^final: none$/m, '旧账无 final 事件 → 头部按最小形态显示 none');
  assert.match(build.stdout, /账实一致/);
  assert.match(build.stdout, /^outcome: unknown（旧记录未记录结果）$/m);
  assert.match(build.stdout, /close outcome=unknown（旧记录未记录结果）/);
  assert.doesNotMatch(build.stdout, /^outcome: (completed|abandoned)/m);
  assert.deepEqual(fs.readFileSync(f.eventsPath), originalBytes, 'build/check 不追溯改写旧 close 的任何字节');
});

// ====================================================================
// 票 03：anomaly refSeq 联动与信封 v3
// ====================================================================

test('add anomaly --ref-seq N：正常入账（payload 含 refSeq），时间线渲染 ↩ ref-seq N；无 refSeq 行零变化', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const r = addAll(f, 'anomaly', {
    note: 'seq=2 的 dispatch 字段被 shell 变量污染；下一条 dispatch 为修正记录',
    'ref-seq': '2',
  });
  assert.equal(r.status, 0, r.stdout);
  const anomaly = readEvents(f).at(-1);
  assert.equal(anomaly.type, 'anomaly');
  assert.equal(anomaly.seq, 3);
  assert.equal(anomaly.v, 4, '信封版本随分类学演进（close outcome → v=4）');
  assert.equal(anomaly.payload.refSeq, '2', 'refSeq 指向既有事件序号（旗标值原样入账，与 round 同）');
  assert.match(anomaly.payload.note, /污染/);

  const md = readLedger(f);
  const line3 = md.split('\n').find((l) => l.startsWith('- [3] '));
  assert.ok(line3, '时间线应有 anomaly 行');
  assert.ok(
    line3.endsWith(
      'anomaly ↩ ref-seq 2 note=seq=2 的 dispatch 字段被 shell 变量污染；下一条 dispatch 为修正记录' +
        ' note="seq=2 的 dispatch 字段被 shell 变量污染；下一条 dispatch 为修正记录"'
    ),
    `补正链指针必须渲染在 anomaly 行上：${line3}`
  );

  // 不带 refSeq 的 anomaly：渲染与升级前逐字一致（默认 payload 展开形态原样保留）
  assert.equal(addAll(f, 'anomaly', { note: '无关异常，不指向任何事件' }).status, 0);
  const line4 = readLedger(f).split('\n').find((l) => l.startsWith('- [4] '));
  assert.ok(
    line4.endsWith('anomaly note=无关异常，不指向任何事件 note="无关异常，不指向任何事件"'),
    `无 refSeq 的行渲染零变化：${line4}`
  );
});

test('#15 anomaly 历史不阻止正常收尾，处置 notes 不改事件或覆盖明确校验', (t) => {
  const f = makeFixture(t);
  completeRun(f);
  const mergeSeq = readEvents(f).find((e) => e.type === 'merge').seq;
  assert.equal(addAll(f, 'anomaly', {
    note: '收尾核对曾失败，保留历史与证据', 'ref-seq': String(mergeSeq),
  }).status, 0);
  const history = fs.readFileSync(f.eventsPath);
  fs.writeFileSync(path.join(f.runtime, 'notes.md'), '核对已重跑，处置证据见 completion-check.log；不撤销历史异常。\n');
  // notes 不让当前票文件漂移变成已解决事实。
  writeTicketFile(f.dir, '01', '完成票 01', { status: 'claimed' });
  const drift = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(drift.status, 1, drift.stdout);
  assert.match(drift.stdout, /票 01 文件 Status 为 claimed，账上已有 merge（应 resolved）/);
  assert.deepEqual(fs.readFileSync(f.eventsPath), history);
  const invalidRef = addAll(f, 'anomaly', { note: 'notes 不能豁免非法引用', 'ref-seq': '999' });
  assert.equal(invalidRef.status, 1, invalidRef.stdout);
  assert.match(invalidRef.stdout, /refSeq=999 不小于当前序号/);
  assert.deepEqual(fs.readFileSync(f.eventsPath), history);
  writeTicketFile(f.dir, '01', '完成票 01', { status: 'resolved' });
  const check = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(check.status, 0, check.stdout);
  assert.match(check.stdout, /账实一致/);
  assert.equal(ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir }).status, 0);
  assert.deepEqual(fs.readFileSync(f.eventsPath), history, '处置与再生不更改 anomaly 或所引用事件');
  assert.equal(addAll(f, 'final', { 'final-verdict': 'not_ready', 'run-id': FINAL_RUN_ID }).status, 0);
  const beforeClose = fs.readFileSync(f.eventsPath);
  const denied = addAll(f, 'close', {});
  assert.equal(denied.status, 1, denied.stdout);
  assert.match(denied.stdout, /not_ready/);
  assert.deepEqual(fs.readFileSync(f.eventsPath), beforeClose);
  assert.equal(addAll(f, 'final', { 'final-verdict': 'ready', 'run-id': FINAL_RUN_ID_2 }).status, 0);
  const closed = addAll(f, 'close', {});
  assert.equal(closed.status, 0, closed.stdout);
  assert.match(readLedger(f), /^state: complete/m);
  assert.match(readLedger(f), /^outcome: completed$/m);
  assert.match(readLedger(f), /anomaly ↩ ref-seq 5 .*收尾核对曾失败/);
  assert.equal(readEvents(f).filter((e) => e.type === 'anomaly').length, 1);
  assert.equal(readEvents(f).find((e) => e.type === 'anomaly').payload.refSeq, String(mergeSeq));
  assert.ok(fs.readFileSync(f.eventsPath).subarray(0, history.length).equals(history), '旧历史原字节保留，只有正式裁决与 close 追加');
});

test('--help：anomaly 用法行含 --ref-seq，并说明 refSeq 指向既有事件的语义', (t) => {
  const r = ledger(['--help'], { cwd: os.tmpdir() });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^\s+anomaly\s+--note \[--ref-seq N\]$/m);
  assert.match(r.stdout, /refSeq/);
  assert.match(r.stdout, /正整数/);
  assert.match(r.stdout, /小于/);
});

test('add anomaly --ref-seq 三重拒绝：非正整数 / 不小于当前序号 / 绕过旗标 → 非零退出 + 中文原因 + 不入账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const before = readLedger(f);
  const base = ['add', 'anomaly', '--runtime-dir', f.runtime, '--note', '指向性异常'];
  const cases = [
    { name: '非正整数 0', args: [...base, '--ref-seq', '0'], reason: /refSeq 必须是正整数/ },
    { name: '非正整数（非数字）', args: [...base, '--ref-seq', 'abc'], reason: /refSeq 必须是正整数/ },
    { name: '不小于当前序号（自身序号）', args: [...base, '--ref-seq', '2'], reason: /refSeq=2 不小于当前序号 2/ },
    { name: '不小于当前序号（未来序号）', args: [...base, '--ref-seq', '99'], reason: /refSeq=99 不小于当前序号 2/ },
    { name: '绕过旗标', args: [...base, '--ref-seq', '1', '--force', 'true'], reason: /未知旗标 --force/ },
  ];
  for (const c of cases) {
    const r = ledger(c.args, { cwd: f.dir });
    assert.equal(r.status, 1, `${c.name} 必须被拒绝：${r.stdout}`);
    assert.match(r.stdout, /拒绝/, c.name);
    assert.match(r.stdout, c.reason, c.name);
  }
  assert.equal(readEvents(f).length, 1, '被拒的 anomaly 不得入账');
  assert.equal(readLedger(f), before, '被拒的记账不得触发台账再生');
});

test('add anomaly --ref-seq 指向不存在事件（事件流序号有洞）→ 拒绝 + 不入账；洞之外的既有事件仍可指向', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  // 手工制造序号洞（模拟 append-only 被破坏的账）：第二行 seq 2 → 3
  const events = readEvents(f);
  events[1].seq = 3;
  fs.writeFileSync(f.eventsPath, events.map((e) => JSON.stringify(e)).join('\n') + '\n');

  const before = readEvents(f);
  const r = addAll(f, 'anomaly', { note: '指向洞里的 seq 2', 'ref-seq': '2' });
  assert.equal(r.status, 1, `悬空 refSeq 必须拒绝：${r.stdout}`);
  assert.match(r.stdout, /拒绝/);
  assert.match(r.stdout, /refSeq=2 指向的事件不存在/);
  assert.deepEqual(readEvents(f), before, '被拒的 anomaly 不得入账');

  // 校验看的是「对应事件存在」而非「序号连续」：洞之外的既有事件照常可指向
  const ok = addAll(f, 'anomaly', { note: '指向 seq 3', 'ref-seq': '3' });
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(readEvents(f).at(-1).payload.refSeq, '3');
});

test('check 对账：refSeq 越界/悬空 → 账实差异；合法 refSeq 零差异', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  assert.equal(addAll(f, 'anomaly', { note: '污染留痕', 'ref-seq': '2' }).status, 0);

  const good = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(good.status, 0, `合法 refSeq 不得新增差异：${good.stdout}`);
  assert.match(good.stdout, /账实一致/);

  // 手改事件流：refSeq 指向未来序号（越界）——写点拒绝后的漏网之鱼靠 check 暴露
  const future = readEvents(f);
  future[2].payload.refSeq = 99;
  fs.writeFileSync(f.eventsPath, future.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const r1 = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r1.status, 1, `越界 refSeq 必须判为账实差异：${r1.stdout}`);
  assert.match(r1.stdout, /账实差异/);
  assert.match(r1.stdout, /第 3 行 anomaly 的 refSeq=99 不是指向既有事件/);
  assert.match(r1.stdout, /小于自身序号 3/);

  // 手改事件流：制造序号洞，refSeq 指向洞里（悬空）
  const holed = readEvents(f);
  holed[1].seq = 5;
  holed[2].payload.refSeq = 2;
  fs.writeFileSync(f.eventsPath, holed.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const r2 = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r2.status, 1, `悬空 refSeq 必须判为账实差异：${r2.stdout}`);
  assert.match(r2.stdout, /第 3 行 anomaly 的 refSeq=2 不是指向既有事件/);
});

test('旧账兼容：v=2 信封（含 final 事件、无 refSeq）的完整旧账 build/check 零新增差异', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const base = f.baseline();
  const { head, merge } = mergeTicket(f, '01');
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  writeTicketFile(f.dir, '02', 'README 速览', { status: 'escalated', blockedBy: '01' });
  // 手写升级前的旧账：v=2 信封（final 已入流）、anomaly 仍是散文时代形态（无 refSeq）
  const ts = (i) => new Date(Date.UTC(2026, 8, 20, 3, i, 0)).toISOString();
  const legacy = [
    { v: 2, seq: 1, ts: ts(0), head: base, type: 'init', payload: { branch: 'feat/demo', branchBase: 'main', baselineSha: base, spec: '.scratch/demo/spec.md', testCommand: 'npm test', tracker: 'local' } },
    { v: 2, seq: 2, ts: ts(1), head, type: 'dispatch', payload: { ticket: '01', key: 't-01', runId: '9ea3e64b' } },
    { v: 2, seq: 3, ts: ts(2), head, type: 'settled', payload: { ticket: '01', round: 1, headSha: head } },
    { v: 2, seq: 4, ts: ts(3), head, type: 'verdict', payload: { ticket: '01', round: 1, verdict: 'approved' } },
    { v: 2, seq: 5, ts: ts(4), head: merge, type: 'merge', payload: { ticket: '01', headSha: head, mergeSha: merge } },
    { v: 2, seq: 6, ts: ts(5), head, type: 'anomaly', payload: { note: '散文时代的异常留痕（无 refSeq）' } },
    { v: 2, seq: 7, ts: ts(6), head, type: 'final', payload: { finalVerdict: 'ready', runId: FINAL_RUN_ID } },
    { v: 2, seq: 8, ts: ts(7), head, type: 'escalate', payload: { ticket: '02' } },
    { v: 2, seq: 9, ts: ts(8), head, type: 'close', payload: {} },
  ];
  fs.writeFileSync(f.eventsPath, legacy.map((e) => JSON.stringify(e)).join('\n') + '\n');
  const home = fakeHome(t, { repoDir: f.dir, runIds: [FINAL_RUN_ID] });

  const check = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: home } });
  assert.equal(check.status, 0, `v=2 旧账 check 必须照旧零差异：${check.stdout}`);
  assert.doesNotMatch(check.stdout, /⚠/, 'v=2 旧账不得新增警告');
  assert.doesNotMatch(check.stdout, /✗/, 'v=2 旧账不得新增报错');

  const build = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir, env: { HOME: home } });
  assert.equal(build.status, 0, build.stdout);
  assert.doesNotMatch(build.stdout, /⚠/, 'v=2 旧账 build 不得新增警告');
  assert.doesNotMatch(build.stdout, /✗/, 'v=2 旧账 build 不得新增报错');
  assert.match(build.stdout, /^final: ready \(89656ee2\)$/m, 'v=2 的 final 事件照旧识别');
  assert.match(build.stdout, /账实一致/);
  assert.match(
    build.stdout,
    /\[6\] .* anomaly note=散文时代的异常留痕（无 refSeq） note="散文时代的异常留痕（无 refSeq）"$/m,
    '无 refSeq 的 anomaly 行渲染逐字不变（默认 payload 展开形态）'
  );
  assert.doesNotMatch(build.stdout, /↩/, '旧账不得凭空长出补正链指针');
});

// ====================================================================
// 票号空间：tracker 原生编号（ADR-0004，ticket 01）
// 归一化唯一转换点（normalizeTicket）：写入（--ticket / Blocked by 行）与核验（merge 令牌
// 提取）共用；四位以上 issue number 正常入账，1–9 号补零显示为 01–09，混位数按数值排序。
// ====================================================================

test('票号空间：四位以上的 tracker 原生票号正常归一化入账（payload 存归一形态）', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '1042', '大号票');
  initRun(f);
  const r = addAll(f, 'dispatch', { ticket: '1042', key: 't-1042', 'run-id': 'aaaaaaaa' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(readEvents(f).at(-1).payload.ticket, '1042', '写入侧：1042 经单一转换点入账为 1042');
  assert.match(r.stdout, /ticket=1042/);
});

test('票号空间：仍拒绝非数字与非法形态（非数字 / 小数 / 负数 / 超位数上限），拒绝不入账', (t) => {
  const f = makeFixture(t);
  initRun(f);
  for (const bad of ['abc', '1.5', '-1', '1234567']) {
    const r = addAll(f, 'dispatch', { ticket: bad, key: 't-bad', 'run-id': 'aaaaaaaa' });
    assert.equal(r.status, 1, `非法票号 ${bad} 必须被拒`);
    assert.match(r.stdout, /票号数字/);
  }
  assert.equal(readEvents(f).length, 1, '只有 init 一条——被拒载荷全部不入账');
});

test('票号空间：1–9 号补零为 07 形态，读写同过一个转换点自洽（令牌 7 核验归一为票 07）', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '7', '单号票');
  initRun(f);
  const r = addAll(f, 'dispatch', { ticket: '7', key: 't-7', 'run-id': 'aaaaaaaa' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(readEvents(f).at(-1).payload.ticket, '07', '写入侧：--ticket 7 归一为 07');
  // 核验侧同一转换点：git 历史里未补零的 ticket-7 令牌经归一化后与账上的 07 对上
  mergeTicket(f, '7'); // 故意不记 merge 事件 → 对账必须报这条未入账合并
  const r2 = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /git 有票 07 的合并提交/, '令牌 7 与事件 ticket=07 同经归一化对上');
  const md = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(md.status, 0, md.stdout);
  assert.match(md.stdout, /\| 07 \| 单号票 \|/, '补零显示：表格行 ticket 列为 07');
});

test('票号空间：票表与前沿按数值排序——混位数（01 / 02 / 205 / 1042）顺序正确、Blocked by 多位号原样显示', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '1042', '大号票', { blockedBy: '205' });
  writeTicketFile(f.dir, '205', '中号票', { blockedBy: '02' });
  initRun(f);
  addAll(f, 'dispatch', { ticket: '1042', key: 'k1', 'run-id': 'aaaaaaaa' });
  addAll(f, 'dispatch', { ticket: '02', key: 'k2', 'run-id': 'bbbbbbbb' });
  addAll(f, 'dispatch', { ticket: '205', key: 'k3', 'run-id': 'cccccccc' });
  const r = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, r.stdout);
  const rows = r.stdout
    .split('\n')
    .filter((l) => /^\| \d+ \|/.test(l))
    .map((l) => /^\| (\d+) \|/.exec(l)[1]);
  assert.deepEqual(rows, ['01', '02', '205', '1042'], '数值序——字典序会把 1042 排在 02 与 205 之间');
  assert.match(r.stdout, /\| 1042 \| 大号票 \| claimed \| 205 \|/, 'blockedBy 的多位号引用原样显示');
});

test('票号空间：多位号 merge 全生命周期——令牌核验通过、check 扫描同归一（账实一致）', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '1042', '大号票');
  initRun(f);
  addAll(f, 'dispatch', { ticket: '1042', key: 'k1', 'run-id': 'aaaaaaaa' });
  f.git('checkout -q -b ticket-1042');
  const head = step(f, 'work 1042');
  f.git('checkout -q feat/demo');
  f.git('merge --no-ff -q -m "Merge ticket-1042: 大号票" ticket-1042');
  const merge = f.git('rev-parse HEAD');
  addAll(f, 'settled', { ticket: '1042', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '1042', round: '1', verdict: 'approved' });
  const ok = addAll(f, 'merge', { ticket: '1042', 'head-sha': head, 'merge-sha': merge });
  assert.equal(ok.status, 0, ok.stdout);
  // 按协议收尾（关票 + 删分支）后：check 对 ticket-1042 令牌扫描归一为票 1042，账实一致
  writeTicketFile(f.dir, '1042', '大号票', { status: 'resolved' });
  f.git('branch -D ticket-1042');
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 0, r.stdout);
});

test('票号空间：merge 门对多位号照旧执法——信息令牌缺失（ticket-104 ≠ 票 1042）→ 矛盾拒绝', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '1042', '大号票');
  initRun(f);
  addAll(f, 'dispatch', { ticket: '1042', key: 'k1', 'run-id': 'aaaaaaaa' });
  f.git('checkout -q -b ticket-1042');
  const head = step(f, 'work 1042');
  f.git('checkout -q feat/demo');
  f.git('merge --no-ff -q -m "Merge ticket-104: 少一位" ticket-1042');
  const merge = f.git('rev-parse HEAD');
  addAll(f, 'settled', { ticket: '1042', round: '1', 'head-sha': head });
  addAll(f, 'verdict', { ticket: '1042', round: '1', verdict: 'approved' });
  const bad = addAll(f, 'merge', { ticket: '1042', 'head-sha': head, 'merge-sha': merge });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /ticket-1042 令牌/);
  assert.equal(readEvents(f).filter((e) => e.type === 'merge').length, 0);
});

test('票号空间：未入账合并扫描对多位号提取正确（ticket-205 历史提交 → 差异点名票 205）', (t) => {
  const f = makeFixture(t);
  writeTicketFile(f.dir, '205', '中号票');
  initRun(f);
  f.git('checkout -q -b ticket-205');
  step(f, 'work 205');
  f.git('checkout -q feat/demo');
  f.git('merge --no-ff -q -m "Merge ticket-205: 中号票" ticket-205');
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /git 有票 205 的合并提交/, '四位以下的多位号同样被扫描提取并点名');
});

// ====================================================================
// 票集边界旗标（票 04）：init --tickets 可选票号清单——三层兜底的兜底层，
// init 时冻结 run 的票集边界防中途偷加票。接缝①：旗标形态用例直喂 parseFlags
// 纯函数；接受/冻结/对账行为走 CLI 黑盒（既有缝，fixture 仓）。
// ====================================================================

test('票集边界：--tickets 接受并归一化入账（去重 + 数值排序），台账头部与时间线如实渲染', (t) => {
  const f = makeFixture(t);
  const r = initRun(f, { tickets: '02, 01,1' });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(readEvents(f)[0].payload.tickets, '01,02', 'payload 存归一形态的逗号串');
  const md = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(md.status, 0, md.stdout);
  assert.match(md.stdout, /tickets: 01,02/, '头部有 tickets 行（冻结边界可见）');
  assert.match(md.stdout, /tickets=01,02/, '时间线 init 行如实渲染旗标');
});

test('票集边界：旗标可选——旧形态（无 --tickets）零行为变化，台账无 tickets 行', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const md = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(md.status, 0, md.stdout);
  assert.doesNotMatch(md.stdout, /tickets:/, '无旗标不渲染 tickets 行');
  assert.doesNotMatch(md.stdout, /tickets=/, '时间线无旗标键');
});

test('票集边界：旗标形态非法一律拒绝——非数字 / 超 6 位 / 全空段 / 混入非法项，init 不入账', (t) => {
  const f = makeFixture(t);
  for (const bad of ['abc', '1234567', ',,', '01,x']) {
    const r = initAll(f, {
      branch: 'feat/demo',
      'branch-base': 'main',
      'baseline-sha': f.baseline(),
      spec: '.scratch/demo/spec.md',
      'test-command': 'npm test',
      tickets: bad,
    });
    assert.equal(r.status, 1, `--tickets ${bad} 必须被拒`);
    assert.match(r.stdout, /票号列表/);
  }
  assert.ok(!fs.existsSync(f.eventsPath), 'init 全部被拒——事件流从未产生');
});

test('票集边界：冻结执法——边界外的票 dispatch / escalate 被拒（中途偷加票被拒），边界内照常', (t) => {
  const f = makeFixture(t);
  initRun(f, { tickets: '01,02' });
  const ok = addAll(f, 'dispatch', { ticket: '02', key: 't-02', 'run-id': 'bbbbbbbb' });
  assert.equal(ok.status, 0, ok.stdout);
  const bad = addAll(f, 'dispatch', { ticket: '03', key: 't-03', 'run-id': 'cccccccc' });
  assert.equal(bad.status, 1, '边界外的票不得派发');
  assert.match(bad.stdout, /票集边界/);
  assert.match(bad.stdout, /01,02/);
  const esc = addAll(f, 'escalate', { ticket: '1042' });
  assert.equal(esc.status, 1, '边界外的票同样不得升级');
  assert.match(esc.stdout, /票集边界/);
  assert.equal(readEvents(f).filter((e) => e.type !== 'init').length, 1, '被拒载荷全部不入账');
});

test('票集边界：对账盯住票文件——冻结后新出现的票文件报边界差异；无冻结的旧形态不报', (t) => {
  const f = makeFixture(t);
  initRun(f, { tickets: '01,02' });
  writeTicketFile(f.dir, '03', '偷加票');
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /票集边界外/);
  const f2 = makeFixture(t);
  initRun(f2);
  writeTicketFile(f2.dir, '03', '普通新票');
  const r2 = ledger(['check', '--runtime-dir', f2.runtime], { cwd: f2.dir });
  assert.equal(r2.status, 0, r2.stdout, '无旗标 = 无冻结边界，票文件照旧枚举');
});

test('票集边界：对账兼住事件流——冻结后账上出现边界外票报差异；无冻结时只报既有缺文件差异', (t) => {
  const f = makeFixture(t);
  initRun(f, { tickets: '01,02' });
  const head = f.baseline();
  fs.appendFileSync(
    f.eventsPath,
    JSON.stringify({ v: 3, seq: 2, ts: new Date().toISOString(), head, type: 'dispatch', payload: { ticket: '03', key: 't-03', runId: 'aaaaaaaa' } }) + '\n'
  );
  const r = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /票集边界内/);
  const f2 = makeFixture(t);
  initRun(f2);
  fs.appendFileSync(
    f2.eventsPath,
    JSON.stringify({ v: 3, seq: 2, ts: new Date().toISOString(), head: f2.baseline(), type: 'dispatch', payload: { ticket: '03', key: 't-03', runId: 'aaaaaaaa' } }) + '\n'
  );
  const r2 = ledger(['check', '--runtime-dir', f2.runtime], { cwd: f2.dir });
  assert.equal(r2.status, 1);
  assert.match(r2.stdout, /票文件缺失/, '无冻结时维持既有对账口径');
  assert.doesNotMatch(r2.stdout, /票集边界/);
});

test('票集边界：旗标形态纯函数档——parseFlags 对 tickets 的接受 / 归一 / 拒绝三档', (t) => {
  const { parseFlags } = require('../scripts/ledger-schema.js');
  const ok = parseFlags(['--tickets', '02, 01,1'], 'init');
  assert.ok(
    ok.errors.every((e) => /缺少必选参数/.test(e)),
    `tickets 本身不产生错误（其余为缺必选参数档）：${ok.errors.join('; ')}`
  );
  assert.equal(ok.payload.tickets, '01,02', '归一 + 去重 + 数值排序的规范逗号串');
  const rejected = parseFlags(['--tickets', '01,x'], 'init');
  assert.ok(
    rejected.errors.some((e) => /票号列表/.test(e)),
    `非法形态被拒：${rejected.errors.join('; ')}`
  );
  // 旗标不属于其他事件类型：dispatch 上给 --tickets 照样被拒
  const stray = parseFlags(['--ticket', '01', '--key', 'k', '--run-id', 'aaaaaaaa', '--tickets', '01'], 'dispatch');
  assert.equal(stray.errors.length, 1);
  assert.match(stray.errors[0], /不属于事件 dispatch/);
});

// ====================================================================
// tracker 快照（tracker=github）：真相层枚举零形态分叉
// ——快照票文件即"票文件"（spec 明文），dirname(spec)/issues/ 枚举对快照同样生效
// ====================================================================

function writeSnapshotLayout(dir, runtimeSlug = 'demo') {
  const tracker = path.join(dir, '.pi/matt-implement', runtimeSlug, 'tracker');
  fs.mkdirSync(path.join(tracker, 'issues'), { recursive: true });
  fs.writeFileSync(
    path.join(tracker, 'spec.md'),
    '# Spec: github 一等公民\n\nSource: https://github.com/o/r/issues/1040\n\n**Status:** ready-for-agent\n\n**Type:** spec\n'
  );
  fs.writeFileSync(
    path.join(tracker, 'issues', '1042-snapshot-a.md'),
    '# 1042: 快照票甲\n\n**Status:** ready-for-agent\n\n**Blocked by:** —\n'
  );
  fs.writeFileSync(
    path.join(tracker, 'issues', '1043-snapshot-b.md'),
    '# 1043: 快照票乙\n\n**Status:** resolved\n\n**Blocked by:** 1042\n'
  );
  return tracker;
}

function initGithubRun(f, extra = {}) {
  f.git('checkout -q -b feat/demo');
  const r = initAll(f, {
    branch: 'feat/demo',
    'branch-base': 'main',
    'baseline-sha': f.baseline(),
    spec: '.pi/matt-implement/demo/tracker/spec.md',
    'test-command': 'npm test',
    ...extra,
  });
  assert.equal(r.status, 0, r.stdout);
  return r;
}

test('tracker=github 快照：init --spec 指向快照 spec.md → 票表按快照票文件再生，枚举不降级', (t) => {
  const f = makeFixture(t, { tickets: false, trackerDoc: 'issue-tracker-github.md' });
  writeSnapshotLayout(f.dir);
  const r = initGithubRun(f);
  assert.equal(JSON.parse(fs.readFileSync(f.eventsPath, 'utf8')).payload.tracker, 'github', '识别结果（github 范本）驱动 init 的 tracker 字段');
  assert.doesNotMatch(r.stdout, /仅支持本地/, '记账时刻不得出现失实降级警告');

  const build = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(build.status, 0, build.stdout);
  assert.match(build.stdout, /tracker: github/);
  assert.match(build.stdout, /\| 1042 \| 快照票甲 \|/, '快照票文件进票表——对账强度与 local 等价');
  assert.match(build.stdout, /\| 1043 \| 快照票乙 \|/, '多位号快照票同样进票表');
  assert.match(build.stdout, /^spec: \.pi\/matt-implement\/demo\/tracker\/spec\.md$/m, 'init --spec 如实展示（即快照的 spec.md）');
  assert.doesNotMatch(build.stdout, /仅支持本地 markdown tracker 枚举/, '失实文案已修——快照不再是枚举死角');

  // 对账走同一真相层：快照票文件的 Status 漂移逐条可见（账上无 merge 的 resolved 票）
  const check = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(check.status, 1);
  assert.match(check.stdout, /票 1043 文件 Status 为 resolved，账上无 merge\/escalate 事件/);
  assert.doesNotMatch(check.stdout, /仅支持本地/);
});

test('tracker=github 快照：封账门同样吃快照票文件——未闭环快照票阻塞封账，spec 母票豁免', (t) => {
  const f = makeFixture(t, { tickets: false, trackerDoc: 'issue-tracker-github.md' });
  writeSnapshotLayout(f.dir);
  initGithubRun(f);
  const close = addAll(f, 'close', {});
  assert.equal(close.status, 1, '未闭环的快照票必须阻塞封账');
  assert.match(close.stdout, /票 1042/, '快照票文件即票文件——封账门逐票列出');
  assert.match(close.stdout, /票 1043/);
});

test('#16 显式 abandoned：未完成票可封账，不补 final/escalate、不改票状态', (t) => {
  const f = makeFixture(t);
  initRun(f);
  const ticketPath = path.join(f.dir, '.scratch/demo/issues/01-x.md');
  const ticketBefore = fs.readFileSync(ticketPath, 'utf8');
  const history = fs.readFileSync(f.eventsPath, 'utf8');
  const r = addAll(f, 'close', { outcome: 'abandoned', note: '用户明确放弃' });
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(readEvents(f).map((e) => e.type), ['init', 'close']);
  assert.equal(readEvents(f).at(-1).payload.outcome, 'abandoned');
  assert.ok(fs.readFileSync(f.eventsPath, 'utf8').startsWith(history));
  assert.equal(fs.readFileSync(ticketPath, 'utf8'), ticketBefore);
  assert.match(readLedger(f), /^state: complete/m);
  assert.match(readLedger(f), /^outcome: abandoned/m);
  assert.match(readLedger(f), /close outcome=abandoned note="用户明确放弃"/);
});

test('#16 新 close 省略 outcome 写 completed，显式 completed 同义；空任务运行无需 final', (t) => {
  for (const flags of [{}, { outcome: 'completed' }]) {
    const f = makeFixture(t);
    writeTicketFile(f.dir, '01', '不实施', { status: 'wontfix' });
    writeTicketFile(f.dir, '02', '已解决研究', { status: 'resolved', type: 'research' });
    initRun(f);
    const r = addAll(f, 'close', flags);
    assert.equal(r.status, 0, r.stdout);
    assert.equal(readEvents(f).at(-1).payload.outcome, 'completed');
    assert.match(readLedger(f), /^outcome: completed$/m);
    assert.match(readLedger(f), /close outcome=completed/);
    assert.equal(readEvents(f).filter((e) => e.type === 'final').length, 0);
  }
});

test('#16 abandoned 豁免终审：有 merge 无 final 和 latest not_ready 都可退出', (t) => {
  for (const finalVerdict of [null, 'not_ready']) {
    const f = makeFixture(t);
    initRun(f);
    const { head, merge } = mergeTicket(f, '01');
    assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' }).status, 0);
    assert.equal(addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge }).status, 0);
    if (finalVerdict) {
      assert.equal(addAll(f, 'final', { 'final-verdict': finalVerdict, 'run-id': FINAL_RUN_ID }).status, 0);
    }
    const r = addAll(f, 'close', { outcome: 'abandoned' });
    assert.equal(r.status, 0, r.stdout);
    assert.equal(readEvents(f).at(-1).payload.outcome, 'abandoned');
    assert.equal(readEvents(f).filter((e) => e.type === 'final').length, finalVerdict ? 1 : 0);
    assert.equal(readEvents(f).filter((e) => e.type === 'escalate').length, 0);
    assert.match(fs.readFileSync(path.join(f.dir, '.scratch/demo/issues/02-x.md'), 'utf8'), /Status:\*\* ready-for-agent/);
    assert.match(readLedger(f), /^outcome: abandoned$/m);
  }
});

test('#16 abandoned 仍拒绝未初始化和非法输入，拒绝不落盘', (t) => {
  const f = makeFixture(t);
  const early = addAll(f, 'close', { outcome: 'abandoned' });
  assert.equal(early.status, 1, early.stdout);
  assert.match(early.stdout, /未初始化/);
  assert.ok(!fs.existsSync(f.eventsPath));
  initRun(f);
  const before = fs.readFileSync(f.eventsPath, 'utf8');
  for (const flags of [
    { outcome: 'abandon' }, { outcome: 'ready' }, { outcome: '' },
    { outcome: 'abandoned', ticket: '01' }, { outcome: 'abandoned', force: 'true' },
  ]) {
    const r = addAll(f, 'close', flags);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /outcome|ticket|force/);
    assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), before);
  }
});

test('#16 help 区分 completed 默认与显式 abandoned，同步 abandon 成功后指向 abandoned', (t) => {
  const r = ledger(['--help'], { cwd: os.tmpdir() });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /close\s+\[--outcome\(completed\|abandoned\)\]/);
  assert.match(r.stdout, /缺省 completed/);
  assert.match(r.stdout, /abandon[^\n]*close --outcome abandoned/);
});

// #14 的缝仍是 CLI/git/票事实；此合成轨迹不证明编排器会自主派发 agent 或作出冷恢复判断。
test('#14 未入账合并恢复：集成红→证据/build/check 非零→验证绿→正常 merge 记账/票完成/check', (t) => {
  const f = makeFixture(t);
  fs.writeFileSync(path.join(f.dir, 'integration.test.js'), [
    "const { test } = require('node:test');",
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "test('merged work satisfies integration contract', () => {",
    "  assert.equal(fs.readFileSync('work-01.txt', 'utf8'), '01\\nvalidated\\n');",
    '});',
    '',
  ].join('\n'));
  sh(f.dir, 'git add integration.test.js && git commit -qm "Add integration contract"');
  initRun(f, { 'test-command': 'node --test integration.test.js' });
  writeTicketFile(f.dir, '01', '自检基线', { status: 'claimed' });
  assert.equal(addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': '9ea3e64b' }).status, 0);
  const { head, merge } = mergeTicket(f, '01');
  assert.equal(addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': head }).status, 0);
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' }).status, 0);
  const history = fs.readFileSync(f.eventsPath, 'utf8');
  const ticketPath = path.join(f.dir, '.scratch/demo/issues/01-x.md');
  const ticketBefore = fs.readFileSync(ticketPath, 'utf8');
  // 子进程是独立的 fixture 验证命令，不继承外层 node:test 的递归运行标记。
  const validationEnv = { ...process.env };
  delete validationEnv.NODE_TEST_CONTEXT;
  const validate = () => spawnSync(process.execPath, ['--test', 'integration.test.js'], {
    cwd: f.dir, encoding: 'utf8', env: validationEnv,
  });
  const red = validate();
  assert.equal(red.status, 1, red.stdout + red.stderr);
  assert.match(red.stdout + red.stderr, /AssertionError|ERR_ASSERTION/);
  fs.writeFileSync(path.join(f.runtime, 'integration-red.log'), red.stdout + red.stderr);
  fs.writeFileSync(path.join(f.runtime, 'notes.md'),
    `Actual merge ${merge} is pending integration validation. See integration-red.log; recover only this difference.\n`);

  // 新进程重建事实，不通过提前记 merge / 完成票把暂停时的差异变绿。
  const built = ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(built.status, 0, built.stdout);
  const pendingDiff = `git 有票 01 的合并提交 ${merge.slice(0, 7)}，事件流无 merge 事件`;
  assert.ok(built.stdout.includes(pendingDiff), built.stdout);
  const pending = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(pending.status, 1, pending.stdout);
  assert.match(pending.stdout, /1 处账实差异/);
  assert.ok(pending.stdout.includes(`1. ${pendingDiff}`), pending.stdout);
  assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), history);
  assert.equal(fs.readFileSync(ticketPath, 'utf8'), ticketBefore);

  // 仅在 fixture 主 feature 树中修复实际集成条件，保留测试与原 merge；不模拟 CLI 派 agent。
  fs.writeFileSync(path.join(f.dir, 'work-01.txt'), '01\nvalidated\n');
  sh(f.dir, 'git add work-01.txt && git commit -qm "Fix integration validation"');
  const green = validate();
  assert.equal(green.status, 0, green.stdout + green.stderr);
  fs.writeFileSync(path.join(f.runtime, 'integration-green.log'), green.stdout + green.stderr);
  const stillPending = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(stillPending.status, 1, stillPending.stdout);
  assert.equal(stillPending.stdout, pending.stdout, '验证绿也不隐去未记账合并差异');
  assert.equal(fs.readFileSync(f.eventsPath, 'utf8'), history);
  assert.equal(fs.readFileSync(ticketPath, 'utf8'), ticketBefore);

  const recorded = addAll(f, 'merge', { ticket: '01', 'head-sha': head, 'merge-sha': merge });
  assert.equal(recorded.status, 0, recorded.stdout);
  const beforeCleanup = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(beforeCleanup.status, 1, beforeCleanup.stdout);
  assert.match(beforeCleanup.stdout, /2 处账实差异/);
  assert.match(beforeCleanup.stdout, /票 01 文件 Status 为 claimed，账上已有 merge（应 resolved）/);
  assert.match(beforeCleanup.stdout, /票 01 已合并但分支 ticket-01 仍存在（应清理）/);
  assert.doesNotMatch(beforeCleanup.stdout, /事件流无 merge 事件/);
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  f.git('branch -D ticket-01');
  assert.equal(ledger(['build', '--runtime-dir', f.runtime], { cwd: f.dir }).status, 0);
  const checked = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(checked.status, 0, checked.stdout);
  assert.match(checked.stdout, /账实一致/);
  assert.deepEqual(readEvents(f).map((e) => e.type), ['init', 'dispatch', 'settled', 'verdict', 'merge']);
  assert.ok(fs.readFileSync(f.eventsPath, 'utf8').startsWith(history));
  assert.equal(readEvents(f).at(-1).payload.mergeSha, merge);
  assert.match(readLedger(f), /^state: running/m);
  assert.match(fs.readFileSync(path.join(f.dir, '.scratch/demo/issues/02-x.md'), 'utf8'), /Status:\*\* ready-for-agent/);
});

// ====================================================================
// 票 01：run 级票分支前缀 —— check 按 <prefix>/ticket-NN 判分支存在性
// ====================================================================

test('check（带 branchPrefix）：按 <prefix>/ticket-NN 判存在性——缺失报差异、存在则账实一致', (t) => {
  const f = makeFixture(t);
  initRun(f, { 'branch-prefix': 'run-a' });
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const sha = step(f, 'work');
  // 只建裸 ticket-01：带前缀的 run 不该认它（这正是并发互踩的防线）
  f.git(`branch ticket-01 ${sha}`);
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': sha });

  const bare = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(bare.status, 1, '裸 ticket-01 不算本 run 的票分支');
  assert.match(bare.stdout, /票 01 未合并但分支 run-a\/ticket-01 不存在/);

  f.git(`branch run-a/ticket-01 ${sha}`);
  f.git('branch -D ticket-01');
  const ok = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(ok.status, 0, `带前缀分支存在时应账实一致：${ok.stdout}`);
});

test('check（带 branchPrefix）：已合并但带前缀分支仍存在 → 差异（应清理）', (t) => {
  const f = makeFixture(t);
  initRun(f, { 'branch-prefix': 'run-a' });
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  // 票分支上的真实提交（不在 feat/demo 上，否则 --no-ff 合并退化为 up-to-date）
  f.git('checkout -q -b run-a/ticket-01 feat/demo');
  const sha = step(f, 'work');
  f.git('checkout -q feat/demo');
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': sha });
  f.git('merge --no-ff -q -m "Merge ticket-01: done" run-a/ticket-01');
  const merge = f.git('rev-parse HEAD');
  assert.equal(addAll(f, 'verdict', { ticket: '01', round: '1', verdict: 'approved' }).status, 0);
  writeTicketFile(f.dir, '01', '自检基线', { status: 'resolved' });
  const merged = addAll(f, 'merge', { ticket: '01', 'head-sha': sha, 'merge-sha': merge });
  assert.equal(merged.status, 0, merged.stdout);

  const still = ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir });
  assert.equal(still.status, 1);
  assert.match(still.stdout, /票 01 已合并但分支 run-a\/ticket-01 仍存在（应清理）/);

  f.git('branch -D run-a/ticket-01');
  assert.equal(ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir }).status, 0);
});

test('check（无 branchPrefix）：仍按裸 ticket-NN 判存在性（历史账本零变化）', (t) => {
  const f = makeFixture(t);
  initRun(f);
  addAll(f, 'dispatch', { ticket: '01', key: 't-01', 'run-id': 'aaaaaaaa' });
  const sha = step(f, 'work');
  f.git(`branch ticket-01 ${sha}`);
  addAll(f, 'settled', { ticket: '01', round: '1', 'head-sha': sha });
  assert.equal(ledger(['check', '--runtime-dir', f.runtime], { cwd: f.dir }).status, 0);
});
