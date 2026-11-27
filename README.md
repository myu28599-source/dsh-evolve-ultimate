# dsh-evolve-ultimate 🧬

> 给你的 AI Agent 装上**长期记忆 + 自我进化**：跨会话项目记忆、技能自动沉淀、分级审批、全程审计、随时回滚。
> 数据全部存在本机，零遥测、零外部网络请求。

<details>
<summary><b>English TL;DR</b></summary>

Persistent, self-maintaining memory and skills for DeepSeek Harness agents. Cross-session project memory with zero-token recall (BM25 + bigram RRF, no vector DB, no API calls), auto-deposited skills with immutable versions and pointer rollback, a tiered approval queue (keyboard-friendly `/evolve`), a 45-minute fallback scheduler, and full audit. All data lives in one local SQLite file; zero telemetry. MIT licensed.
</details>

---

## 为什么值得装

**你的 Agent 现在的问题：** 每个新会话都失忆——项目约定、踩过的坑、你的偏好，全要重说一遍；重复做的活也永远从零开始；而"让 Agent 自己学"又让人不放心，怕它悄悄改坏什么。

**dsh-evolve-ultimate 一次解决这三件事：**

- 🧠 **跨会话记忆，首轮就有上下文。** Agent 通过 `evolve_remember` 把事实、偏好、决策、坑、流程、术语写进按项目隔离的记忆库；下一个新会话的**第一轮**就自动注入相关记忆。注入段落短且内容稳定（默认 1200 字符），不逐轮抖动，**不破坏 prompt cache**。
- 🪤 **技能自沉淀，越用越强。** 重复的需求会被自动计数，达到阈值生成"技能草案"提案；你批准一次，以后所有会话都能直接调用这个技能。技能以**不可变版本**存储——回滚只是切指针，一秒完成、留痕可查。
- 🖥️ **图形设置页，不用背命令。** **设置 → Evolve**（或插件页里打开 bundle 详情）就是一块完整面板：概览、待批队列一键批准/拒绝/撤销、技能回滚、记忆归档、参数开关与数值直接改——保存自动写回 `cordis.patch.yml` 并重启生效；还有一张命令速查表。斜杠命令和输入框快捷按钮照旧保留。
- 🚦 **敢让它学，因为随时可收。** 所有记忆/技能变更走**分级审批**：低风险可配置自动落库；中/高危在开着的会话里**弹出原生审批选项**当场拍板（`allowed-once` 立即生效、拒绝立即驳回），无会话时落编号队列等你 `/evolve` 处理；物理删除永远要人工确认。每一次应用、拒绝、回滚都写审计行，**除物理删除外全部可回滚**。
- 💸 **检索 0 token，成本可预期。** 召回走 FTS5/BM25 + bigram 倒排 RRF 融合，**不调用任何模型**；中文用 `@node-rs/jieba` 预分词，缺包自动降级 bigram。可选的语义"精读"默认 10 RPM 预算，限流或失败一律确定性降级——**不依赖第二个模型、不产生额外账单**。
- ⏰ **兜底不赌运气。** 会话结束复盘之外，还有一个独立的 45 分钟低频调度器：扫未复盘会话、积压提案、记忆衰减、技能体检。队列落盘、幂等、可暂停——你关机漏掉的复盘，开机后自动补上。
- 🔒 **隐私写在架构里。** 单个本地 SQLite（`node:sqlite`，零原生编译），插件运行时无遥测、无外部请求、无凭据读取；数据默认在 `${DSH_PROFILE_DIR}/.dsh-evolve-ultimate/`，宿主未提供 `DSH_PROFILE_DIR` 时回落 `~/.dsh-evolve-ultimate/`。要「搬走 profile 就带走全部数据」，把 `dataDir` 显式配置到 profile 目录内即可。

## 工作原理（30 秒版）

```
新会话 ──首轮注入稳定记忆段落──▶ Agent 干活
   ▲                              │ evolve_remember / evolve_skill_save
   │                              ▼
   └── 批准（设置页面板 / 原生弹窗 / /evolve 队列）◀── 分级提案队列 ◀── 风险门禁 + 威胁扫描
                        │
                        └── 45min 调度器兜底：复盘 / 维护 / 体检（持久幂等队列）
```

## 安装

```powershell
git clone https://github.com/myu28599-source/dsh-evolve-ultimate.git
```

在 DSH 里：**Plugins → Add plugin → 选择克隆下来的 `dsh-evolve-ultimate` 目录**，重启一次 DSH。

- 默认配置即可用，**不需要填任何配置**；`cordis.patch.yml` 里的键都是可选项。
- 首次安装 DSH 会装可选依赖 `@node-rs/jieba`（N-API 预编译，不编译源码）。装不上也没关系——插件自动降级为 bigram 分词，`evolve_status` 会显示降级原因。
- 兼容 DeepSeek Harness `>= 0.2.1-rc.2 < 0.3.0`。

## 快速上手

1. 启用插件，开个新会话。
2. 让 Agent 干活。它会在合适时调用 `evolve_remember` 记住项目事实；下次开新会话，记忆自动出现。
3. 某类活你重复做了几次？Agent 会自动沉淀技能草案（你也可以直接说"把这个沉淀成技能"）。
4. **最省事的用法：打开 设置 → Evolve**（或插件页里打开 bundle 详情）——队列、技能、记忆、参数都在一块面板上点。想用键盘也行：输入框敲 `/evolve` 看编号队列（`!!` 高危 / `!` 中危 / `·` 低危），`/evolve 1` 批准、`/evolve reject 2` 驳回、`/evolve rollback 1` 撤销最近的变更；输入框下方还有一排 **Evolve** 快捷按钮。
5. 想歇一会后台扫描：`/evolve scheduler pause` 或在面板上点「暂停巡检」；想看健康快照：`/evolve status` 或面板概览。

## 工具一览（13 个 `evolve_*`）

| 工具 | 作用 |
|---|---|
| `evolve_remember` | 写一条项目记忆（去重；近似重复会提示改用更新） |
| `evolve_recall` | 0-token 检索（BM25 + bigram + RRF）；`deep=true` 可选语义精读 |
| `evolve_memory_list` | 按状态/类型列举记忆 |
| `evolve_forget` | 归档（默认）或申请物理删除（高危） |
| `evolve_skill_save` | 提交技能草案提案（create=中危 / update=高危） |
| `evolve_skill_list` / `evolve_skill_read` | 查看技能与不可变版本历史 |
| `evolve_skill_rollback` | 切回历史版本（只动指针，审计留痕） |
| `evolve_propose` | 更新 / 合并 / 归档 / 删除类提案 |
| `evolve_review` | 编号队列：list / approve / reject / rollback |
| `evolve_scheduler` | 兜底调度器：status / pause / resume / run |
| `evolve_status` | 健康快照（schema、分词器、计数、账本、同步、调度器） |
| `evolve_sync` | 多设备同步：status / push / pull / both / resolve / rollback |

## 斜杠命令（键盘审批）

| 命令 | 作用 |
|---|---|
| `/evolve` | 打印编号队列 |
| `/evolve 1` | 批准 #1 |
| `/evolve reject 2` | 拒绝 #2 |
| `/evolve rollback 1` | 撤销最近第 1 个已应用的提案 |
| `/evolve status` | 健康快照 |
| `/evolve scheduler [run\|pause\|resume]` | 巡检控制 |
| `/evolve sync [push\|pull\|rollback]` | 多设备同步 |

## 配置（全部可选，默认即可用）

| 组 | 关键项 |
|---|---|
| 根 | `enabled`、`dataDir`（默认 `$DSH_PROFILE_DIR/.dsh-evolve-ultimate`；宿主无该变量时回落 `~/.dsh-evolve-ultimate`） |
| 召回 | `recall.enabled`、`bm25Pool`、`bigramPool`、`rrfK`、`tokenizer`（`jieba`/`bigram`） |
| 注入 | `inject.budgetChars`、`hardCapChars`、`maxItems`、`tiers`、`stablePrefix` |
| 精读 | `auxModel: agnes/agnes-3.0-flash`、`auxFallback: deterministic`、`auxRateLimitRpm: 10`、`maxCandidates` |
| 记忆 | `memory.softDeleteOnly`、`decayHalfLifeDays`、`staleAfterDays`、`archiveAfterDays`、`mergeSimilarity` |
| 技能 | `skills.pinProtection`、`maxActive`、`autoCreate.{minRepeat,minConfidence}` |
| 复盘 | `reflect.enabled/onSessionEnd/everyNTurns/evidenceRequired` |
| 调度器 | `scheduler.enabled`、`interval_minutes`（默认 45）、`idle_only`、`night_window`、`max_concurrency`、`misfire_grace_minutes` |
| 审批 | `approval.mode`（`tiered`/`all`/`none`）、`lowRiskAuto`、`mediumRequiresConfirm`（high 恒为人工） |
| 安全 | `security.threatScan`、`maxWritesPerTurn`、`physicalDelete` |
| 同步 | `sync.enabled`（默认关）、`backend: dir`、`conflictPolicy` |

## 安全边界

- 模型**只能写记忆与技能**，写不了策略、提示词路由、配置或审计；`evolve_*` 工具面就是这么窄。
- 写入前扫描：控制面引用、指令劫持、凭据泄漏、内联远程执行——命中即拦。
- 默认归档不删；物理删除要 `security.physicalDelete='explicit'` + 高危人工确认，且不可回滚。
- pin 住的技能拒绝自动归档 / 删除 / 重写。
- 无遥测、无外部网络请求（源码里一个 `fetch` 都没有）。

## 开发与测试

```powershell
git clone https://github.com/myu28599-source/dsh-evolve-ultimate.git
cd dsh-evolve-ultimate
npm install   # 仅可选依赖 @node-rs/jieba
npm test      # node --test，172 项：单元 + 集成（真实 apply()）+ 场景
```

- 架构与全部设计决策：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- 插件详情页（Plugin Manager 里可见）：[docs/DETAIL.md](docs/DETAIL.md)

## License

MIT — 见 [LICENSE](LICENSE)。
