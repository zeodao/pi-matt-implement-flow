'use strict';

// 台账核心判定（纯逻辑，真相层 IO 由 CLI 注入为 truth 对象）：
//   - gateAdd     add 写点的三档校验：拒绝（schema/枚举/状态机/确定矛盾）→ 警告（此刻尚不可核实）→ 矛盾拒绝
//   - closeBlockers 正常封账资格：票集边界内的每票须有 merge 事件，或属非任务票（spec 母票 / resolved 研究票）；
//                    init 冻结了 --tickets 时，边界外的票不属本 run 交付义务（兄弟 run 交的票、本票集外的票）
//                    冻结边界与「gateAdd 拒派边界外票」必须一致，否则封账永不可能
//   - finalEvidenceWarnings 终审平台证据的 best-effort 核验（仅 check 使用，警告级、不影响退出码）
//   - reconcile   账实差异核验（check 子命令与 build 的对账结论段共用同一判定）
//   - renderLedger 四段台账再生：头部 / 表格 / 时间线 / 对账结论（临时文件+原子替换由 CLI 负责）
//
// 本模块不做任何 IO。truth 注入形状（ledger.js 采集）：
//   {
//     head: '<sha>|null', repoRoot: '<path>|null',
//     worktrees: ['<abs path>', ...],
//     branchExists(name): bool, shaExists(sha): bool, isAncestor(a, b): bool,
//     commitMessage(sha): 'string|null', fileExists(p): bool,
//     mergesWithTokens: [{sha, subject, tokens: ['01',...]}] | null,   // 无 init 基线 → null
//     remoteUrl: 'string|null', prProbe(branch): 'opened-draft'|'ready'|'none'|null,
//        （票 05：收尾面状态探测——契约 prProbe 模板经 driver 执行；契约无此模板 → null）
//     finalEvidence(runId): { found: bool, dir: 'string|null' },  // 平台会话产物探测（只读）
//     tickets: [{num, file, title, status, type, blockedBy: [...]}],    // 本地 tracker 枚举
//     ticketsWarning: 'string|null',                                   // 枚举不可用的原因
//   }

// schema 是纯模块（不碰 IO）：refSeq 的数值形态与票号清单旗标的集合形态共用它的单一转换点，
// 避免 core 里再写一份
const { normalizeBranchPrefix, refSeqNumber, ticketSetList } = require('./ledger-schema');

const TICKET_BRANCH = (num, prefix = '') =>
  prefix ? `${prefix}/ticket-${num}` : `ticket-${num}`;
const short = (sha) => (sha ? String(sha).slice(0, 7) : 'unknown');
// 平台 runId（UUID）短码：8 位，与审计工具的报告渲染同约定
const shortRunId = (id) => (id ? String(id).slice(0, 8) : 'unknown');
const pad2 = (n) => String(Number(n)).padStart(2, '0');

function compactTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const emptyIdx = () => ({
  dispatches: [],
  settles: [],
  verdicts: [],
  fixes: [],
  merges: [],
  escalates: [],
});

// 票号 → 该票各类事件的索引（seq 序）。桶名由事件类型映射——分类学加事件时只改这一张表。
const TICKET_BUCKETS = {
  dispatch: 'dispatches',
  settled: 'settles',
  verdict: 'verdicts',
  fix: 'fixes',
  merge: 'merges',
  escalate: 'escalates',
};

function indexByTicket(events) {
  const idx = new Map();
  for (const e of events) {
    const num = e.payload && e.payload.ticket;
    if (!num) continue;
    const t = idx.get(num) ?? emptyIdx();
    const bucket = TICKET_BUCKETS[e.type];
    if (bucket) t[bucket].push(e);
    idx.set(num, t);
  }
  return idx;
}

// 出现过事件的去重票数（renderRecon 与 check 的共用口径）
function countTickets(events) {
  return new Set(events.filter((e) => e.payload?.ticket).map((e) => e.payload.ticket)).size;
}

const isTaskFile = (file) => !file || !file.type || file.type === 'task';

// 本 run 的有效流程形态（init 快照旗标）。旧账本无旗标 = reviewer on / 并发 3。
// 历史 maxFixRounds 不再生效。reviewer=off 时：不记 verdict/fix，merge 无需 verdict。
function flowShape(events) {
  const p = events.find((e) => e.type === 'init')?.payload ?? {};
  return {
    reviewer: p.reviewer === undefined ? true : p.reviewer === 'on',
    maxConcurrent: p.maxConcurrent === undefined ? 3 : Number(p.maxConcurrent),
  };
}

// 本 run 的票分支前缀（init 的 branchPrefix，票 01）：run 级 ref 命名空间隔离——同仓库并行
// 的多个 run 各自落在 refs/heads/<prefix>/ticket-NN，不再互相覆盖。init 无该键 / 无 init /
// 历史账本 → ''，票分支仍是裸 ticket-NN（逐字节不变的默认形态）。形态档经 schema 的单一
// 转换点归一，兼住手改事件流后的坏值（按「无前缀」处理，不凭空造 ref）。
function branchPrefixOf(events) {
  const p = events.find((e) => e.type === 'init')?.payload ?? {};
  if (p.branchPrefix === undefined) return '';
  return normalizeBranchPrefix(p.branchPrefix) ?? '';
}

// 本 run 冻结的票集边界（init 票号清单，票 04）。展开经 schema 的单一转换点（兼容手改
// 事件流后的未归一形态）；init 无旗标 → null = 无冻结边界（旧形态，不执法）。
function frozenTicketSet(events) {
  const p = events.find((e) => e.type === 'init')?.payload ?? {};
  return p.tickets === undefined ? null : ticketSetList(p.tickets);
}

// 本 run 的观察窗口上界：已封账 → 封账事件写入时的 HEAD（此后落地的合并/新票属后续 run）；
// 未封账 → 当前 HEAD（进行中的 run 必须能看见「刚合并但还没入账」的提交）。无 head 可用 → null。
function runEndSha(events, head) {
  const closeIdx = events.map((e) => e.type).lastIndexOf('close');
  if (closeIdx < 0) return head ?? null;
  // 取封账前最后一条带 head 的事实：补封账（远晚于收工）不得把此后其它 run 的工作算进本窗口；
  // 收工后若有合并漏记，仍由点 3「票 resolved 但账上无 merge」兜住。
  for (let i = closeIdx - 1; i >= 0; i--) if (events[i].head) return events[i].head;
  return events[closeIdx].head ?? head ?? null;
}

// 最新终审裁决（run 级事实）：多轮终审一律以最新为准，头部 final: 行与封账门共用同一判定
const latestFinal = (events) => events.filter((e) => e.type === 'final').at(-1) ?? null;

// ------------------------------------------------------------------
// 封账资格：非任务票排除（spec 母票 / resolved 研究票 / wontfix）
// 票集边界（票 04）：init 冻结了 --tickets 时只校验边界内的票——边界外的票在本 run 事件流里
// 机制上不可能有 merge（gateAdd 拒绝派发边界外票），拿它们要求闭环会让封账永远不可能。
// 无冻结边界（旧账 / 未传 --tickets）时口径不变：全量校验。
// ------------------------------------------------------------------

function closeBlockers({ events, truth }) {
  const idx = indexByTicket(events);
  const frozen = frozenTicketSet(events);
  const blockers = [];
  const seen = new Set();
  const consider = (num, file) => {
    if (seen.has(num)) return;
    seen.add(num);
    if (frozen && !frozen.includes(num)) return; // 边界外：不是本 run 的交付义务
    if (file) {
      if (file.type === 'spec') return; // spec 母票（永不派发），任意状态不阻塞
      if (file.status === 'wontfix') return;
      if (!isTaskFile(file) && (file.status === 'resolved' || file.status === 'wontfix')) {
        return; // 已 resolved 的研究票等非任务票
      }
    }
    const t = idx.get(num);
    if (t && t.merges.length) return;
    blockers.push({ num, reason: file ? `Status=${file.status ?? '?'}` : '票文件缺失' });
  };
  for (const t of truth.tickets) consider(t.num, t);
  for (const num of idx.keys()) {
    consider(num, truth.tickets.find((x) => x.num === num) ?? null);
  }
  return blockers;
}

// ------------------------------------------------------------------
// add 写点执法（最小状态机；其余一切只警告不拒绝——编排职权留在 skill）
// ------------------------------------------------------------------

function gateAdd({ events, type, payload, truth }) {
  const reasons = [];
  const warnings = [];

  if (events.some((e) => e.type === 'close')) {
    return {
      ok: false,
      reasons: ['运行已封账（close 已入账，state=complete）——封账后不再接受任何事件；如确需补充，向用户上报并协商'],
      warnings,
    };
  }

  if (type === 'init') {
    if (events.length) reasons.push('init 只能是第一条事件（Round 0 只记账一次）');
    if (payload.baselineSha && !truth.shaExists(payload.baselineSha)) {
      reasons.push(`baselineSha ${payload.baselineSha} 在 git 中不存在——确定性矛盾`);
    }
    if (payload.spec && !truth.fileExists(payload.spec)) {
      reasons.push(
        `spec 文件不存在：${payload.spec}——前置检查结论必须经脚本核实，未验证的结论不得进账`
      );
    }
  } else if (!events.length) {
    reasons.push('运行未初始化：第一条事件必须是 init');
  }
  if (reasons.length) return { ok: false, reasons, warnings };

  const idx = indexByTicket(events);
  const flow = flowShape(events);
  const num = payload.ticket;
  const t = num ? (idx.get(num) ?? emptyIdx()) : null;
  const lastVerdict = t ? t.verdicts.at(-1) : null;
  const fixCount = t ? t.fixes.length : 0;

  // 票集边界（票 04）：init 冻结了票号清单后，边界外的票号一律拒绝——中途偷加票在此执法。
  // 边界于 init 冻结后不可变；确需扩票集时停下向用户上报（无绕过旗标）。
  const frozenTickets = frozenTicketSet(events);
  if (num && frozenTickets && !frozenTickets.includes(num)) {
    reasons.push(
      `票 ${num} 不在本 run 的票集边界内（init 冻结的票号清单：${frozenTickets.join(',')}）——` +
        '票集边界于 init 冻结，中途加票被拒；确需扩票集时停下向用户上报'
    );
    return { ok: false, reasons, warnings };
  }

  switch (type) {
    case 'dispatch': {
      if (payload.worktree && !truth.hasWorktree(payload.worktree)) {
        warnings.push(
          `worktree ${payload.worktree} 尚未出现在 git worktree 列表——此刻尚不可核实（警告不拒绝）`
        );
      }
      if (t && t.dispatches.some((e) => e.payload.key === payload.key)) {
        warnings.push(`派发 key ${payload.key} 在票 ${num} 上已入账过——请确认不是重复派发`);
      }
      break;
    }
    case 'settled': {
      if (!truth.shaExists(payload.headSha)) {
        reasons.push(`headSha ${payload.headSha} 在 git 中不存在——确定性矛盾（拒绝）`);
      }
      if (payload.worktree && !truth.hasWorktree(payload.worktree)) {
        warnings.push(`worktree ${payload.worktree} 不在 git worktree 列表——警告不拒绝`);
      }
      break;
    }
    case 'verdict': {
      if (!flow.reviewer) {
        reasons.push(
          '本 run 的 init 快照 reviewer=off——无评审形态不得记 verdict（流程形态由 init 冻结，中途不改）'
        );
        break;
      }
      if (t && t.verdicts.some((e) => Number(e.payload.round) === Number(payload.round))) {
        reasons.push(`票 ${num} 第 ${payload.round} 轮 verdict 已入账——同票同轮去重，历史不可双写`);
      }
      if (t && !t.dispatches.length) {
        warnings.push(`票 ${num} 尚无 dispatch 事件就有 verdict——reviewer 之前的 coder 派发未入账（警告）`);
      }
      if (t && t.merges.length) {
        warnings.push(`票 ${num} 已 merge 又收到 verdict——顺序异常（警告）`);
      }
      break;
    }
    case 'fix': {
      if (!flow.reviewer) {
        reasons.push(
          '本 run 的 init 快照 reviewer=off——无评审形态不存在修复循环，不得记 fix'
        );
        break;
      }
      if (Number(payload.fixNo) !== fixCount + 1) {
        reasons.push(`fixNo=${payload.fixNo} 与已入账 fix 事件数不符（期望 ${fixCount + 1}）`);
      }
      if (t && !t.dispatches.length) {
        warnings.push(`票 ${num} 尚无 dispatch 事件就有 fix——原 coder 派发未入账（警告）`);
      }
      break;
    }
    case 'merge': {
      if (t && t.merges.length) {
        reasons.push(
          `票 ${num} 已有 merge 事件（mergeSha ${short(t.merges.at(-1).payload.mergeSha)}）——不得重复记账`
        );
      }
      if (flow.reviewer && (!lastVerdict || lastVerdict.payload.verdict !== 'approved')) {
        reasons.push(
          `merge 须该票最近 verdict=approved（当前：${lastVerdict ? lastVerdict.payload.verdict : '无 verdict'}）`
        );
      }
      if (!truth.shaExists(payload.headSha)) {
        reasons.push(`headSha ${payload.headSha} 在 git 中不存在`);
      }
      if (!truth.shaExists(payload.mergeSha)) {
        reasons.push(`mergeSha ${payload.mergeSha} 在 git 中不存在`);
      } else {
        if (truth.head && !truth.isAncestor(payload.mergeSha, truth.head)) {
          reasons.push(
            `mergeSha ${short(payload.mergeSha)} 不是当前 HEAD 的祖先——该合并提交不在特性分支历史中`
          );
        }
        const msg = truth.commitMessage(payload.mergeSha);
        if (msg && !new RegExp(`ticket-${num}`).test(msg)) {
          reasons.push(
            `合并提交信息不含 ticket-${num} 令牌（硬规则：merge 提交信息必须含 ticket-NN，脚本交叉核对依赖该令牌）`
          );
        }
        if (truth.shaExists(payload.headSha) && !truth.isAncestor(payload.headSha, payload.mergeSha)) {
          reasons.push(
            `headSha ${short(payload.headSha)} 不是 mergeSha ${short(payload.mergeSha)} 的祖先——记录的合并与被合并工作不对应`
          );
        }
      }
      break;
    }
    case 'escalate': {
      if (t && t.escalates.length) warnings.push(`票 ${num} 已有 escalate 事件——重复升级（警告）`);
      if (t && !t.dispatches.length) warnings.push(`票 ${num} 尚无 dispatch 事件就升级（警告）`);
      break;
    }
    case 'final': {
      // run 级裁决：无 ticket、不随流程形态漂移（reviewer=off 的运行终审照跑照记）。
      // 尚无 merge 事件 = 终审跑在票闭环之前，属流程异常而非事实矛盾——警告不拒绝。
      // 多轮终审 = 多条事件：不设 round 校验、不设同事件去重（一律以最新裁决为准）。
      if (!events.some((e) => e.type === 'merge')) {
        warnings.push(
          '本 run 尚无 merge 事件就有 final——终审通常发生在全部票闭环之后（流程异常，警告不拒绝）'
        );
      }
      break;
    }
    case 'close': {
      // 显式放弃只豁免完成/终审门；schema、初始化与已封账拒写仍在此前执法。
      if (payload.outcome === 'abandoned') break;
      const blockers = closeBlockers({ events, truth });
      if (blockers.length) {
        reasons.push(
          `封账被拒：${blockers.length} 张票未闭环——` +
            blockers.map((b) => `票 ${b.num}（${b.reason}，无 merge）`).join('；') +
            '。先完成合并，升级不代表完成；spec 母票 / resolved 研究票等非任务票不阻塞'
        );
      }
      // 正常完成（ADR-0009）：有合并须有终审；凡最新 not_ready 均拒绝。
      // 零合并不要求补 final，但已有裁决仍须遵守；用户放弃须显式 abandoned。
      const mergeCount = events.filter((e) => e.type === 'merge').length;
      const latest = latestFinal(events);
      if (mergeCount && !latest) {
        reasons.push(
          `封账被拒：本 run 有合并工作（${mergeCount} 条 merge 事件）但尚无终审裁决——先记账 ` +
            'final --final-verdict(ready|ready_with_fixes) --run-id <runId>；' +
            '正常完成须最新终审就绪（零合并票的运行不要求补终审）'
        );
      }
      if (latest?.payload.finalVerdict === 'not_ready') {
        reasons.push(
          `封账被拒：最新终审裁决为 not_ready（runId ${shortRunId(latest.payload.runId)}，seq ${latest.seq}）——` +
            '正常完成须 ready / ready_with_fixes；用户明确放弃时用 close --outcome abandoned'
        );
      }
      break;
    }
    case 'anomaly': {
      // 补正链指针（票 03）：「正整数」一档由 schema 的 parseFlags 执法，此处执法后两档——
      // 小于当前序号（不得指向未来或自身）与对应事件存在（含序号有洞的账）。违规拒绝，无绕过旗标。
      if (payload.refSeq !== undefined) {
        const n = refSeqNumber(payload.refSeq); // 数值形态经 schema 的单一转换点归一
        const currentSeq = (events.at(-1)?.seq ?? 0) + 1; // 本事件将拿到的序号
        if (n >= currentSeq) {
          reasons.push(
            `refSeq=${n} 不小于当前序号 ${currentSeq}——refSeq 只能指向已入账的既有事件（不能指向未来或自身）`
          );
        } else if (!events.some((e) => e.seq === n)) {
          reasons.push(
            `refSeq=${n} 指向的事件不存在——当前事件流没有 seq=${n} 的事件（append-only 序号被破坏？）；` +
              '指不到对应事件时去掉 --ref-seq 重记'
          );
        }
      }
      break;
    }
    default:
      break; // pr：无额外门
  }
  return { ok: reasons.length === 0, reasons, warnings };
}

// ------------------------------------------------------------------
// 对账：账实差异核验（check 的退出码语义由此驱动）
// ------------------------------------------------------------------

function reconcile({ events, truth }) {
  const diffs = [];
  const warnings = [...(truth.ticketsWarning ? [truth.ticketsWarning] : [])];
  const sealed = events.some((e) => e.type === 'close');
  const idx = indexByTicket(events);
  const branchPrefix = branchPrefixOf(events);

  // 1) 事件流完整性：单调序号从 1 连续；时间戳不回拨
  events.forEach((e, i) => {
    if (e.seq !== i + 1) {
      diffs.push(`事件流序号异常：第 ${i + 1} 行 seq=${e.seq}，期望 ${i + 1}（append-only 被破坏？）`);
    }
  });
  for (let i = 1; i < events.length; i++) {
    if (String(events[i].ts) < String(events[i - 1].ts)) {
      warnings.push(`第 ${i + 1} 行时间戳早于前一行（时钟回拨？）：${events[i].ts}`);
    }
  }

  const trackerOk = !truth.ticketsWarning;
  const files = new Map(truth.tickets.map((t) => [t.num, t]));
  // 票集边界（票 04）：点 3 与点 7 共用。init 冻结了票号清单 → 只有边界内的票属本 run 的证据面。
  const frozen = frozenTicketSet(events);

  // 2) 票文件缺失（仅在 tracker 枚举成功时才可判定）
  if (trackerOk) {
    for (const num of idx.keys()) {
      if (!files.has(num)) diffs.push(`票 ${num} 在事件流中出现，但票文件缺失`);
    }
  }

  // 3) 票文件 Status vs 账（含零事件票：任务票被手工 resolved 而账上无迹，同样算漂移）
  // 票集边界（票 04）：边界外的票不属本 run 的证据面——它们没在本 run 事件流里出现是正常的
  // （兄弟 run 交付 / 本票集外），拿它们报「账实差异」只会把读者引向不存在的缺口。
  for (const [num, file] of files) {
    if (frozen && !frozen.includes(num)) continue;
    const t = idx.get(num);
    if (t?.merges.length && file.status !== 'resolved') {
      diffs.push(`票 ${num} 文件 Status 为 ${file.status}，账上已有 merge（应 resolved）`);
    }
    if (isTaskFile(file) && file.status === 'resolved' && !t?.merges.length && !t?.escalates.length) {
      diffs.push(`票 ${num} 文件 Status 为 resolved，账上无 merge/escalate 事件`);
    }
  }

  // 4) 未入账合并：git 有 ticket-NN 令牌的合并提交，事件流无对应 merge 事件
  if (truth.mergesWithTokens === null) {
    if (events.length) warnings.push('无 init 基线——未入账合并扫描不可用（降级）');
  } else {
    for (const m of truth.mergesWithTokens) {
      for (const num of m.tokens) {
        if (!idx.get(num)?.merges.length) {
          diffs.push(`git 有票 ${num} 的合并提交 ${short(m.sha)}，事件流无 merge 事件`);
        }
      }
    }
  }

  // 5) 分支存在性（封账后清理属正常，跳过）
  if (!sealed) {
    const nums = new Set([...files.keys(), ...idx.keys()]);
    for (const num of nums) {
      const t = idx.get(num);
      if (!t) continue;
      const merged = t.merges.length > 0;
      const escalated = t.escalates.length > 0;
      // 分支期望自锚定（settled）起成立：仅派发未结算的票，分支尚未由编排器建立，不核验
      const anchored = t.settles.length > 0;
      const bname = TICKET_BRANCH(num, branchPrefix);
      if (!merged && !escalated && anchored && !truth.branchExists(bname)) {
        diffs.push(`票 ${num} 未合并但分支 ${bname} 不存在`);
      }
      if (merged && truth.branchExists(bname)) {
        diffs.push(`票 ${num} 已合并但分支 ${bname} 仍存在（应清理）`);
      }
    }
  }

  // 6) anomaly 的 refSeq 补正链（票 03）：越界/悬空 → 账实差异。写点已执法，此处兼住手改
  // 事件流或降级再生后留下的坏链；无 refSeq 的旧账零行为变化。
  const seqSet = new Set(events.map((e) => e.seq));
  for (const e of events) {
    if (e.type !== 'anomaly' || e.payload?.refSeq === undefined) continue;
    const n = refSeqNumber(e.payload.refSeq); // 数值形态经单一转换点归一（兼住手改/降级再生留下的字符串或坏值）
    if (n == null || n >= e.seq || !seqSet.has(n)) {
      diffs.push(
        `第 ${e.seq} 行 anomaly 的 refSeq=${e.payload.refSeq} 不是指向既有事件` +
          `（须为正整数、小于自身序号 ${e.seq}，且该序号已入账）`
      );
    }
  }

  // 7) 票集边界（票 04）：init 冻结了票号清单后，事件流里出现边界外票 = 手改事件流（写点 gateAdd 会拒），
  // 属机器可证矛盾 → 账实差异。票文件项按「基线提交里是否已存在该文件」二分：
  //   - 基线里就有 → 兄弟 run 交的票 / 本票集外的票（同一 feature 目录并行 run 的常态）→ 警告；
  //     拿它判红会让这类 run 的 check 永远非零，把读者引向不存在的缺口。
  //   - 基线里没有 → 中途偷加票 → 账实差异（原有保障不变）。
  //   判定不可得（无 fileAtSha 钩子 / 无 filePath / 无 baselineSha）→ 保守按差异处理（fail-closed）。
  // 无冻结边界的旧账零行为变化。票文件项仅在枚举可用时判（同点 2 的口径）。
  // frozen 已在点 3 声明（同一函数作用域）。
  if (frozen) {
    for (const num of idx.keys()) {
      if (!frozen.includes(num)) {
        diffs.push(`票 ${num} 在事件流中出现，但不在 init 冻结的票集边界内（${frozen.join(',')}）——中途加票？`);
      }
    }
    if (trackerOk) {
      const baselineSha = events.find((e) => e.type === 'init')?.payload?.baselineSha;
      const endSha = runEndSha(events, truth.head);
      const at = (sha, file) =>
        file.filePath && typeof truth.fileAtSha === 'function' ? truth.fileAtSha(sha, file.filePath) : null;
      for (const [num, file] of files) {
        if (frozen.includes(num)) continue;
        const atBaseline = at(baselineSha, file);
        const atEnd = at(endSha, file);
        if (atBaseline) {
          warnings.push(
            `票文件 ${file.file}（票 ${num}）在本 run 基线提交里就已存在，不在冻结边界内（${frozen.join(',')}）——` +
              '兄弟 run 交付 / 本票集外票，本 run 不接管（不阻塞）'
          );
        } else if (sealed && atEnd === false) {
          // 已封账且该文件在封账时点不存在 → 后续 run 的产物，不拿后账算前账
          warnings.push(
            `票文件 ${file.file}（票 ${num}）不在冻结边界内（${frozen.join(',')}），且在本 run 封账之后才出现——` +
              '后续 run 的票，本 run 不接管（不阻塞）'
          );
        } else {
          // 未封账的 run 里，任何「基线没有、却躺在 issues 目录里」的边界外票都按偷加票处理（fail-closed）
          diffs.push(
            `票文件 ${file.file}（票 ${num}）在 init 冻结的票集边界外（${frozen.join(',')}）——中途偷加票`
          );
        }
      }
    }
  }

  return { diffs, warnings };
}

// ------------------------------------------------------------------
// 终审平台证据核验（check 专用，best-effort）
// ------------------------------------------------------------------

// final 事件的 runId 指向的平台子代理证据是否还在（探测由 truth.finalEvidence 注入）。
// 不可核验或已被清理 → 逐条警告，绝不影响退出码：误杀不可核验的账比漏报更糟。
// 只在 check 的 stdout 出现，不进台账——台账由事件流 + 真相层确定性再生，不随 HOME 下的
// 平台产物漂移（对账结论段的语义是账实差异计数，spec 已定不在此加终审段）。
function finalEvidenceWarnings({ events, truth }) {
  const warnings = [];
  const seen = new Set();
  for (const e of events) {
    if (e.type !== 'final') continue;
    const runId = e.payload?.runId;
    if (!runId || seen.has(runId)) continue; // 同一 runId 被多轮引用只报一次
    seen.add(runId);
    const probe = truth.finalEvidence ? truth.finalEvidence(runId) : null;
    if (probe?.found) continue;
    const why = probe?.dir
      ? `产物目录 ${probe.dir} 中无该 runId 的产物（可能已被平台清理）`
      : '平台会话产物目录不可得（不可核验）';
    warnings.push(
      `终审平台证据核验：final seq ${e.seq} 的 runId ${runId} —— ${why}（best-effort 核验，不影响退出码）`
    );
  }
  return warnings;
}

// ------------------------------------------------------------------
// 台账再生（四段 markdown）
// ------------------------------------------------------------------

const TABLE_HEADER =
  '| ticket | title | status | blockedBy | coderRunId | coderWorktree | branch | headSha | mergedIn | fixes | escalated |';
const TABLE_RULE = '|---|---|---|---|---|---|---|---|---|---|---|';

function prState({ events, truth }) {
  const prs = events.filter((e) => e.type === 'pr');
  if (prs.length) return prs.at(-1).payload.state;
  if (!truth.remoteUrl) return 'none';
  // 收尾面探测（票 05 契约化）：探测能力来自契约 prProbe 模板——无模板的契约
  //（local 无 tracker 写面等）不探测，标 unknown 不编造；探测失败同标 unknown。
  if (!truth.prProbe) return 'unknown';
  const init = events.find((e) => e.type === 'init');
  if (!init) return 'unknown';
  return truth.prProbe(init.payload.branch) ?? 'unknown';
}

function deriveRows({ events, truth, degraded }) {
  const idx = indexByTicket(events);
  const branchPrefix = branchPrefixOf(events);
  const nums = new Map(truth.tickets.map((t) => [t.num, t]));
  for (const num of idx.keys()) if (!nums.has(num)) nums.set(num, null);
  const rows = [];
  // 票号数值排序（ADR-0004）：票号空间是 tracker 原生编号，混位数（02 / 205 / 1042）下
  // 字典序会乱；表格行序即前沿取票顺序，按数值键排。
  for (const num of [...nums.keys()].sort((a, b) => Number(a) - Number(b))) {
    const file = nums.get(num);
    const t = idx.get(num) ?? emptyIdx();
    const touched = t.dispatches.length || t.settles.length || t.verdicts.length || t.fixes.length;

    let status;
    if (degraded) status = file?.status ?? 'unknown';
    else if (t.merges.length) status = 'done';
    else if (t.escalates.length) status = 'escalated';
    else if (touched) status = 'claimed';
    else status = isTaskFile(file) ? 'open' : (file?.status ?? 'open');

    const blockedBy = file?.blockedBy?.length ? file.blockedBy.join(', ') : '—';
    const title = String(file?.title ?? '(票文件缺失)').replace(/\|/g, '\\|'); // 转义竖线防破表

    let coderRunId;
    if (degraded) coderRunId = touched || t.merges.length ? 'unknown' : '—';
    else if (t.fixes.length) {
      coderRunId = `${t.dispatches[0]?.payload.runId ?? '?'}→fix ${t.fixes.at(-1).payload.resumeRunId}`;
    } else if (t.dispatches.length) coderRunId = t.dispatches.at(-1).payload.runId;
    else coderRunId = '—';

    let coderWorktree;
    if (degraded) coderWorktree = 'unknown';
    else {
      const wts = [...t.dispatches, ...t.settles].filter((e) => e.payload.worktree);
      if (!wts.length) coderWorktree = '—';
      else {
        const wt = wts.at(-1).payload.worktree;
        coderWorktree = truth.hasWorktree(wt) ? wt : '(已清理)';
      }
    }

    const bname = TICKET_BRANCH(num, branchPrefix);
    let branch;
    if (degraded) branch = truth.branchExists(bname) ? bname : '—';
    else if (touched || t.merges.length) {
      branch = bname + (t.merges.length && !truth.branchExists(bname) ? '(已删)' : '');
    } else branch = '—';

    let headSha;
    if (degraded) headSha = touched || t.merges.length ? 'unknown' : '—';
    else {
      const sha = t.settles.at(-1)?.payload.headSha ?? t.merges.at(-1)?.payload.headSha;
      headSha = sha ? short(sha) : '—';
    }

    let mergedIn;
    if (degraded) mergedIn = t.merges.length ? 'unknown' : '—';
    else mergedIn = t.merges.length ? short(t.merges.at(-1).payload.mergeSha) : '—';

    const fixes = degraded ? (t.fixes.length ? 'unknown' : '—') : String(t.fixes.length);
    const escalated = degraded ? (t.escalates.length ? 'unknown' : '—') : t.escalates.length ? 'escalated' : '—';

    rows.push({
      num,
      cells: [num, title, status, blockedBy, coderRunId, coderWorktree, branch, headSha, mergedIn, fixes, escalated],
    });
  }
  return rows;
}

function renderHeader({ events, truth }) {
  const init = events.find((e) => e.type === 'init');
  const close = events.find((e) => e.type === 'close');
  const lines = [];
  if (!init) {
    lines.push('state: unknown（事件流缺失——降级再生）', '');
    return lines.join('\n');
  }
  const p = init.payload;
  lines.push(close ? `state: complete（封账 ${compactTime(close.ts)}）` : 'state: running');
  if (close) lines.push(`outcome: ${close.payload?.outcome ?? 'unknown（旧记录未记录结果）'}`);
  lines.push(`branch: ${p.branch}`);
  lines.push(`branchBase: ${p.branchBase}`);
  lines.push(`baselineSha: ${p.baselineSha}`);
  lines.push(`spec: ${p.spec}`);
  lines.push(`testCommand: \`${p.testCommand}\``);
  lines.push(`tracker: ${p.tracker}`);
  // 票集边界（票 04）：init 冻结的票号清单（可选旗标）——与 flow: 同为 init 快照形态，
  // 冻结边界如实展示（无旗标的旧账自然无此行）。
  if (p.tickets !== undefined) lines.push(`tickets: ${p.tickets}`);
  const flow = flowShape(events);
  lines.push(
    `flow: reviewer=${flow.reviewer ? 'on' : 'off'}, maxConcurrent=${flow.maxConcurrent}`
  );
  if (p.maxFixRounds !== undefined) {
    lines.push(`historicalMaxFixRounds: ${p.maxFixRounds}（历史记录，不再生效）`);
  }
  lines.push(`pr: ${prState({ events, truth })}`);
  // final: 与 pr: 同为终局状态类事实，两行对称；多轮终审取最新一条，无 final 时显示 none
  const fin = latestFinal(events);
  lines.push(fin ? `final: ${fin.payload.finalVerdict} (${shortRunId(fin.payload.runId)})` : 'final: none');
  lines.push('');
  return lines.join('\n');
}

function renderTable({ events, truth, degraded }) {
  const rows = deriveRows({ events, truth, degraded });
  const lines = [TABLE_HEADER, TABLE_RULE];
  for (const r of rows) lines.push(`| ${r.cells.join(' | ')} |`);
  lines.push('');
  return lines.join('\n');
}

function renderEvent(e) {
  const p = e.payload ?? {};
  const parts = [];
  switch (e.type) {
    case 'init':
      parts.push(
        `branch=${p.branch}`,
        `branchBase=${p.branchBase}`,
        `baselineSha=${short(p.baselineSha)}`,
        `spec=${p.spec}`,
        `testCommand=\`${p.testCommand}\``,
        `tracker=${p.tracker}`
      );
      if (p.tickets !== undefined) parts.push(`tickets=${p.tickets}`);
      if (p.reviewer !== undefined) parts.push(`reviewer=${p.reviewer}`);
      if (p.maxFixRounds !== undefined) parts.push(`maxFixRounds=${p.maxFixRounds}（历史记录，不再生效）`);
      if (p.maxConcurrent !== undefined) parts.push(`maxConcurrent=${p.maxConcurrent}`);
      break;
    case 'dispatch':
      parts.push(`ticket=${p.ticket}`, `key=${p.key}`, `runId=${p.runId}`);
      if (p.worktree) parts.push(`worktree=${p.worktree}`);
      break;
    case 'settled':
      parts.push(`ticket=${p.ticket}`, `round=${p.round}`, `headSha=${short(p.headSha)}`);
      if (p.worktree) parts.push(`worktree=${p.worktree}`);
      if (p.gate) parts.push(`gate="${p.gate}"`);
      break;
    case 'verdict':
      parts.push(`ticket=${p.ticket}`, `round=${p.round}`, `verdict=${p.verdict}`);
      if (p.findings) parts.push(`findings=${p.findings}`);
      if (p.revRunId) parts.push(`revRunId=${p.revRunId}`);
      break;
    case 'fix':
      parts.push(`ticket=${p.ticket}`, `fixNo=${p.fixNo}`, `key=${p.key}`, `resumeRunId=${p.resumeRunId}`);
      break;
    case 'merge':
      parts.push(`ticket=${p.ticket}`, `headSha=${short(p.headSha)}`, `mergeSha=${short(p.mergeSha)}`);
      break;
    case 'escalate':
      parts.push(`ticket=${p.ticket}`);
      break;
    case 'final':
      // 紧凑裁决形式：final verdict=… （不是 final finalVerdict=… 的键名 stutter）；runId 用短码
      parts.push(`verdict=${p.finalVerdict}`, `runId=${shortRunId(p.runId)}`);
      if (p.findings) parts.push(`findings=${p.findings}`);
      break;
    case 'pr':
      parts.push(`state=${p.state}`);
      if (p.url) parts.push(`url=${p.url}`);
      break;
    case 'anomaly':
      // 补正链指针（票 03）：refSeq 指向本异常所针对/更正的既有事件，渲染为 ↩ ref-seq N
      // （不再重复 payload 展开的 refSeq= 键）。其余键照旧走 payload 展开——
      // 无 refSeq 的旧账行渲染逐字不变。
      if (p.refSeq != null) parts.push(`↩ ref-seq ${p.refSeq}`);
      for (const [k, v] of Object.entries(p)) {
        if (k === 'refSeq') continue;
        parts.push(`${k}=${v}`);
      }
      break;
    case 'close':
      parts.push(`outcome=${p.outcome ?? 'unknown（旧记录未记录结果）'}`);
      break;
    default:
      for (const [k, v] of Object.entries(p)) parts.push(`${k}=${v}`);
  }
  if (p.note) parts.push(`note="${p.note}"`);
  let line = `[${e.seq}] ${compactTime(e.ts)} ${e.type}${parts.length ? ' ' + parts.join(' ') : ''}`;
  if (e.warn?.length) line += `  ⚠ ${e.warn.join('；')}`;
  return line;
}

function renderTimeline({ events, degraded }) {
  const lines = ['## 时间线', ''];
  if (degraded || !events.length) {
    lines.push('（事件流缺失——时间线不可再生）', '');
    return lines.join('\n');
  }
  for (const e of events) lines.push(`- ${renderEvent(e)}`);
  lines.push('');
  return lines.join('\n');
}

function renderRecon({ events, recon }) {
  const lines = ['## 对账结论', ''];
  if (!recon.diffs.length) {
    lines.push(`✓ 账实一致（票 ${countTickets(events)} 张，事件 ${events.length} 条）`);
  } else {
    lines.push(`✗ 发现 ${recon.diffs.length} 处账实差异：`);
    recon.diffs.forEach((d, i) => lines.push(`${i + 1}. ${d}`));
  }
  for (const w of recon.warnings) lines.push(`⚠ ${w}`);
  lines.push('');
  return lines.join('\n');
}

function renderLedger({ slug, events, truth, recon, degraded }) {
  const lines = [`# ${slug} — implement ledger`, ''];
  lines.push(renderHeader({ events, truth }));
  lines.push(renderTable({ events, truth, degraded }));
  lines.push(renderTimeline({ events, degraded }));
  lines.push(renderRecon({ events, recon }));
  return lines.join('\n');
}

module.exports = {
  TICKET_BRANCH,
  branchPrefixOf,
  closeBlockers,
  countTickets,
  finalEvidenceWarnings,
  flowShape,
  frozenTicketSet,
  gateAdd,
  indexByTicket,
  latestFinal,
  reconcile,
  renderLedger,
  runEndSha,
};
