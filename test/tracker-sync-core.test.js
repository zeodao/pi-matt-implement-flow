'use strict';

// 票 02：工单转写纯函数——tracker issue 表示 → local 同构票文件文本。
// 接缝②（spec 已定）：tracker 同步核心纯函数面。纯函数直喂，无 IO、无网络；
// 测外部行为：三张映射表（状态 / 类型 / blocking）的映射矩阵、spec 母票标记、
// Source 行、转写产物的逐字节确定性与拒绝面。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const sync = require('../scripts/tracker-sync-core');
const schema = require('../scripts/ledger-schema');
const { LOCAL_CONTRACT, GITHUB_CONTRACT, GITLAB_CONTRACT } = require('../scripts/tracker-contracts');
const { RENAMED_CONTRACT } = require('./fixtures/synthetic-renamed-contract');

// 状态映射矩阵（spec 接缝②参数化）：同一套用例喂三预设 + 合成改名词表契约，
// 断言全部落在同一套 canonical 输出词表——引擎只吃契约词表，不改 tracker 名。
const VOCABULARIES = [LOCAL_CONTRACT, GITHUB_CONTRACT, GITLAB_CONTRACT, RENAMED_CONTRACT];
const label = (c, role) => c.mapping.labelMap[role]; // 契约自己的 label 串（角色 → label）

// --- 合成 issue fixture（gh issue JSON 的手工等价物）---

const issue = (over = {}) => ({
  number: 1042,
  title: '工单标题',
  body: '工单正文',
  state: 'OPEN',
  labels: [],
  ...over,
});

// ====================================================================
// 状态映射表（Status: 行）
// ====================================================================

test('状态映射矩阵（三预设 + 合成改名词表参数化）：wontfix label → wontfix，closed 豁免同走词表', (t) => {
  for (const c of VOCABULARIES) {
    assert.equal(sync.statusOf(issue({ labels: [label(c, 'wontfix')] }), { contract: c }), 'wontfix', c.tracker);
    assert.equal(
      sync.statusOf(issue({ state: 'CLOSED', labels: [label(c, 'wontfix')] }), { contract: c }),
      'wontfix',
      `${c.tracker}：closed 不掩盖 wontfix（唯一 closed 豁免）`
    );
    assert.equal(
      sync.statusOf(issue({ state: 'CLOSED', labels: [label(c, 'ready-for-agent'), label(c, 'wontfix')] }), { contract: c }),
      'wontfix',
      `${c.tracker}：wontfix 与其他 triage label 并存时仍优先`
    );
  }
});

test('状态映射矩阵：closed → closedStatus（词表映射），压过其余一切 triage label', (t) => {
  for (const c of VOCABULARIES) {
    assert.equal(sync.statusOf(issue({ state: 'CLOSED' }), { contract: c }), c.mapping.closedStatus, c.tracker);
    assert.equal(sync.statusOf(issue({ state: 'closed' }), { contract: c }), c.mapping.closedStatus, `${c.tracker}：state 大小写不敏感`);
    assert.equal(
      sync.statusOf(issue({ state: 'CLOSED', labels: [label(c, 'ready-for-agent')] }), { contract: c }),
      c.mapping.closedStatus,
      `${c.tracker}：closed + 陈旧可派发 label 不得转写成开放态`
    );
    assert.equal(
      sync.statusOf(issue({ state: 'CLOSED', labels: [label(c, 'ready-for-agent'), label(c, 'needs-info')] }), { contract: c }),
      c.mapping.closedStatus,
      `${c.tracker}：多 label 并存同样压不过 closed`
    );
  }
});

test('状态映射矩阵：五角色按契约词表逐项映射，按词表序取优先（与 labels 数组序无关）', (t) => {
  for (const c of VOCABULARIES) {
    for (const role of ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human']) {
      assert.equal(sync.statusOf(issue({ labels: [label(c, role)] }), { contract: c }), role, `${c.tracker}：${role}`);
    }
    assert.equal(
      sync.statusOf(issue({ labels: [label(c, 'ready-for-agent'), label(c, 'needs-info')] }), { contract: c }),
      'needs-info',
      `${c.tracker}：保守侧优先（needs-info 压过 ready-for-agent）`
    );
    assert.equal(
      sync.statusOf(issue({ labels: [label(c, 'needs-info'), label(c, 'ready-for-agent')] }), { contract: c }),
      'needs-info',
      `${c.tracker}：映射与 labels 数组序无关`
    );
  }
});

test('状态映射矩阵：契约词表外的 label 不误映射——开放票落 needs-triage 兜底（canonical 词表下行为零变化）', (t) => {
  for (const c of VOCABULARIES) {
    assert.equal(sync.statusOf(issue(), { contract: c }), 'needs-triage', c.tracker);
    assert.equal(sync.statusOf(issue({ labels: ['bug', 'p2'] }), { contract: c }), 'needs-triage', c.tracker);
    assert.equal(sync.statusOf(issue({ labels: [{ name: label(c, 'ready-for-agent') }] }), { contract: c }), 'ready-for-agent', `${c.tracker}：{name} 对象数组形态`);
  }
  // 改名词表下，canonical 字面名只是词表外的普通 label（tracker 上不该再出现），
  // 不得被误认成任何角色——ADR-0006：映射钉死在拉取时刻。
  assert.equal(
    sync.statusOf(issue({ labels: ['ready-for-agent'] }), { contract: RENAMED_CONTRACT }),
    'needs-triage',
    '改名词表下 canonical 字面名不误映射（词表外的 label 走兜底）'
  );
});

test('状态映射：label 匹配大小写不敏感（ADR-0006：label 名跨大小写唯一）', (t) => {
  assert.equal(
    sync.statusOf(issue({ labels: ['AFK-OK'] }), { contract: RENAMED_CONTRACT }),
    'ready-for-agent',
    '改名词表：混合大小写的自定义 label 照常映射'
  );
  assert.equal(
    sync.statusOf(issue({ labels: [{ name: 'Archived' }] }), { contract: RENAMED_CONTRACT }),
    'wontfix',
    '改名词表： wontfix 角色的 label 大小写变体同样获得 closed 豁免'
  );
});

test('状态映射：无契约参数 → canonical 默认（既有调用面零改动、行为零变化）', (t) => {
  assert.equal(sync.statusOf(issue({ state: 'CLOSED' })), 'resolved');
  assert.equal(sync.statusOf(issue({ labels: ['ready-for-agent'] })), 'ready-for-agent');
  assert.equal(sync.statusOf(issue({ labels: ['wontfix'] })), 'wontfix');
});

test('拒绝面：传入的契约缺状态词表（mapping 面残缺）→ 显式拒绝，不静默落 canonical', (t) => {
  assert.throws(() => sync.statusOf(issue(), { contract: { tracker: 'broken' } }), /词表/);
  assert.throws(
    () => sync.statusOf(issue(), { contract: { mapping: { labelMap: { wontfix: 'x' }, closedStatus: 'resolved' } } }),
    /词表/,
    'labelMap 缺角色同样拒绝（恰好五角色是契约 schema）'
  );
});

test('状态读取（local 票文件 Status 行过同一映射）：canonical 五名恒可读', (t) => {
  for (const c of VOCABULARIES) {
    for (const role of ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']) {
      assert.equal(sync.normalizeStatus(role, { contract: c }), role, `${c.tracker}：${role}`);
    }
  }
  // 改名词表下 canonical 五名仍按自身可读（恒可读语义：文件里手写的 canonical 名不因词表改名失效）
  assert.equal(
    sync.normalizeStatus('wontfix', { contract: RENAMED_CONTRACT }),
    'wontfix',
    '改名词表下 Status: wontfix 仍读作 wontfix'
  );
});

test('状态读取：自定义 label 串映射进来（与转写同一张词表，大小写不敏感）', (t) => {
  for (const c of VOCABULARIES) {
    for (const role of ['needs-triage', 'needs-info', 'ready-for-agent', 'ready-for-human', 'wontfix']) {
      assert.equal(sync.normalizeStatus(label(c, role), { contract: c }), role, `${c.tracker}：${role}`);
    }
  }
  assert.equal(sync.normalizeStatus('Human-Own-It', { contract: RENAMED_CONTRACT }), 'ready-for-human', '大小写变体照常映射');
  assert.equal(sync.normalizeStatus('resolved', { contract: RENAMED_CONTRACT }), 'resolved', 'closed 词（closedStatus）原样可读');
});

test('状态读取：缺行 / 未知串透传——对账与封账门照旧如实报告，不编造状态', (t) => {
  assert.equal(sync.normalizeStatus(null, { contract: RENAMED_CONTRACT }), null);
  assert.equal(sync.normalizeStatus('', { contract: RENAMED_CONTRACT }), '');
  assert.equal(sync.normalizeStatus('done', { contract: RENAMED_CONTRACT }), 'done');
  assert.equal(sync.normalizeStatus('done'), 'done', '无契约参数（canonical 默认）下未知串同样透传');
  assert.equal(sync.normalizeStatus('ready-for-agent'), 'ready-for-agent', 'canonical 默认下五名恒可读');
});

test('封账门链路（合成改名词表）：wontfix 改名后票文件 Status 过映射判 wontfix，不再误报未闭环', (t) => {
  // ADR-0006 的原始痛点：wontfix label 改名后，封账门把改名票当未闭环炸响。
  // 链路：票文件 Status 串 → normalizeStatus（契约词表）→ canonical → closeBlockers。
  const core = require('../scripts/ledger-core');
  const raw = sync.normalizeStatus('archived', { contract: RENAMED_CONTRACT });
  assert.equal(raw, 'wontfix');
  const blockers = core.closeBlockers({
    events: [],
    truth: { tickets: [{ num: '05', file: '05-x.md', status: raw, type: 'task' }] },
  });
  assert.deepEqual(blockers, [], '改名 wontfix 票不阻塞封账');
  const unmapped = core.closeBlockers({
    events: [],
    truth: { tickets: [{ num: '05', file: '05-x.md', status: 'archived', type: 'task' }] },
  });
  assert.equal(unmapped.length, 1, '未过词表映射的原始串（直喂封账门）照旧阻塞——映射是必经面');
});

test('状态映射：closed → Status: resolved；开放票按 triage label 映射', (t) => {
  assert.equal(sync.statusOf(issue({ state: 'CLOSED' })), 'resolved');
  assert.equal(sync.statusOf(issue({ state: 'closed' })), 'resolved', 'state 大小写不敏感');
  assert.equal(sync.statusOf(issue({ labels: ['ready-for-agent'] })), 'ready-for-agent');
});

test('状态映射：wontfix label → Status: wontfix，优先于 closed（关成 not_planned 的票仍显 wontfix）', (t) => {
  assert.equal(sync.statusOf(issue({ labels: ['wontfix'] })), 'wontfix');
  assert.equal(sync.statusOf(issue({ state: 'CLOSED', labels: ['wontfix'] })), 'wontfix');
  assert.equal(
    sync.statusOf(issue({ state: 'CLOSED', labels: ['ready-for-agent', 'wontfix'] })),
    'wontfix',
    'wontfix 与其他 triage label 并存时仍优先（spec 明文唯一的 closed 豁免）'
  );
});

test('状态映射：closed 压过其余一切 triage label（spec 只豁免 wontfix）——closed + 陈旧可派发 label 不得转写成开放态', (t) => {
  // closed 票若因残留 label（如 ready-for-agent）被转写成可派发开放态，会污染前沿；
  // 状态映射的优先序是 wontfix → closed → 其余 label（词表序）→ 兜底。
  assert.equal(
    sync.statusOf(issue({ state: 'CLOSED', labels: ['ready-for-agent'] })),
    'resolved',
    'closed + 陈旧的 ready-for-agent label → resolved'
  );
  assert.equal(sync.statusOf(issue({ state: 'CLOSED', labels: ['needs-triage'] })), 'resolved');
  assert.equal(sync.statusOf(issue({ state: 'CLOSED', labels: ['bug', 'p2'] })), 'resolved');
  assert.equal(
    sync.statusOf(issue({ state: 'CLOSED', labels: ['ready-for-agent', 'needs-info'] })),
    'resolved',
    '多 label 并存同样压不过 closed'
  );
});

test('状态映射：triage 词表五项逐项映射，按词表序取优先（与 labels 数组序无关）', (t) => {
  assert.equal(sync.statusOf(issue({ labels: ['needs-triage'] })), 'needs-triage');
  assert.equal(sync.statusOf(issue({ labels: ['needs-info'] })), 'needs-info');
  assert.equal(sync.statusOf(issue({ labels: ['ready-for-agent'] })), 'ready-for-agent');
  assert.equal(sync.statusOf(issue({ labels: ['ready-for-human'] })), 'ready-for-human');
  assert.equal(sync.statusOf(issue({ labels: ['wontfix'] })), 'wontfix');
  // 多 label 并存是输入异常，转写按映射优先序（wontfix → closed → 其余词表序：
  // needs-triage → needs-info → ready-for-agent → ready-for-human → 兜底）取第一个命中：
  // 保守侧优先，不把待评估的票抬成可派发；映射因此与 labels 数组序无关，
  // 同一数据任何时刻转写一致。
  assert.equal(
    sync.statusOf(issue({ labels: ['ready-for-agent', 'needs-info'] })),
    'needs-info'
  );
  assert.equal(
    sync.statusOf(issue({ labels: ['needs-info', 'ready-for-agent'] })),
    'needs-info',
    '输入数组顺序颠倒不改变映射结果（映射是输入数据的纯函数，与数组序无关）'
  );
});

test('状态映射：开放票不在 triage 词表内 → needs-triage 兜底（未评估即待评估）', (t) => {
  assert.equal(sync.statusOf(issue()), 'needs-triage');
  assert.equal(sync.statusOf(issue({ labels: ['bug', 'p2'] })), 'needs-triage');
});

test('状态映射：gh 原始形态兼容——labels 为 {name} 对象数组', (t) => {
  assert.equal(sync.statusOf(issue({ labels: [{ name: 'ready-for-agent' }] })), 'ready-for-agent');
  assert.equal(sync.statusOf(issue({ labels: [{ name: 'wontfix' }, { name: 'p2' }] })), 'wontfix');
});

// ====================================================================
// 类型映射表（Type: 行）
// ====================================================================

test('类型映射：spec 母票 → Type: spec，优先于任何 label（封账门豁免可识别）', (t) => {
  assert.equal(sync.typeOf(issue(), { isSpec: true }), 'spec');
  assert.equal(
    sync.typeOf(issue({ labels: ['wayfinder:research'] }), { isSpec: true }),
    'spec',
    '母票标记压过 wayfinder label'
  );
});

test('类型映射：wayfinder:<type> label → Type: 行，四个词表值逐项映射', (t) => {
  for (const type of ['research', 'prototype', 'grilling', 'task']) {
    assert.equal(sync.typeOf(issue({ labels: [`wayfinder:${type}`] })), type);
  }
});

test('类型映射：未知 wayfinder 后缀逐字透传（转写是忠实拷贝层，不做词表校验）', (t) => {
  assert.equal(sync.typeOf(issue({ labels: ['wayfinder:banana'] })), 'banana');
});

test('类型映射：无 wayfinder label 且非母票 → null（无 Type 行，即默认任务票）', (t) => {
  assert.equal(sync.typeOf(issue()), null);
  assert.equal(sync.typeOf(issue({ labels: ['ready-for-agent', 'p2'] })), null);
});

test('类型映射：多个 wayfinder label 取数组序第一个', (t) => {
  assert.equal(sync.typeOf(issue({ labels: ['wayfinder:task', 'wayfinder:research'] })), 'task');
});

// ====================================================================
// 阻塞映射表（Blocked by: 行）
// ====================================================================

test('阻塞映射：正文 Blocked by 行 → 归一化编号（与账本同一转换点）', (t) => {
  assert.deepEqual(sync.blockedByOf(issue({ body: '**Blocked by:** 01, 02' })), ['01', '02']);
  assert.deepEqual(sync.blockedByOf(issue({ body: 'Blocked by: 7, 1042' })), ['07', '1042']);
  // 读取侧（parseTicketFile）归一后应得到同一表示——补零语义同过一个转换点
  for (const n of sync.blockedByOf(issue({ body: 'Blocked by: 7' }))) {
    assert.equal(n, schema.normalizeTicket('7'), '与账本 schema 共用 normalizeTicket');
  }
});

test('阻塞映射：native dependencies（blockedBy 字段）与正文行合并、去重、数值排序', (t) => {
  assert.deepEqual(sync.blockedByOf(issue({ blockedBy: [1042, 205] })), ['205', '1042']);
  assert.deepEqual(
    sync.blockedByOf(issue({ blockedBy: [205], body: 'Blocked by: 1042, 205' })),
    ['205', '1042'],
    '两个来源合并去重（'+"'205' 在正文与 native 各出现一次只留一条）"
  );
  assert.deepEqual(
    sync.blockedByOf(issue({ blockedBy: ['7', 1042] })),
    ['07', '1042'],
    'native 侧的数字同样过归一化'
  );
});

test('阻塞映射：无阻塞（—、None、无数字行、无正文）→ 空数组（落 **Blocked by:** —）', (t) => {
  assert.deepEqual(sync.blockedByOf(issue()), []);
  assert.deepEqual(sync.blockedByOf(issue({ body: '**Blocked by:** —' })), []);
  assert.deepEqual(sync.blockedByOf(issue({ body: 'Blocked by: None (can start immediately)' })), []);
  assert.deepEqual(sync.blockedByOf(issue({ body: '正文里只是顺带提到 Blocked by 这个词' })), []);
});

test('阻塞映射：超位数字引用被单一转换点丢弃（票号空间不可表示的边沿不进票文件）', (t) => {
  assert.deepEqual(sync.blockedByOf(issue({ blockedBy: [1234567], body: 'Blocked by: 7654321' })), []);
  assert.deepEqual(
    sync.blockedByOf(issue({ blockedBy: [12], body: 'Blocked by: 1234567' })),
    ['12'],
    '合法边照常保留，坏边不拖累整票'
  );
});

// ====================================================================
// 工单转写（票文件文本）
// ====================================================================

test('工单转写：固定编排的完整票文件文本（逐字节）', (t) => {
  assert.equal(
    sync.transcribeTicket(
      issue({
        number: 1042,
        title: '工单转写纯函数',
        state: 'OPEN',
        labels: ['ready-for-agent'],
        body: '**What to build:** 三张映射表。\n\n**Blocked by:** 1041',
        blockedBy: [1041],
      })
    ),
    [
      '# 1042: 工单转写纯函数',
      '',
      '**Status:** ready-for-agent',
      '',
      '**Blocked by:** 1041',
      '',
      '**What to build:** 三张映射表。',
      '',
      '**Blocked by:** 1041',
      '',
    ].join('\n'),
    '任务票默认无 Type 行（isTaskFile 语义：缺 Type 即 task）'
  );
});

test('工单转写：wayfinder 票带 Type 行；无正文时文件止于头部块；空 body 不落空节', (t) => {
  assert.equal(
    sync.transcribeTicket(issue({ number: 7, title: '侦察', labels: ['wayfinder:research'], body: null })),
    [
      '# 07: 侦察',
      '',
      '**Status:** needs-triage',
      '',
      '**Type:** research',
      '',
      '**Blocked by:** —',
      '',
    ].join('\n'),
    '1–9 号补零显示为 01–09（与账本显示语义自洽）；无 Type 之外的可选节'
  );
});

test('工单转写：CRLF 正文归一为 LF（local 同构，跨机器逐字节一致）', (t) => {
  const text = sync.transcribeTicket(issue({ body: '第一行\r\n\r\n第二行\r\n' }));
  assert.ok(!text.includes('\r'), '产物不得含 \\r');
  assert.match(text, /第一行\n\n第二行/);
});

test('工单转写与账本同构：三个标签行都能被 parseTicketFile 的宽容格式读到', (t) => {
  // ledger.js 对票文件的契约：**Status:** x / Status: x 两种写法都读（parseTicketFile）
  const text = sync.transcribeTicket(issue({ labels: ['wayfinder:research'], blockedBy: [1041] }));
  assert.match(text, /^\*\*\s*Status\s*:\*\*\s*.+$/m);
  assert.match(text, /^\*\*\s*Type\s*:\*\*\s*.+$/m);
  assert.match(text, /^\*\*\s*Blocked by\s*:\*\*\s*.+$/m);
  assert.match(text, /^#\s+1042\s*[:：]/m, 'H1 首题为 <票号>: <标题>，票号可被文件名/解析两侧读出');
});

// ====================================================================
// spec 母票转写（Source 行）
// ====================================================================

test('spec 转写：头部含 Source 行（tracker 原址，供同步收尾解析）+ Type: spec + 状态映射', (t) => {
  const text = sync.transcribeSpec({
    issue: issue({ number: 1040, title: 'Spec: 大功能', state: 'OPEN', body: '# Spec: 大功能\n\n正文' }),
    source: 'https://github.com/acme/repo/issues/1040',
  });
  const head = text.split('\n').slice(0, 5);
  assert.equal(head[0], '# Spec: 大功能');
  assert.match(head[1] + '\n' + head[2], /Source: https:\/\/github\.com\/acme\/repo\/issues\/1040/, 'Source 行在文件头部');
  assert.match(text, /\*\*Status:\*\* needs-triage|\*\*Status:\*\* ready-for-agent/);
  assert.match(text, /\*\*Type:\*\* spec/);
  assert.match(text, /# Spec: 大功能\n\n正文/, 'spec 正文逐字保留');
});

// ====================================================================
// integration-05 集成复验修复：快照 spec.md 与 local 形态同构
// ====================================================================

test('spec 转写：正文自带的 Status 行剔除——全文件恰好一行 Status（integration-05 缺陷 2）', (t) => {
  // to-spec 发布惯例把 Status 行带进 issue 正文（local 文件头在 GitHub 上没有对应物，
  // 正文首行即其落点）；原样保留会同文件两行 Status，parseTicketFile 取首行造成语义漂移。
  // Status 的唯一来源是状态映射表——正文行不透传。
  const text = sync.transcribeSpec({
    issue: issue({
      number: 1040,
      title: 'Spec: 验证用规格',
      state: 'OPEN',
      labels: [],
      body: '**Status:** ready-for-agent\n\n验证用的占位 spec 正文。',
    }),
    source: 'https://github.com/acme/repo/issues/1040',
  });
  assert.equal((text.match(/^\*\*\s*Status\s*:/gim) ?? []).length, 1, '全文件恰好一行 Status');
  assert.match(text, /^\*\*Status:\*\* needs-triage$/m, '唯一 Status 行来自映射表（无 label 开放态兜底）');
  assert.doesNotMatch(text, /ready-for-agent/, '正文 Status 行不进快照');
  assert.match(text, /验证用的占位 spec 正文。\n$/, '其余正文逐字保留');
});

test('spec 转写：两种 Status 行写法都剔（**Status:** x 与 Status: x，与 parseTicketFile 同一宽容形态）', (t) => {
  for (const body of ['Status: ready-for-agent\n\n正文', '正文前段\n\n**Status:** wontfix\n\n正文后段']) {
    const text = sync.transcribeSpec({
      issue: issue({ number: 1040, title: 'S', body }),
      source: 'https://github.com/acme/repo/issues/1040',
    });
    assert.equal((text.match(/^\*\*\s*Status\s*:/gim) ?? []).length, 1, `恰一行 Status：${JSON.stringify(body)}`);
  }
});

test('spec 转写：H1 为 # Spec: <题>——对齐 local spec.md 形态（integration-05 对齐项）', (t) => {
  // issue 标题按 to-spec 发布惯例自带 "Spec: " 前缀——剥一次，避免 H1 双前缀；
  // 无前缀的标题原样进入 H1（H1 永远是 local 的 # Spec: <题> 形态）。
  const withPrefix = sync.transcribeSpec({
    issue: issue({ number: 1040, title: 'Spec: 验证用规格' }),
    source: 'https://github.com/acme/repo/issues/1040',
  });
  assert.equal(withPrefix.split('\n')[0], '# Spec: 验证用规格');
  const withoutPrefix = sync.transcribeSpec({
    issue: issue({ number: 1040, title: '验证用规格' }),
    source: 'https://github.com/acme/repo/issues/1040',
  });
  assert.equal(withoutPrefix.split('\n')[0], '# Spec: 验证用规格');
});

test('spec 转写：closed 的 spec issue → Status: resolved（同一张状态表）', (t) => {
  const text = sync.transcribeSpec({
    issue: issue({ number: 1040, state: 'CLOSED' }),
    source: 'https://github.com/acme/repo/issues/1040',
  });
  assert.match(text, /\*\*Status:\*\* resolved/);
});

test('spec 转写：source 缺省时回退 issue.url / issue.html_url；两者皆无 → 拒绝', (t) => {
  const withUrl = sync.transcribeSpec({ issue: issue({ url: 'https://github.com/acme/repo/issues/1040' }) });
  assert.match(withUrl, /^Source: https:\/\/github\.com\/acme\/repo\/issues\/1040$/m);
  const withHtmlUrl = sync.transcribeSpec({
    issue: issue({ html_url: 'https://github.com/acme/repo/issues/1040' }),
  });
  assert.match(withHtmlUrl, /^Source: https:\/\/github\.com\/acme\/repo\/issues\/1040$/m);
  assert.throws(() => sync.transcribeSpec({ issue: issue({ url: null, html_url: null }) }), /Source/);
});

// ====================================================================
// 状态词表参数化：转写与快照吃同一张契约词表（票 03）
// ====================================================================

test('工单转写：契约词表下 label→canonical——改名词表的票转写后仍是 canonical Status 行', (t) => {
  
  const text = sync.transcribeTicket(
    issue({ number: 7, title: '改名票', labels: ['archived'] }),
    { contract: RENAMED_CONTRACT }
  );
  assert.match(text, /^\*\*Status:\*\* wontfix$/m, 'archived（改名 wontfix）→ wontfix');
  const ready = sync.transcribeTicket(
    issue({ number: 8, title: '改名可派发', labels: ['afk-ok'] }),
    { contract: RENAMED_CONTRACT }
  );
  assert.match(ready, /^\*\*Status:\*\* ready-for-agent$/m);
});

test('spec 转写：closedStatus 同走词表——改名词表契约下 closed 母票仍落 canonical 关闭词', (t) => {
  
  const text = sync.transcribeSpec({
    issue: issue({ number: 1040, state: 'CLOSED', labels: ['to-triage'] }),
    source: 'https://example.test/o/r/issues/1040',
    contract: RENAMED_CONTRACT,
  });
  assert.match(text, /^\*\*Status:\*\* resolved$/m, 'closed → 契约 closedStatus（固定输出词表）');
});

// ====================================================================
// 转写确定性
// ====================================================================

test('转写确定性：同一批 issue 数据任何时刻重复转写 → 逐字节一致', (t) => {
  const batch = () => ({
    spec: sync.transcribeSpec({
      issue: issue({
        number: 1040,
        title: 'Spec: 大功能',
        labels: ['ready-for-agent'],
        body: '# Spec: 大功能\n\n正文\r\n',
      }),
      source: 'https://github.com/acme/repo/issues/1040',
    }),
    tickets: [
      sync.transcribeTicket(issue({ number: 7, title: '一票', labels: ['wayfinder:research'], body: '研究题' })),
      sync.transcribeTicket(issue({ number: 1042, title: '二票', labels: ['ready-for-agent'], body: '**Blocked by:** 7' })),
      sync.transcribeTicket(issue({ number: 205, title: '三票', state: 'CLOSED', labels: ['wontfix'] })),
    ],
  });
  const a = batch();
  const b = batch();
  assert.equal(a.spec, b.spec);
  assert.deepEqual(a.tickets, b.tickets);
  // 逐字节：拼接整个产物再比对
  const flat = (s) => s.spec + s.tickets.map((x) => x.num + '\x00' + x.text).join('');
  assert.equal(flat(a), flat(b));
});

// ====================================================================
// 拒绝面（校验档：拒绝）
// ====================================================================

test('拒绝面：缺 spec 母票 / 票号非法', (t) => {
  assert.throws(() => sync.transcribeSpec({ issue: null, source: 'https://x' }), /spec/);
  assert.throws(() => sync.transcribeTicket(issue({ number: 'abc' })), /票号/);
});

test('封账门吃票集边界：冻结边界外的票不阻塞封账（兄弟 run 交的票 / 本票集外的票）', (t) => {
  // 现场：一个 feature 目录里躺着 01/02/03 的票文件，本 run 以 --tickets 05 冻结边界。
  // 01/02 由兄弟 run 交付（本 run 事件流机制上不可能有它们的 merge），03 是 needs-triage
  // 的本票集外票——拿它们要求闭环与「gateAdd 拒绝派发边界外票」直接矛盾，封账将永远不可能。
  const core = require('../scripts/ledger-core');
  const events = [
    { seq: 1, type: 'init', payload: { tickets: '05' } },
    { seq: 2, type: 'merge', payload: { ticket: '05', headSha: 'a'.repeat(40), mergeSha: 'b'.repeat(40) } },
  ];
  const truth = {
    tickets: [
      { num: '01', file: '01-x.md', status: 'resolved', type: 'task' },
      { num: '02', file: '02-x.md', status: 'resolved', type: 'task' },
      { num: '03', file: '03-x.md', status: 'needs-triage', type: 'task' },
      { num: '05', file: '05-x.md', status: 'resolved', type: 'task' },
    ],
  };
  assert.deepEqual(core.closeBlockers({ events, truth }), [], '边界外的票不阻塞封账');
});

test('封账门吃票集边界：冻结边界内的票仍必须闭环——边界不是封账豁免', (t) => {
  const core = require('../scripts/ledger-core');
  const events = [{ seq: 1, type: 'init', payload: { tickets: '05' } }];
  const truth = {
    tickets: [
      { num: '05', file: '05-x.md', status: 'resolved', type: 'task' },
      { num: '06', file: '06-x.md', status: 'ready-for-agent', type: 'task' },
    ],
  };
  const blockers = core.closeBlockers({ events, truth });
  assert.equal(blockers.length, 1, '边界内未闭环的票照旧阻塞');
  assert.equal(blockers[0].num, '05');
});

test('封账门吃票集边界：无 --tickets（旧账）时全量校验不退化', (t) => {
  const core = require('../scripts/ledger-core');
  const events = [{ seq: 1, type: 'init', payload: {} }];
  const truth = {
    tickets: [
      { num: '01', file: '01-x.md', status: 'resolved', type: 'task' },
      { num: '03', file: '03-x.md', status: 'needs-triage', type: 'task' },
    ],
  };
  const blockers = core.closeBlockers({ events, truth });
  assert.deepEqual(blockers.map((b) => b.num), ['01', '03'], '未冻结边界的旧账口径零变化');
});

test('对账 3)/7)：冻结边界外的票按「基线前既有 / 窗口内新增 / 窗口后才出现」三分', (t) => {
  // 与封账门同一原则：本 run 的票集边界之外，票状态不是本 run 的证据面。
  // 票文件则按 run 的观察窗口（init.baselineSha → 封账时点 head）二分，保住「中途偷加票」原保障。
  const core = require('../scripts/ledger-core');
  const events = [
    { seq: 1, type: 'init', payload: { tickets: '05', baselineSha: 'base' } },
    { seq: 2, type: 'merge', payload: { ticket: '05', headSha: 'a'.repeat(40), mergeSha: 'b'.repeat(40) } },
  ];
  const rel = (n) => `.scratch/f/issues/${n}-x.md`;
  const fileAt = (map) => (sha, path) => map[`${sha}:${path}`] === true;
  const truthFor = (tickets, map) => ({
    tickets,
    head: 'head',
    mergesWithTokens: null,
    branchExists: () => false,
    fileAtSha: fileAt(map),
  });

  // A) 兄弟 run 交付 / 本票集外：基线里就有 → 状态不产生差异，票文件降为警告
  const legit = core.reconcile({
    events,
    truth: truthFor(
      [
        { num: '01', file: '01-x.md', filePath: rel('01'), status: 'resolved', type: 'task' },
        { num: '03', file: '03-x.md', filePath: rel('03'), status: 'needs-triage', type: 'task' },
        { num: '05', file: '05-x.md', filePath: rel('05'), status: 'resolved', type: 'task' },
      ],
      { [`base:${rel('01')}`]: true, [`base:${rel('03')}`]: true, [`base:${rel('05')}`]: true, [`head:${rel('01')}`]: true, [`head:${rel('03')}`]: true }
    ),
  });
  assert.deepEqual(legit.diffs, [], '边界外票状态不产生差异');
  assert.ok(legit.warnings.some((w) => /基线提交里就已存在/.test(w)), '基线前既有的边界外票 → 警告');

  // B) 中途偷加票：基线没有、窗口内出现 → 账实差异（原保障不变）
  const sneaked = core.reconcile({
    events,
    truth: truthFor(
      [{ num: '06', file: '06-x.md', filePath: rel('06'), status: 'ready-for-agent', type: 'task' }],
      { [`head:${rel('06')}`]: true }
    ),
  });
  assert.ok(sneaked.diffs.some((d) => /中途偷加票/.test(d)), '窗口内新增的边界外票照旧判红');

  // C) 后续 run 的票：窗口之后才出现 → 警告（不拿后账算前账）
  const sealedEvents = [...events, { seq: 3, type: 'close', payload: { outcome: 'completed' } }];
  const later = core.reconcile({
    events: sealedEvents,
    truth: truthFor(
      [
        { num: '05', file: '05-x.md', filePath: rel('05'), status: 'resolved', type: 'task' },
        { num: '07', file: '07-x.md', filePath: rel('07'), status: 'ready-for-agent', type: 'task' },
      ],
      { [`base:${rel('05')}`]: true, [`head:${rel('05')}`]: true }
    ),
  });
  assert.deepEqual(later.diffs, [], '窗口之后才出现的票不阻塞历史 run');
  assert.ok(later.warnings.some((w) => /封账之后才出现/.test(w)), '窗口后出现的票 → 警告');

  // D) 边界内「resolved 但账上无 merge」仍是真漂移
  const drifted = core.reconcile({
    events: [{ seq: 1, type: 'init', payload: { tickets: '05', baselineSha: 'base' } }],
    truth: truthFor([{ num: '05', file: '05-x.md', filePath: rel('05'), status: 'resolved', type: 'task' }], {}),
  });
  assert.equal(drifted.diffs.length, 1);
  assert.match(drifted.diffs[0], /票 05 文件 Status 为 resolved/);

  // E) 无 --tickets 的旧账：口径零变化
  const legacy = core.reconcile({
    events: [{ seq: 1, type: 'init', payload: {} }],
    truth: truthFor([{ num: '01', file: '01-x.md', filePath: rel('01'), status: 'resolved', type: 'task' }], {}),
  });
  assert.equal(legacy.diffs.length, 1, '未冻结边界的旧账照旧报漂移');
});

test('观察窗口上界：已封账用封账事件写入时的 HEAD，未封账用当前 HEAD', (t) => {
  const core = require('../scripts/ledger-core');
  const closed = [
    { seq: 1, type: 'init', head: 'base', payload: {} },
    { seq: 2, type: 'final', head: 'last-fact-sha', payload: {} },
    { seq: 3, type: 'close', head: 'seal-sha', payload: { outcome: 'completed' } },
  ];
  assert.equal(core.runEndSha(closed, 'current-head'), 'last-fact-sha', '补封账不得把封账前最后事实之后的工作算进窗口');
  const noFacts = [
    { seq: 1, type: 'init', payload: {} },
    { seq: 2, type: 'close', head: 'seal-sha', payload: { outcome: 'completed' } },
  ];
  assert.equal(core.runEndSha(noFacts, 'current-head'), 'seal-sha', '封账前无带 head 的事实时回落封账 HEAD');
  assert.equal(core.runEndSha([{ seq: 1, type: 'init', payload: {} }], 'current-head'), 'current-head', '未封账看当前 HEAD');
  assert.equal(core.runEndSha([], null), null);
});
