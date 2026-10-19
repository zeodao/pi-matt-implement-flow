'use strict';

// 票 01：run 级票分支前缀的纯函数面——TICKET_BRANCH 的可选前缀、branchPrefixOf 的三态
// 读取、schema 的形态档单一转换点，以及并发不变式（不同 run 的票分支名互不相同）。
// 不做 IO、不起进程：ref 命名空间隔离的正确性全在这三个纯函数里。

const { test } = require('node:test');
const assert = require('node:assert/strict');

const core = require('../scripts/ledger-core');
const schema = require('../scripts/ledger-schema');

// ====================================================================
// TICKET_BRANCH：无前缀逐字节不变，有前缀落 refs/heads/<prefix>/ticket-NN
// ====================================================================

test('TICKET_BRANCH：省略前缀 → 裸 ticket-NN（历史形态零变化）', () => {
  assert.equal(core.TICKET_BRANCH('01'), 'ticket-01');
  assert.equal(core.TICKET_BRANCH('01', ''), 'ticket-01', '空串前缀等同省略');
});

test('TICKET_BRANCH：带前缀 → <prefix>/ticket-NN（单个 ref 路径段 + 票分支）', () => {
  assert.equal(core.TICKET_BRANCH('01', 'eval-client-envelope'), 'eval-client-envelope/ticket-01');
  assert.equal(core.TICKET_BRANCH('1042', 'run-7'), 'run-7/ticket-1042', '多位票号同样只是拼尾');
});

// ====================================================================
// branchPrefixOf：有前缀 / 无该键 / 无 init 三态
// ====================================================================

test('branchPrefixOf：init 带 branchPrefix → 前缀', () => {
  const events = [{ type: 'init', payload: { branchPrefix: 'eval-client-envelope' } }];
  assert.equal(core.branchPrefixOf(events), 'eval-client-envelope');
});

test('branchPrefixOf：init 无该键 → 空串（旧账本 / 未传旗标的 run）', () => {
  assert.equal(core.branchPrefixOf([{ type: 'init', payload: { branch: 'feat/x' } }]), '');
});

test('branchPrefixOf：无 init（空事件流 / 降级再生）→ 空串', () => {
  assert.equal(core.branchPrefixOf([]), '');
  assert.equal(core.branchPrefixOf([{ type: 'dispatch', payload: { ticket: '01' } }]), '');
});

test('branchPrefixOf：手改成非法形态的坏值 → 按无前缀处理（不凭空造 ref）', () => {
  for (const bad of ['bad/prefix', '-x', '.x', 'a..b', 'a b']) {
    assert.equal(
      core.branchPrefixOf([{ type: 'init', payload: { branchPrefix: bad } }]),
      '',
      `${bad} 不是单个合法 ref 路径段`
    );
  }
});

// ====================================================================
// schema：branchPrefix 的形态档单一转换点
// ====================================================================

test('normalizeBranchPrefix：合法形态原样返回', () => {
  for (const good of ['a', 'A1', 'eval-client-envelope', 'run.2_x-3']) {
    assert.equal(schema.normalizeBranchPrefix(good), good);
  }
});

test('normalizeBranchPrefix：非法形态一律 null（含 / 空格 .. 与非字母数字开头）', () => {
  for (const bad of ['a/b', 'a b', 'a..b', '-x', '.x', '_x', '', null, undefined]) {
    assert.equal(schema.normalizeBranchPrefix(bad), null, `${String(bad)} 应被拒`);
  }
});

test('validateInitPayload：branchPrefix 合法则归一入载荷，非法则拒绝并给原因', () => {
  const base = {
    branch: 'feat/x',
    branchBase: 'main',
    baselineSha: 'abcdef1',
    spec: 'spec.md',
    testCommand: 'npm test',
    tracker: 'local',
  };
  const ok = schema.validateInitPayload({ ...base, branchPrefix: 'eval-client-envelope' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.payload.branchPrefix, 'eval-client-envelope');

  const bad = schema.validateInitPayload({ ...base, branchPrefix: 'eval/client' });
  assert.equal(bad.errors.length, 1);
  assert.match(bad.errors[0], /branchPrefix/);
  assert.match(bad.errors[0], /单个 ref 路径段/);
});

test('validateInitPayload：省略 branchPrefix → 载荷不带该键（逐字节不变的默认形态）', () => {
  const { payload, errors } = schema.validateInitPayload({
    branch: 'feat/x',
    branchBase: 'main',
    baselineSha: 'abcdef1',
    spec: 'spec.md',
    testCommand: 'npm test',
    tracker: 'local',
  });
  assert.deepEqual(errors, []);
  assert.equal(Object.hasOwn(payload, 'branchPrefix'), false);
});

// ====================================================================
// 并发不变式：不同 run 的票分支名互不相同（本票的存在理由）
// ====================================================================

test('并发不变式：两条各带不同 branchPrefix 的事件流，其票分支名互不相同', () => {
  const runA = [{ type: 'init', payload: { branchPrefix: 'run-a' } }];
  const runB = [{ type: 'init', payload: { branchPrefix: 'run-b' } }];
  for (const num of ['01', '02', '1042']) {
    const a = core.TICKET_BRANCH(num, core.branchPrefixOf(runA));
    const b = core.TICKET_BRANCH(num, core.branchPrefixOf(runB));
    assert.notEqual(a, b, `票 ${num} 的两个 run 分支名不得相同`);
    assert.notEqual(a, `ticket-${num}`, '带前缀的 run 不再落在裸 ref 上');
  }
});

test('并发不变式：一条带前缀、一条不带 → 同样互不相同', () => {
  const prefixed = [{ type: 'init', payload: { branchPrefix: 'run-a' } }];
  const legacy = [{ type: 'init', payload: {} }];
  assert.notEqual(
    core.TICKET_BRANCH('01', core.branchPrefixOf(prefixed)),
    core.TICKET_BRANCH('01', core.branchPrefixOf(legacy))
  );
});
