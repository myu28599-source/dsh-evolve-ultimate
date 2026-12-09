# 增量交付记录

## v2.1.0（主题跟随 + 精读三档 + 手机端适配 + 悬浮球 dock，2026-12-09）

- **设置页跟随宿主主题**：`client.js` 的 `T` 拆成 `T_DARK`（现值原样）+ `T_LIGHT`；新增 `useHostTheme()`，优先读 `body[data-ds-dark-theme]`（MutationObserver 监听），兜底 `matchMedia('(prefers-color-scheme: light)')`，默认深色。`PANEL`/`CARD`/`BTN`/`INPUT` 等样式常量改成 `T` 的函数、渲染时取值，`GRAD_BG`/`GRAD_HEAD`/`#ffffff` 全部走令牌；grep 核查后 `client.js` 的 `#` 色值只剩两套令牌定义。
- **精读模型三档**：`src/config.js` 新增 `auxModel.mode`（`agnes`/`host`/`custom`，默认 `agnes`）与 `AGNES_API_BASE`（`https://apihub.agnes-ai.com/v1`，中国站 `https://api.agnes-ai.cn/v1` 备选）；`normalizeConfig()` 在 merge 后做迁移（显式 mode 优先；`transport=openai` → custom；`transport=host` + agnes → agnes，地址补填、已填地址/Key 保留；`transport=host` + 其他 provider → host，provider/model 置空；字符串简写仍支持）。`src/rerank.js` 新增 `auxRequestIdentity()`：host 模式三个调用点省略 provider/model。`index.js` 按 mode 选流：agnes/custom 有地址+Key 时直连（账本记 `agnes` / `openai-compatible`），否则回落宿主 stream；host 模式恒走宿主 stream，状态行记 `host`。`src/aux-openai.js` 的 `testAuxConnection` 改判 mode（agnes/custom 可测，agnes 缺地址/模型时先补预设；host 返回“没有可测试的自定义 API”）。`src/panel.js` 白名单加 `auxModel.mode`。`client.js` 设置页按 mode 显隐字段（`visibleSettingsFields(mode)` 纯函数，可测）：agnes 只留 Key + 预设说明，host 只留说明，custom 全字段；测试按钮改名“测试精读模型连接”，host 下禁用。`cordis.patch.yml` 示例改新写法。README（中/英）同步改写，隐私段落更新：默认 Agnes 直连下沉淀样本会发往 Agnes 地址（需填 Key；未填 Key 不发任何请求），host 恢复零外呼。
- **手机端适配**：记忆/技能/审计行的标题容器与按钮组加 `flexWrap` 换行，标题 `flex: 1 1 220px` + `minWidth: 0`，`命中/时间` 加 `whiteSpace: nowrap`，搜索区 select 改 `flex: 1 1 140px`，同步冲突行同改。详情面板（记忆/技能）加右上角 ✕ 关闭按钮与底部整宽“收起详情”按钮，点标题行收起保留。
- **dock 悬浮球**：无待批且提醒开启时不再渲染整条瘦条，改为 44px 固定位置 `E` 圆球（`position: fixed, right: 16, bottom: 84`）；点球展开命令 chips，处理完（提案清零）回待机；有待批仍自动弹出审批卡；展开/收起用 220ms `opacity`+`transform` 入场动画（`@keyframes evolve-dock-in`，首次渲染时注入一次）；`dockEnabled=false` 仍返回 null；`reminders.enabled=false` 时保持原命令小条。注意：`position: fixed` 在 `conversation.composer.dock` 插槽里是否会被裁剪未在真机验证（若被裁剪，改插槽内右对齐小圆球）。
- **版本与测试**：`package.json`、README.md、README.en.md 同步为 2.1.0；`docs/ARCHITECTURE.md`、`docs/DETAIL.md` 精读相关行同步；`cordis.patch.yml` 示例更新。全量 `npm test`：239 项，238 通过 / 1 跳过（可选 jieba）/ 0 失败；基线 230 项（229 通过 / 1 跳过 / 0 失败），新增 9 项测试（mode 迁移、agnes/custom 测试连接、host 请求省略 provider/model、字段显隐、悬浮球、审批卡弹出、panel 白名单）。

## 增量 6（去重提案卡死修复，2026-12-08，并入 v2.0.0）

**症状**：`reflect_session` 调度任务成批 `failed`，`last_error` 全是 `evolve: memory not created (near-duplicate)`。同时库里堆着一批 `status='approved'` 但 `payload_json` 里没有 `_applied` 的提案——既不再被应用、也不会回到待批队列。生产库实测：63 条失败任务、219 条卡死提案，且这 219 条的标题**只有一种**（`重复错误：tool`）。

**根因（两个缺陷叠加）**：

1. **`applyProposal` 把去重当失败**：`remember()` 返回 `duplicate` / `near-duplicate` 时直接 `throw`。而 `createProposal` 的 INSERT 在 `db.tx()` **之外**已经提交，抛错只回滚应用阶段 —— 提案永远停在 `approved`，整条 `reflect_session` 任务被判失败并重试，三次后进 `failed`。
2. **标题粒度太粗**：`reflect.js` 用 `重复错误：${sample.split(':')[0]}` 造标题，`tool: FS_EDIT_NOT_FOUND` 与 `tool: INVALID_ARGS` 都塌成 `重复错误：tool`。不同错误挤进同一个标题、互相判成近似重复 —— 这才是 near-duplicate 的真正来源。

**修复**：

- `src/proposal.js`：`memory_write` 分支把 `duplicate` / `near-duplicate` 当**幂等成功**处理（`created=false`，附 `deduped` 与 `similarity`），不再抛错。
- `src/proposal.js`：`rollbackProposal` 只有 `applied.created === true` 才 tombstone，否则记进 `report.skipped`。否则回滚一条去重提案会删掉用户自己的记忆。
- `src/reflect.js`：标题保留完整 sample；新增 `hasOpenProposal` 去重闸（`LIKE` 元字符按字面转义 —— 错误码带 `_`，是单字符通配符）；已存在同名记忆时同样消费信号（`dedupe:existing-proposal`），避免每轮巡检白跑。
- `src/command.js`：`/evolve rollback` 在 `reverted` 为空时输出「无（该提案未新建数据）」，不再打印空串。
- `src/version.js`（新增）：`pluginVersion()` 从 `package.json` 读版本。此前 `index.js` 的 `plugin.apply` 审计行写死 `0.2.0`、`panel.js` 快照写死 `2.0.0`，已双双与清单脱节；现在两处共用同一个来源。
- `spike/retire-stranded-proposals.mjs`（新增）：一次性存库清理。把 `status='approved' AND payload_json NOT LIKE '%"_applied"%'` 的提案改为 `rejected`，每条写一行 `proposal.retired-stranded` 审计，**不删行**。默认 dry-run，加 `--write` 才落库。

**测试**：230 项全过（原 224 + 新增 6）——去重应用、近似重复应用并报相似度、回滚去重不误删原记忆、不同错误保留不同标题、`LIKE` 元字符按字面匹配、已存在记忆消费信号。

**存量处置**：清理前把 `evolve.db` / `-wal` / `-shm` 三个文件一并备份，停插件后执行 `--write`，219 条归档为 `rejected` 并留 219 行审计。清理后卡死提案归零，记忆与技能完好，`schema_version` 仍为 3。

**实机验证**：重载插件后手动触发调度器，`reflect_session` 返回 `done`；连跑 5 次全部 `done`、`attempts=1`、无 `last_error`。

## 增量 5（v2.0.0 易过期记忆复核，2026-12-08）

本增量与 v0.2.1 / v0.3.0 / v0.4.0 累积栈一并作为重大版本 **2.0.0** 发布（`package.json` 与面板 `plugin.version` 同步为 `2.0.0`）。

- **确定性分类器**：新增 `src/volatility.js` 的 `classifyVolatility`（纯函数、零模型调用）——`env` 默认 medium、`procedure` 引用外部工具信号 medium、`pitfall` 仅版本信号时 medium；内容信号 `version` / `price` / `superlative` / `model-name` 任一命中 → short，`date` / `url` / `temporal` → medium；tags 含 `volatile` 至少 medium，含 `permanent` / `stable` 强制 null。标签存 `meta_json.volatility`（`tier/reasons/classifiedAt/reviewAfter/lastVerifiedAt/manual`），不改 db DDL。
- **写入与更新打标**：`remember()` 新写入时自动分类（`input.meta.volatility` 显式指定含 null 均尊重并标 `manual`，重复/近重复返回路径不重算）；`updateMemory()` 内容变更时重分类并重启复核时钟、清 `lastVerifiedAt`，`manual` 标记不覆盖。导出 `readVolatility` / `setMemoryVolatility` / `writeVolatilityMeta` / `tierDays` 供 panel 与 proposal 共用。
- **到期复核提案**：新提案类型 `memory_review`（RISK low，guard `ALLOWED_KINDS` 同步）。`reflect.js` 的 `proposeVolatileReviews` 接入 `memory_maintenance` handler（lifecycle 之后）：先 `backfillVolatileTags` 给未打标的超龄旧记忆补标（`reviewAfter` 按 `updated_at + 档期` 锚定、即刻到期，每轮上限 10），再对到期记忆逐条提复核（每轮上限 10；防重复只查 pending/approved，已 applied 的旧复核不挡下一周期）。apply = 确认仍有效（`lastVerifiedAt=now`、`reviewAfter` 续期，正文与状态不动，旧值存 `_applied.previousVolatility`），revert 还原旧时间戳。**取舍**：reject 语义为「已过时」，但 reject 只关提案不自动归档（不改 reject 通用逻辑），README 与面板文案已写明拒绝后请手动归档/更新。`summarize()` 对该类型输出「复核易过期记忆「标题」（档位，已到期）」，天然进 `numberedQueue` → reminders digest 与 dock 收件箱。
- **注入核对提示**：`budget.js` 的条目新增 `note` 字段，`renderEntry` 把 note 渲染在（可能被截断的）正文之后，预算度量包含 note；`inject.js` 对已到期未复核的易过期记忆附 `VOLATILE_DUE_NOTE`（⚠ 可能已过时，使用前先核对），未到期不标记。只改注入副本，不写库。
- **配置与面板**：新增 `volatility {enabled:true, shortDays:30, mediumDays:90}`（normalize 清洗为正整数；`enabled=false` 时不打标、不提复核，已有标签保留）。`panelState` 与 `search-memories` 的记忆条目新增 `volatility {tier, days, reviewAfter, due, manual}`；新动作 `set-memory-volatility`（`short|medium|off`，写审计行 `memory.volatility-set`）；`CONFIG_RULES` 与设置页新增三键/三字段；记忆行显示「易过期·N天」/「待复核」徽章并有轮换标记按钮（短期→中期→关闭）。
- **测试**：新增 `test/unit/volatility.test.js` 7 项（分类档位与人工 tags、remember 落标与 manual 尊重、updateMemory 重分类与 manual 保护、到期复核 apply 续期/rollback 还原 + digest 摘要、兜底补标、注入提示仅标记到期项）；全套 224 项：223 通过 / 0 失败 / 1 跳过（可选 jieba），`npm run check` 通过。

## 增量 4（v0.4.0 技能审计 + 官方技能硬退役 + 会话页待批收件箱，2026-12-08）

- **统一技能审计**：`src/skills.js` 的 `auditSkills` 新增健康分（100 起按信号扣分）与跨技能内容重叠检测（行集合 Jaccard ≥ 0.7 → `duplicate-of:<name>`，每对只报一次）；新增 `src/skill-audit.js` 审 DSH 官方技能——内容 sha1 快照存 kv（`native-audit:<name>`），产出 `missing-version` / `missing-when-to-use` / `stale-content`（`skillAudit.nativeStaleDays`，默认 180）/ `changed-since-last-audit` / `import-diverged` / `resurrected` 及 update/retire/watch 建议。
- **生命周期提案**：`proposeSkillReviews` 分级（退役信号 + 分数 ≤ 50 → `archived`，其余 `stale`；置顶跳过）；新增确定性修订路径——仍在被调用但含重复步骤/重叠信号的技能生成 `skill_update` 草案（删重复行、补 whenToUse，不依赖 aux 模型），同轮不再重复提 review；官方技能生成 `native_skill_review`（medium，apply 只写 kv `native-review:<name>` + 审计行，revert 清除）。scheduler 的 `skill_audit` handler 一轮覆盖三类提案。
- **官方技能硬退役**：新增 `src/native-retire.js` 与提案类型 `native_skill_retire`（high）。批准后整个技能目录 `rename` 到 `<dataDir>/quarantine/native-skills/<dir>-<时间戳>/` 并写 `manifest.json`；隔离前校验目录必须直属 `nativeSkillRoots` 允许根且目录名非隐藏/无分隔符；回滚（rollback）与面板 `restore-native-skill` 均可恢复，原路径已被 DSH 放回时报 `resurrected-conflict` 拒绝覆盖。`approveProposal`/`rollbackProposal` 的 deps 新增 `dataDir` 透传（panel / tools / command 三处调用点已补），缺 dataDir 时 apply 直接失败不静默。面板动作 `retire-native-skill` 沿用 typed-confirmation 高风险范式（confirm 须等于目录名或技能名），另有 `run-skill-audit` 手动触发。
- **待批提醒与 dock 收件箱**：新增 `src/reminders.js` 的 `pendingDigest`（total/byKind/最老等待/超时数/是否升级，阈值来自 `reminders.staleAfterHours` 48h、`escalateAfterDays` 7d）；`panelState` 新增 `reminders`、`nativeAudit`、`quarantined` 字段，官方技能摘要带 score/reasons；版本字段升 `0.4.0`。`client.js` 的 EvolveDock 重写为收件箱：无待批时只剩一行小条（Evolve +「命令」，点开才是原 chips），有待批自动展开审批卡（最多 5 条，批准/拒绝直调 action 接口，高危两段确认），手动收起后有新提案或升级时自动重展开；按 `reminders.dockPollSeconds`（默认 60s）轮询 + focus 刷新，fetch 失败保留上次状态。首次快照到达前保留旧 chips 行，避免审批入口闪烁（既有 client 测试契约不变）。
- **配置**：新增 `reminders {enabled, staleAfterHours, escalateAfterDays, dockPollSeconds}` 与 `skillAudit {nativeStaleDays, retireGraceDays}`（normalize 有下限清洗），面板白名单与设置页字段同步。`native-skills.js` 文件头注释已如实改写：扫描仍只读，写入只发生在高风险提案批准后的隔离动作。
- **测试**：新增 `test/unit/skill-audit.test.js` 10 项（健康分/duplicate-of、官方 stale/changed/import-diverged、隔离→恢复全链路、复活冲突、根外路径拒绝、digest、retire 提案 apply/rollback、review 提案 apply/revert）；全套 217 项：216 通过 / 0 失败 / 1 跳过（可选 jieba），`npm run check` 通过。

## 增量 3（v0.3.0 自定义辅助模型 API，2026-12-08）

- **新功能**：设置面板可把负责技能/记忆沉淀的辅助模型（auxModel）切换为用户自备的 OpenAI 兼容 API。新增 `src/aux-openai.js`：实现与宿主 stream 相同的 chunk 协议（非流式 `/chat/completions`、usage 映射、429 Retry-After、超时中止、错误脱敏），沉淀/踩坑总结/精排三处调用面零改动；限流与失败降级复用既有策略。
- **配置**：`auxModel` 新增 `transport`（`host` 默认 / `openai`）、`apiBase`、`apiKey`、`apiKeyEnv`；Key 解析顺序为面板 Key → 环境变量（默认 `EVOLVE_AUX_API_KEY`）。账本中直连调用记为 provider `openai-compatible`。
- **面板**：白名单新增四键；`apiKey` 为 secret——快照只下发掩码（`••••` + 末 4 位），掩码回传视为未修改不会覆盖真 Key；新增 `aux-test` action（支持用未保存的面板值测试）与设置页「测试自定义 API 连接」按钮。
- **隐私口径**：默认仍零外呼；仅当用户主动启用自定义 API 时，沉淀样本会发送到其配置的地址，README 与面板 hint 均已明示。
- **测试**：新增 `test/unit/aux-openai.test.js` 8 项（请求形状/Key 不入 body、usage 映射、429、掩码、aux-test、引擎选路）；全套 207 项：206 通过 / 0 失败 / 1 跳过（可选 jieba）。

## 增量 2（v0.2.1 修复版，2026-12-08）

- **跨平台路径修复**：`src/native-skills.js` 的 `expandPath` 中 `~` 分支此前直接返回 `path.join(home, …)` 而未像普通分支一样 `path.resolve`；当 home 在当前平台不是绝对路径（如 POSIX 上出现 Windows 风格 `C:/home`）时，extra 根目录会是相对路径，与其他根不一致。现统一 resolve，`test/unit/native-skills.test.js` 在 Linux 上全过（此前 1 项失败）。
- **Node 下限对齐**：插件声明的 `engines.node` 由 `>=22.19.0` 提升为 `>=24.9.0`，与已验证宿主 DSH `0.2.2-rc.5` 的实际要求（`@deepseek-ai/dsh` engines `>=24.9.0`）一致；README / README.en 的 Node 徽章同步。
- **版本**：`0.2.0` → `0.2.1`（package.json 与双语 README 同步）。

## 增量 1（I0–I4 + 复盘/调度器，2026-11-27）

### 变更清单

**新增（代码）**

| 文件 | 作用 |
|---|---|
| `index.js` | Host 插件入口：注册工具 / 提示段 / 技能 provider / 事件钩子 / 调度器定时器 |
| `src/config.js` | 默认配置 + 深合并 + 归一化（含 scheduler 的 snake_case/camelCase 双拼写） |
| `src/db.js` | `node:sqlite` 打开、PRAGMA、幂等迁移、事务包装、语句缓存；schema v2 |
| `src/text.js` | 归一化、jieba 加载（含 `dict.js` 回退）、bigram、指纹、FTS 查询构造、降级状态 |
| `src/ids.js` | 时间前缀 + 随机后缀的排序 id |
| `src/memory.js` | 项目作用域、写入去重/近似重复、修订、恢复、软删除/墓碑、物理清除、生命周期衰减、冲突建链、统计 |
| `src/recall.js` | BM25 通道、bigram 倒排通道、RRF 融合、热度/置信度/时间衰减打分、命中回写 |
| `src/budget.js` | 字符预算装箱、三档降级、硬上限、pin 优先 |
| `src/inject.js` | 生成稳定注入段；无查询时按热度取最近记忆（首轮即有内容） |
| `src/skills.js` | 技能 CRUD、不可变版本、指针回滚、pin 保护、调用计数、体检规则、provider 载荷 |
| `src/guard.js` | 威胁扫描（控制面/指令劫持/凭据/远程执行）+ 变更种类白名单 |
| `src/proposal.js` | 风险分级、审批路径、提案队列、应用器、回滚、审计；申请失败退回队列 |
| `src/ledger.js` | Token 账本、头尾压缩、聚合、留存清理 |
| `src/signals.js` | 重复需求/重复错误信号（窗口计数，有界） |
| `src/ratelimit.js` | 令牌桶、指数退避+抖动、超时、`RateLimitError`/`TimeoutError` |
| `src/scheduler.js` | 持久任务队列：扫描积压、认领、完成/退避/失败、错峰、暂停、审计、状态 |
| `src/reflect.js` | 回合记账、会话复盘（重复错误→坑；重复需求→技能草案）、记忆合并提案、技能体检提案、任务处理器 |
| `src/tools.js` | 11 个 `evolve_*` 工具（模型侧全部读写入口） |
| `locale/{en,zh}.json`、`icon.svg`、`docs/DETAIL.md`、`README.md` | 展示资源与文档 |
| `test/**`（7 个测试文件 + helpers） | 106 项测试 |
| `spike/*` | 地勘脚本（SQLite/FTS5、Host 运行时、导入冒烟、实时库只读检查） |

**数据模型**：新增 `reflect_log`、`scheduler_task`（`dedupe_key UNIQUE`）、`scheduler_run`；schema 版本 1 → 2（幂等迁移）。

**配置新增**：`scheduler.{enabled, interval_minutes, idle_only, night_window, max_concurrency, misfire_grace_minutes}`（同时接受 camelCase）。

### 调度器（按补充要求实现）

- 与事件钩子并行的独立兜底：会话结束 `agent/disposed` 立即复盘；调度器周期性扫描 `reflect_log.turns > reflected_turns` 的会话。
- 队列落盘（`scheduler_task`），冷启动后可继续认领；`dedupe_key` 唯一键保证同一会话同一回合不重复复盘、同一日不留多份维护任务。
- 认领采用 `UPDATE … WHERE status='pending'` 的条件更新，天然防重入；上限 `max_concurrency`。
- 限流/超时/失败 → 退回 `pending` 并设 `not_before`（60s 起指数退避），超过 `max_attempts` 才 `failed`；主流程不受影响。
- 错峰：重任务（技能体检、记忆维护、技能草案）只在 `night_window` 内认领；白天只跑轻量复盘。运行压力 `pressure` 会把间隔拉长最多 3 倍。
- 每次触发写审计（`scheduler.trigger`）并留 `scheduler_run` 明细（扫描/入队/认领/完成/挂起/失败/降级/是否 misfire）。
- 手动控制：`evolve_scheduler` 的 `status` / `pause` / `resume` / `run`；暂停状态写入 `kv`，重启后保持。

### 测试结果

```
node --test "test/unit/*.test.js" "test/integration/*.test.js"
tests 106  pass 106  fail 0   (~0.97s)
```

| 文件 | 项数 | 覆盖 |
|---|---|---|
| core.test.js | 17 | 配置合并/夹取/别名、文本归一与分词降级、迁移幂等、事务回滚、未来 schema 拒绝 |
| memory.test.js | 21 | 项目隔离、去重、近似重复、修订/恢复、软删除、墓碑与清除、生命周期与 pin、冲突建链、BM25/bigram/RRF、热度、半衰期、预算三档 |
| skills.test.js | 15 | 命名校验、版本不可变、指针回滚、pin 保护、墓碑不可重建、provider 载荷、跨项目可见性、调用计数、体检规则；威胁扫描 |
| gate.test.js | 18 | 风险→审批路径、拦截、自动应用、排队批准、拒绝、技能/记忆回滚、创建回滚后可复活、物理删除不可回滚、pin 删除被拒并退回队列、体检标记与撤销、队列排序、账本与压缩、留存 |
| scheduler.test.js | 23 | 令牌桶/退避/超时/降级、夜间窗口与跨零点、幂等入队、积压扫描与不重复、not-due/paused/disabled/idle_only、完成后审计、限流挂起、重试上限、错峰延后、冷启动恢复、状态汇总；复盘只跑一次、重复错误成坑、重复需求成草案且去重、合并提案、体检提案、维护执行 |
| jieba.test.js | 1 | 真实 `@node-rs/jieba` 在 Node 侧切词与吞吐（缺包自动 skip） |
| plugin.test.js（集成） | 11 | 真实 `apply()`：工具/提示段/provider 注册；跨会话注入；中文召回；共享库下的项目隔离；技能提案→批准→挂载→回滚；写入守卫；重复需求经调度器长出草案且不重复；暂停/恢复；归档后不再召回；usage 入账 |

### 运行中实例的实测（非测试替身）

| 动作 | 结果 |
|---|---|
| `plugin_manager install_bundle` | `application: applied`，`pnpm` 成功，profile 以 `link:` 挂载 |
| `evolve_status` | `schemaVersion=2`、`tokenizer.kind=jieba`（原生词典在 Electron 宿主内加载成功）、账本已记本会话 usage |
| `evolve_remember` | `action=created`，文本 `E:\...` 中文正常 |
| `evolve_recall` | BM25 与 bigram 双通道命中同一行，`score=0.86` |
| `evolve_skill_save` → `evolve_review approve` | 提案 `medium/pending` → `applied`；随后**技能目录立即出现 `dsh-plugin-smoke-test`**（Hot mount 生效） |
| `evolve_propose(memory_update)` → `approve` → `rollback` | 记忆版本 2 → 回滚后正文恢复为 v1（`evolve_recall` 复读确认） |
| 磁盘取证 | `evolve.db`（286KB + WAL）：memory/memory_rev/skill/skill_version/proposal（applied + rolled_back）/audit 4 行/token_ledger 22 行 |

### 已知风险

1. **数据目录默认落在 `~/.dsh-evolve-ultimate`**：Harness 宿主进程里没有 `DSH_PROFILE_DIR`（只有 shell 有），所以 profile 作用域要靠 patch 里显式 `dataDir`；多 profile 共用一个库时项目隔离仍成立、但库是共享的。已在 `evolve_status` 输出 `dataDir`，文档已改。
2. **安装后改源码不热更**：装的是 junction，重启 Harness 即生效；本次新增的 `dataDir` 字段要重启后才会出现在运行实例输出里。
3. **精读层（auxModel）尚未接线**：配置项、频控/退避/超时/降级设施（`ratelimit.js`）已就位并被调度器复用，但 `llm.stream` 调用与 RRF 降级分支留到下一增量。
4. **同步层未实现**：`sync.*` 配置为占位，开启不产生任何网络活动（这一点写在 DETAIL 里，避免误解）。
5. **客户端审批面板未实现**：审批目前走 `evolve_review` 编号队列（键盘可用）+ 宿主原生审批。
6. **调度器定时器只在 Harness 进程存活时走**：跨进程的定时可靠性依赖重启后的积压扫描（已测冷启动恢复）。
7. **`agent/turn-stopping` 与 `tools/post-execute` 尚未接线**：前者用于「每 N 轮」，后者用于工具输出压缩；压缩逻辑与账本已测，接线留待下一增量（涉及 waterfall 返回值语义，需在真实会话里验一次）。
8. 技能正文/记忆正文上限（20k/8k 字符）为硬限制；超长内容会被截断或拒绝。
9. 语义相似度用 token Jaccard，确定性但粗；真正的近义合并要靠精读层。

### 下一步

1. **I5 精读**：`src/rerank.js` 用 `ctx.llm.stream` + `ratelimit.runWithPolicy`；候选 30–120 条 → 排序/合成；限流时回退 RRF 或挂起任务；补集成测试（mock stream）。
2. **接线 `tools/post-execute`**：压缩超长非错误输出并记「原本/实际」；在真实会话里验证 `PostToolDecision` 不破坏其它插件。
3. **接线 `agent/turn-stopping`**：每 N 轮入队复盘（50ms 硬超时）。
4. **I8 同步**：导出 JSONL + 技能镜像，git 后端，冲突表 + 快照回滚。
5. **I9 客户端面板**：编号队列 + 数字键；复用宿主 theme token。

---

## 增量 2（I5 精读 + 钩子接线 + I8 同步，2026-11-27 第二轮）

### 变更清单

| 文件 | 变化 |
|---|---|
| `src/rerank.js`（新增） | 精读层：`buildRankRequest` / `parseRanking` / `collectStream` / `readCandidates` / `reorder`；限流、退避、超时全部复用 `ratelimit.runWithPolicy`；失败一律退回确定性 RRF |
| `src/sync.js`（新增） | 快照导出（canonical JSONL + manifest）、`planMerge`（version-first / first-writer）、`applyPlan`（含记忆重索引）、冲突表写入、`resolveConflict`、`rollbackFromSnapshot`、`pruneSnapshots`、`syncStatus` |
| `src/config.js` | 精读默认改为 `agnes/agnes-3.0-flash`；`auxFallback: deterministic`；`auxRateLimitRpm: 10`；支持 `auxModel: "provider/model"` 简写与扁平 aux 键 |
| `src/tools.js` | `evolve_recall` 增加 `deep`（走精读）；新增 `evolve_sync`（status/push/pull/both/resolve/rollback）；`evolve_status` 增加 `dataDir`、`sync` |
| `index.js` | 注入 `ctx.llm.stream` 到精读层并把 aux 用量记账；接线 `tools/post-execute`（压缩 + 原本/实际记账，跳过 error/read/diff/evolve_*）；接线 `agent/turn-stopping`（每 N 轮入队复盘，不阻塞）；`enqueueReflect` |
| `cordis.patch.yml` | 改成新写法：`auxModel: agnes/agnes-3.0-flash`、`auxFallback: deterministic`、`auxRateLimitRpm: 10` |
| 测试 | 新增 `rerank.test.js`（11）、`sync.test.js`（11）、集成 +6；总数 106 → **136** |

### 测试结果

```
tests 136 · pass 136 · fail 0 (~1.46s)
unit: core 19 / memory 21 / skills 15 / gate 18 / scheduler 23 / rerank 11 / sync 11 / jieba 1 = 119
integration: plugin 17
```

关键新增覆盖：

- **10 RPM 频控**：`aux: the 10 RPM policy holds a burst then spaces calls by 6 seconds`（burst 3，第 4 次 `waitMs=6000`）。
- **限流降级不阻塞主流程**：`aux: local rate limiting degrades without a second call`、`aux: onRateLimited=defer reports a deferral`、集成 `deep recall degrades to RRF when the auxiliary model rate-limits`（`mode='rrf'`，仍返回候选）。
- **模型下线不影响回退**：回退路径只依赖确定性 RRF，配置里已无第二模型字段（`core.test.js` 断言 `fallbackModel === undefined`）。
- **精读链路**：集成 `deep recall uses the auxiliary model and records the call`（`mode='aux'`、请求 model 为 `agnes-3.0-flash`、aux 用量入账）。
- **钩子接线**：`post-execute compression …`、`post-execute leaves errors/diff/evolve untouched`、`turn-stopping queues reflection every N turns`（幂等：同回合只入队一次）。
- **同步**：导出/合并/冲突/解析/快照回滚/留存/禁用 no-op，共 11 项；冲突场景验证「本地不被覆盖 + 显式择边 + 回滚到拉取前快照」。

### 已知风险（增量 2）

1. 精读只在 `evolve_recall(deep=true)` 走模型，注入段落仍用 RRF（避免每步一次模型调用的成本与延迟）。
2. `sync.backend: 'git'` 只把文件写进工作树，提交/推送留给用户自己的 git 工具（插件不执行 git 命令，避免凭据与副作用）。
3. 同步以「行」为单位合并，不做字段级合并；同一行两侧改不同字段仍会记冲突。
4. 回滚到快照只恢复快照里有的实体，不删除快照之后新增的行（避免误删）。
5. `agens-3.0-flash` 需在 `llm-pi-ai` providers 里声明，否则 `ctx.llm.stream` 会报未知模型；本仓库只保证降级路径可用。
6. `tools/post-execute` 的压缩默认关闭（`ledger.compressToolOutputs=false`），开启后才改写模型可见文本。

---

## 增量 3（原生审批接线 + 真实模型验证 + 场景门槛，2026-11-27 第三轮）

### 变更清单

| 文件 | 变化 |
|---|---|
| `src/tools.js` | 新增 `gateHighRisk`：高危提案（skill_update / physical_delete / skill_delete）在有开轮时走 `ctx.approval.request`，`allowed-once` 立即应用、`rejected/cancelled` 直接拒绝、`unavailable` 留队列；三个写入工具返回 `approval` 字段 |
| `index.js` | 构造 `approval` 桥接（`agent/toolName/callId/reason/displayReason/signal`）；`syncDir` 默认 `${dataDir}/sync` |
| `src/skills.js` | **修 bug**：`listSkills` / `auditSkills` 在 `projectId = null` 时把空串当成项目 id，导致夜巡体检扫不到任何技能 |
| `test/scenario/acceptance.test.js`（新增） | 7 个场景：重复任务长技能、重复错误复盘、过时技能归档、pin 不被删、跨会话加载、双设备冲突/择边/回滚、冷重启 |
| `test/integration/plugin.test.js` | +3：原生审批允许 / 拒绝 / 不可用三态 |
| profile `cordis.patch.yml` | 在 `llm-pi-ai.providers.agnes.models` 补 `agnes-3.0-flash`（原先未声明，真实调用会报未知模型） |
| `spike/probe-aux-live.mjs`（新增） | 真实 provider 探针：排名提示词可解析性 + 10 RPM 行为 |
| `spike/verify-installed-host.mjs`（新增） | 在 Electron 宿主运行时对**安装后的软链接产物**跑完整链路 |
| 文档 | README/DETAIL 限制改为实况；ARCHITECTURE §12 状态表更新 |

### 测试结果

```
tests 146 · pass 146 · fail 0 (~1.78s)
unit 119 · integration 20 · scenario 7
```

### 真实环境证据（非测试替身）

| 证据 | 结果 |
|---|---|
| `GET /v1/models`（agnes） | 列表含 `agnes-3.0-flash` |
| 排名提示词真实调用 | 200，917ms，`usage: prompt 259 / completion 24`；输出 `mem_beta\t0.95\t直接对应 MODULE_NOT_FOUND…`，`parseRanking` 解析成功 |
| 10 RPM 实测 | 连续 12 次小请求：前 9 次 200、第 10 次 **429** → 与 `auxRateLimitRpm: 10` 一致 |
| 本地令牌桶 | burst=3 用尽后第 4 次 `waitMs=6000`（10 RPM = 6s/次） |
| Electron 宿主运行时（Node 24.21 / SQLite 3.53.4 / jieba=ok）对**安装产物** | init → remember → recall(score 0.78) → skill_save(medium/pending) → approve → catalog 出现技能 → content 含步骤 → status(schema 2) → scheduler ran，全部通过 |

### 已知风险（增量 3）

1. **没有独立 GUI 审批面板**：高危走宿主原生审批（键盘可操作），中低危走 `evolve_review` 编号队列。设计稿 Q6 已把面板放在 I9；如果你要 GUI，仍需引入客户端构建链。
2. `approval.request` 只在开轮内有效；空闲时提案留队列（已测）。
3. 同步只有目录后端；`git` 后端不执行 git 命令（只写文件），提交/推送由用户完成。
4. 行级合并，字段级冲突仍记为冲突。
5. 补了 `agnes-3.0-flash` 声明后需要**重启 Harness** 才被宿主加载；运行中实例仍是旧模型表（降级路径不受影响）。

### 下一步

1. （可选）客户端编号审批面板：`dsh.client` 半部分 + `conversation.composer.dock` 入口，显示待批数量与数字键操作；需要客户端构建链。
2. 同步：WebDAV/git 自动化（凭据走 `ctx.credentials`）。
3. 图谱建链扩展到 `relates`/`refines`（目前只有 contradict/merge）。

---

## 增量 4（斜杠命令 + 客户端快捷面板，2026-11-27 第四轮）

### 变更清单

| 文件 | 变化 |
|---|---|
| `src/command.js`（新增） | `/evolve` 命令：解析（空=队列、裸数字=批准、approve/reject/rollback/status/scheduler/sync）、队列与状态渲染、三种子动作执行；批准/拒绝按「待批队列」编号解析，撤销按「最近已应用」编号解析 |
| `index.js` | 注册 `commands.register('/evolve')`（`ctx.effect` 托管，随插件卸载移除） |
| `client.js`（新增） | 客户端半部分：`conversation.composer.dock` 一行快捷按钮（队列/批准 #1/批准 #2/拒绝 #1/状态），只调用官方 `inputActions.setDraft`，无 RPC、不读 Host、无 `setDraft` 时返回 `null` |
| `package.json` | 增加 `./client` 导出与 `dsh.client {platform:'web', inject:['@deepseek-ai/dsh-client-ui-conversation']}`；`files` 收录 `client.js` |
| 测试 | 新增 `command.test.js`（6）、`client.test.js`（4，用 `__ModuleLoader__` + React shim 验证契约）、集成 +2；总数 146 → **158** |

### 测试结果

```
tests 158 · pass 158 · fail 0 (~1.92s)
unit 129 · integration 22 · scenario 7
```

- `client.test.js` 在没有浏览器的情况下验证了客户端契约：模块只注册一个 dock 条目（`id=evolve-approval`）、无 `inputActions` 时不渲染、5 个按钮分别写入 `/evolve`、`/evolve 1`、`/evolve 2`、`/evolve reject 1`、`/evolve status`、`setDraft` 抛错时不冒泡。
- 集成验证 `/evolve` 全流程：空命令列出队列（含编号、风险标记、提案 id）、`1` 批准并落到 v1、`status` 输出快照、`nonsense` 回帮助、`scheduler run` 执行巡检、`sync` 报 off；第二组验证 `reject 1`、`rollback 1`（按最近已应用编号）与 `approve 99` 的错误分支。

### 安全审计

- `src/` + `index.js` 全量 grep：**零** `fetch(` / `http(s)://` / `node:https` / 裸 `net.connect` —— 「数据本地、无遥测」可机械验证。
- 客户端半部分不含 Host 调用、不写 `document.body`、不读别的插件 DOM；样式只用 `--dsw-alias-*` token，缺 token 时退化不影响渲染。
- 命令的三种写操作全部复用 Host 侧门禁（`approveProposal`/`rejectProposal`/`rollbackProposal`），pin 保护与不可逆删除规则照旧生效。

### 已知风险（增量 4）

1. `/evolve` 的编号在两次调用之间会变（队列是活的），脚本化操作请用 `prp_…` id。
2. `client.js` 用 `immediately: false` 懒加载；**需重启 Harness** 才会出现在输入框下方，本会话无法热更宿主侧清单。
3. 快捷按钮只是「填字→Enter」，多一次确认；这是刻意的：面板不能成为第二套裁决路径。
4. 同步仍是目录后端；`git` 只写工作树。

### 下一步

1. 最终一致性审计：文档与实现逐条对照、未使用代码清理、NOTICE/许可证归档。
2. 图谱建链扩展、WebDAV/git 自动化（可选增强，不属验收门槛）。

---

## 增量 5（冷启动接线缺陷修复，2026-11-27）

**现象**：重启后插件行 `active`、客户端 dock 按钮在、记忆段落在（那是重启前已接受的提示快照），但 `listTools` 194 个工具里 `evolve_` 为 **0**，`/evolve` 命令与技能 provider 也没挂上。

**落盘见证**（重启后写入 `audit/plugin.apply`）：
`{"tools":false,"skills":true,"systemPrompt":true,"commands":false,"approval":false,"llm":false,"sessions":true,"workingDirectory":false}`

**根因**：本构建里 bundle 插件的隔离上下文只把 `tools` / `commands` 等服务以 **`ctx.<name>` 属性**暴露（注入后），`ctx.get('tools')` 取不到；而 `skills` / `systemPrompt` / `sessions` 是 realm 全局的，`get` 能取到。我原来统一用 `ctx.get` 并「取不到就跳过」，于是静默漏注册。对照证据：同版本 `dsh-video-kit` 的写法是 `export const inject = ['tools']` + `ctx.tools.register(...)`。

**修复**：
| 改动 | 说明 |
|---|---|
| `service(ctx, name)` 解析器 | 先读 `ctx.<name>`，再退回 `ctx.get(name)`，测试用的假 ctx 也能走通 |
| 注册改为可重入 `sweep()` | tools / skills / commands / prompt 段各自独立注册、带 `registered.*` 标志；apply 末尾调一次，另在 1s/3s/8s 各重试一次（unref），服务晚到也能补挂 |
| prompt 段改为按 agent 现取 | `agent/created` 里现取 `agent.ctx?.systemPrompt ?? service(ctx,'systemPrompt')`，不再用 apply 时的快照 |
| `default export` 带上 `inject` | 兼容 loader 走 default 而非命名导出 |
| 见证升级 | `audit/plugin.apply` 同时记录「已注册」与「当时可见」两套布尔值 + `viaProperty` |

**测试**：161 → **162 项全过**。新增两条回归：①服务只以属性形式暴露时仍能注册（对应真实 bundle 上下文）；②服务在 apply 之后才出现时 `sweep()` 能补挂且幂等。

**追加修正（同日，第二次重启后）**：插件行变成 `fiberPhase: "failed"`，诊断值为

```
cannot get property "approval" without inject
```

说明本构建里**未注入的服务属性是"会抛错的 getter"**，而 `ctx.get(name)` 是安静返回 undefined 的那条路。我上一版 `service()` 先读属性再回退，读到 `approval` 时抛错，整个 `apply` 挂掉 —— 于是连见证行都没写、工具自然全无。

修正为 `service()` 内部分成 `safeProperty()` / `safeGet()` 两个都 try/catch 的函数；`agent.ctx.systemPrompt` 也用 `safeProperty`。新增回归测试用**抛错 getter** 复刻 Cordis 行为，断言 apply 不炸、tools 仍注册、approval/llm 记为不可用。

**测试**：**163 项全过**（新增 1 条抛错 getter 回归）。

**剩余风险**：若某 profile 缺少 `tools`/`skills`/`systemPrompt`/`commands` 之一，`inject` 会让插件保持 inactive —— 这是预期行为（能力不完整不如不启用），`evolve_status`/见证记录会显示缺哪个。

---

## 增量 6（原生审批门禁扩展到中危 + 低危自动开关落地，2026-11-27）

**变更**：`src/tools.js` 的 `gateHighRisk` 改名 `gateAsk` 并去掉「只认高危」过滤——所有 `ask` 路径提案（中危：skill_create / memory_update / memory_merge / skill_review；高危：skill_update / skill_rewrite / skill_delete / physical_delete）在开轮内都走 `ctx.approval.request` 原生弹窗：`allowed-once` 当场应用、`rejected/cancelled` 当场驳回、`unavailable`（无会话，如调度器生成）退回编号队列。

**测试**：集成测试改写为 `plugin: every ask-path proposal (medium and high) is confirmed through the native approval surface`（skill_create 中危→弹窗→v1 落库→skill_update 高危→弹窗→v2，两次提问）。全量 **163 项全过**。

**用户侧配置**：desktop profile 的 `cordis.patch.yml` 加 `evolve-ultimate` 覆盖行（完整重述 config，Loader 整体替换语义）：`approval.lowRiskAuto: true` → 低危记忆写入/归档自动落库；探针提案实测 `by: "auto"` 生效。

**已知风险**：`mediumRequiresConfirm=false` 时中危自动落库、门禁自然不弹窗，无副作用。

---

## 增量 7（设置页面板，2026-11-27）

**背景**：命令太多不好记，需要图形设置页。

**变更**：`src/panel.js`（新增）+ `client.js` 重写 + `index.js` 接线。

| 文件 | 变化 |
|---|---|
| `src/panel.js`（新增） | Host 侧：`panelState()` 快照（计数/账本/调度器/同步/队列/技能/记忆/有效配置）、`runPanelAction()`（approve / reject / rollback-proposal / scheduler-pause|resume|run / archive-memory / rollback-skill）、`savePanelConfig()`（经 `ctx.get('configEditor')` 写回，`ctx.fiber.entry` 定位行）、`installPanelRoutes()` 挂 3 条 `/_dsh/evolve-ultimate/*` 路由；`sanitizeConfigPatch()` 白名单 + 类型/范围夹取 |
| `client.js` | 注册 `settings.section`（id=evolve，设置页整页）+ `plugins.bundle.config`（key=`dsh-evolve-ultimate`，bundle 页同面板）+ 原有 dock chips；面板控件全部手写，只用 `--dsw-alias-*` token，无第三方依赖 |
| `index.js` | `engine.invalidate()`（面板侧应用提案后刷新同一套缓存）；apply 末尾挂载路由（webServer 未就绪时 `ctx.inject(['webServer'])` 等待，像 dsh-video-remix 一样处理装载顺序）；见证新增 `webServer` / `configEditor` / `panel` 三项 |
| 版本 | 0.1.0 → 0.2.0 |

**测试**：**172 项全过**（新增 `panel.test.js` 8 项：补丁校验与夹取、状态快照、批准/拒绝/归档/回滚、config editor 保存、路由挂载与 JSON 响应；`client.test.js` 改为断言三处注册 + 面板离线态渲染）。

**已知限制**：面板读的是全局视图（跨项目聚合），不按会话过滤；保存任意普通字段都会让插件重启一次（Cordis 语义），面板提示"正在重启"并自动刷新；没有 webServer 的 profile 面板显示"未连接"，其余功能不受影响。

---

## 增量 8（永久删除面板化 + DSH 原生技能发现，2026-11-27）

**背景**：设置页记忆区只有「归档」，看起来像不支持永久删除；技能栏只读 Evolve 自己的 SQLite，用户装的 DSH 技能看不到，技能更新没有版本影子。

**变更**：

| 文件 | 变化 |
|---|---|
| `src/panel.js` | 新增 `delete-memory` 动作（`physical_delete` 高风险提案 + 用户当场批准 + 键入 `DELETE` 校验）；新增 `import-native-skill`（把 SKILL.md 存成新版本，内容未变则拒绝重复导入）；`panelState()` 增加只读 `nativeSkills` 元数据 |
| `src/native-skills.js`（新增） | 仅从 `%DSH_HOME%/skills`、`%DSH_PROFILE_DIR%/.dsh/skills` 与 `nativeSkills.paths` 扫描 `SKILL.md`，解析 frontmatter；不联网、不执行 git、不写 DSH 技能目录 |
| `src/config.js` / `src/skills.js` | 新增 `nativeSkills.enabled/paths` 与 `skills.maxContentChars=60000`（taste-skill 的 SKILL.md 超 20KB） |
| `client.js` | 记忆区加「永久删除」+ 内联 `DELETE` 输入框；技能区加「DSH 原生技能」只读分组与「导入/更新版本」按钮；设置加「发现 DSH 原生技能」开关 |
| 文档 | 修正 `ARCHITECTURE.md` 中不存在的 `evolve_purge` / trash 备份描述；README 中英/PANEL/DETAIL 同步；配图 `hero-banner` 与 `panel-settings` 更新 |

**测试**：**182 项全过**（unit 148 + integration 27 + scenario 7），新增 7 项：`native-skills.test.js` 3 项（frontmatter、根目录来源、扫描去重），`panel.test.js` 4 项（发现开关、只读快照、导入/更新、永久删除闸门）。

**已知限制**：DSH 原生技能没有统一 registry，`skill-manager.json` 的 `skillSources` 为空，插件不提供自动更新检查；「导入/更新版本」只把本地 SKILL.md 变更纳入 Evolve 的版本历史与回滚。永久删除仍无 trash 备份，不可回滚。

---

## 增量 9（实效实测报告，2026-11-27）

**背景**：回答「这插件到底有没有用，是不是在吹牛」。不用测试桩，直接驱动真实引擎路径（`recall` / `buildInjection` / 信号 + 反思 / 提案审批），并把真实生产库只读拷贝核验。

**新增 / 变化**：

| 文件 | 内容 |
|---|---|
| `docs/EFFICACY.md`（新增） | 脱敏版实测报告：改述查询 12/12 top1（朴素子串基线 0/12）、注入预算验证（568/1401 字符 ≤ 2400 上限、pinned 强制保留）、冷启动 fallback、自动沉淀与回滚全链路、生产库只读证据、实事求是的边界（小语料 / deep 与 jieba 通道未测 / 反思层为规则式） |
| `spike/efficacy-test.mjs`（新增） | 可复现实测脚本：真实引擎召回 / 注入 / 自动沉淀 / 回滚 + 生产库只读核验；生产库目录缺省取 `%USERPROFILE%\.dsh-evolve-ultimate`，不含机器特定路径 |
| `docs/README.md` | 目录树、面向使用者表、spike 登记表各加一行 |
| `README.md` / `README.en.md` | 顶部链接与文档地图各加一行 EFFICACY |

**关键实测读数**（详见 EFFICACY.md）：改述查询 12/12 top1；36 条种子中 16 条近重复被 `remember()` 自动合并（去重为真）；生产库 3 项目 / 6 记忆 / 6 提案（含一次真实 rolled_back）/ audit 30 行；真实库冷启动注入 4 条 1401 字符 ≤ 上限。

**代码零改动**：本增量只加文档与验证脚本，`package.json` 未动（spike 不在 `files` 里），测试读数维持 182。

---

## 增量 10（技能留档引导，2026-11-27）

**背景**：自动起草的技能只有「触发条件 + 占位步骤」（插件看不到会话内容，提炼不出实际成功路径）。最高效的补全方式不是事后让辅助模型考古，而是让**亲历任务的主模型当场留档**——它有 `evolve_skill_save`，只缺一个提醒。

**变更**：

| 文件 | 变化 |
|---|---|
| `src/inject.js` | 注入块 HINT 追加一句：完成非平凡任务后用 `evolve_skill_save` 把可复用路径存成技能（后续再 `evolve_skill_save` 迭代），让下一次会话从成功经验起步 |
| `test/integration/plugin.test.js` | 注入断言追加一条：注入文本必须包含该引导（不新增测试数） |

**测试**：182 项全过（断言扩展，计数不变）。

**已知边界**：这是引导而非强制——模型是否遵循取决于其行为；辅助模型（Agnes）事后考古式补全因插件无会话正文而暂不可行（`recordToolOutput` 只存元数据），若宿主未来暴露会话记录 hook 可升级为全自动提炼。
