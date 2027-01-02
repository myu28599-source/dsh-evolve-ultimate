> **语言：** 中文 · [English](README.en.md)

<div align="center">

<img src="icon.svg" width="96" alt="dsh-evolve-ultimate" />

# dsh-evolve-ultimate 🧬

### 让 Agent 记住走过的路，也长出自己的技能

![DSH](https://img.shields.io/badge/DSH-0.4.0--rc.2%20verified-4E9BF1) ![Tests](https://img.shields.io/badge/tests-245%20pass-brightgreen) ![Node](https://img.shields.io/badge/node-%3E%3D24.9-brightgreen) ![License](https://img.shields.io/badge/license-MIT-yellow.svg) ![Telemetry](https://img.shields.io/badge/telemetry-none-blue)

**长期记忆 · 技能自沉淀 · 轨迹统计 · 分级审批 · 全程审计 · 随时回滚（v2.4.0）**

> **当前版本 `2.4.0`** · 兼容 `>= 0.2.1-rc.2 < 0.5.0`（DSH `0.2.2-rc.5` 与 `0.4.0-rc.2` 真机验证）；包含 v2.1.0（宿主主题、精读模型三档、手机端适配、悬浮球）、v2.2.0（极简 3-Tab UI、自治档位一键切换、归档记忆单删/批量清空、偏好自动沉淀与精简注入、热重载 404 修复、原生技能折叠区）以及 v2.3.0（适配 DSH 0.4.x 兼容声明、技能卡删除按钮走高危提案+审计+可回滚、终端命令安装推荐、分级审批与质量闸门、项目级记忆隔离、弹窗审批 dock、精读模型故障回退、生命周期偏好与 pinned 保护、精确提案去重）、v2.4.0（修复记忆注入：预算不足时优先保留完整条目、整条丢弃低优先级，不再把每条正文等比截断成半句；注入预算 1200→3000 字符、硬上限 2400→6000；注入提示语改为指令式“直接照做，不要重新摸索”；偏好正文上限 80→400 字）。
> **254 项测试**：254 通过 / 0 失败（可选 `@node-rs/jieba` 未安装时跳过 1 项 jieba 专项测试）。

📖 **[完整设计说明](docs/ARCHITECTURE.md)** —— 数据模型 / 事件钩子 / 配置全表 / 失败降级 / 实现状态。
🧪 **[实效实测](docs/EFFICACY.md)** —— 不用测试桩直驱真实引擎：改述查询 12/12 top1、注入预算、自动沉淀/回滚全链路、生产库证据（脱敏）。

</div>

一句话：dsh-evolve-ultimate 是一个 DSH（DeepSeek Harness）插件，适合想让 DSH 记住跨会话的事实、决策和踩过的坑，并在新会话首轮自动带回相关记忆的 DSH 用户。

**dsh-evolve-ultimate 是一个可运行的 Agent 自我维护层**——把项目里说过的事实、踩过的坑、定过的决策写进本机的单个 SQLite，下次会话首轮就把相关记忆带回来；重复做过的活会被计数、沉淀成技能草案，经你批准后才生效。记什么、改什么、能不能改，全部由确定性规则裁决，每次变更都有审计行，绝大多数都能一键撤回。它不训练模型，也不调用模型做检索。

## 什么时候用 / 什么时候不用

- **DSH 每次新会话都忘记之前的约定怎么办？** 装上它，项目里的事实、决策和踩过的坑会写进本机 SQLite，下次会话首轮自动把相关记忆带回来。
- **重复做过的活能不能沉淀成技能？** 可以，重复工作会被计数、沉淀成技能草案，经你批准后才生效；高危操作必须人工批准。
- **不用的时候：** 想要云端同步的记忆就别指望默认配置——默认是本机存储、不联网；想要全自动改技能、不经任何审批也不适合它。


> **装完不知道从哪看？** 直接打开 **设置 → Evolve**（或插件页里点开 bundle 详情）：待批队列、技能版本、记忆归档、参数表单、命令速查都在同一块面板上。[设置页怎么用](#️-图形界面设置页怎么用)见下文。所有配图均按源码重绘、数据为示例假数据。

## ⚠️ 升级须知：默认数据目录不在 profile 里

`resolveDataDir()` 的真实口径是 `${env.DSH_PROFILE_DIR ?? home}/.dsh-evolve-ultimate`。DSH 宿主进程里**没有** `DSH_PROFILE_DIR`（本机实测），所以默认落在 `~/.dsh-evolve-ultimate`，**不是**你的 profile 目录。

| 想要的效果 | 做法 |
|---|---|
| 保持现状 | 什么都不用改，数据仍在用户主目录的 `.dsh-evolve-ultimate/` |
| 搬走 profile 就带走全部数据 | 在 `cordis.patch.yml` 显式写 `dataDir: ${DSH_HOME}/profiles/desktop/.dsh-evolve-ultimate`（宿主需能读到该变量；也支持 `~`） |
| 多设备同步 | `sync.enabled: true`、`sync.backend: dir`、`sync.path: <目录>`；插件只写文件，**不联网、不执行 git** |

细节见 [ARCHITECTURE §5 配置清单](docs/ARCHITECTURE.md) 与 [DETAIL / 已知限制](docs/DETAIL.md)。

## ⚠️ 升级须知：默认所有提案都要人工确认

`approval.mode` 默认 `tiered`，`lowRiskAuto` 默认 **false**——技能草案、记忆更新/合并/归档/删除等**提案**一律先问你，不会悄悄落库。

| 配置 | 行为 |
|---|---|
| `lowRiskAuto: false`（默认） | 低风险提案也走确认；中/高危走原生弹窗或编号队列 |
| `lowRiskAuto: true` | 只有低风险提案自动落库，一次工具调用完成 |
| `mode: all` / `mode: none` | 全部问 / 除高危外全部自动；**高危永远人工确认**，`none` 也不能豁免 |

⚠️ 这不等于「记忆写不进去」：`evolve_remember` 是**直接落库的记忆写入**（先过威胁扫描），不进提案队列；提案闸门管的是技能与既有记忆的变更。

## 📦 安装方式

### 方式一：本机终端命令安装（推荐，DSH 0.4.x）

先退出正在运行的 DSH，再用 DSH 自带 CLI 一行安装。`dsh plugin` 会自动把包写进 profile 的 `dsh.profile.bundles` 并挂载，**不需要手改 `cordis.patch.yml`**：

```powershell
# Windows PowerShell：把 <DSH安装目录> 换成实际路径（例如 E:\DeepSeek harness\DSH desk）
& "<DSH安装目录>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add -w "github:myu28599-source/dsh-evolve-ultimate#v2.4.0"
```

```bash
# macOS / Linux（dsh 已在 PATH 中时）
dsh plugin --profile desktop add -w "github:myu28599-source/dsh-evolve-ultimate#v2.4.0"
```

装完重启 DSH，在 **设置 → Evolve** 打开面板即可；默认配置可用，`cordis.patch.yml` 里的键都是可选项。去掉 `#v2.4.0` 会跟随 `main` 分支最新版，用其他 profile 时把 `--profile desktop` 换成对应名字。若终端开了代理导致拉取失败，先清掉 `HTTP_PROXY` / `HTTPS_PROXY` 再重试。

> DSH 0.2.x 的 `dsh plugin add` 不会自动写 `bundles`，旧版或本地目录安装请走方式二。

### 方式二：克隆源码 + GUI 添加（兼容旧版 / 本地开发）

```powershell
git clone https://github.com/myu28599-source/dsh-evolve-ultimate.git
cd dsh-evolve-ultimate
npm test        # 254 项测试；install 只需要可选依赖 @node-rs/jieba
```

> 上面三条**不需要模型凭据、不需要联网**。然后在 DSH：**Plugins → Add plugin → 选择 `dsh-evolve-ultimate` 目录**，重启一次 DSH 即可。

| 你说 | 背后发生什么（真实工具链） |
|---|---|
| 「记住：我们发布窗口是每周三」 | `evolve_remember` 过威胁扫描 → 按项目去重落 SQLite → 审计行记 `memory.applied` |
| 「把上次定的接口约定讲一遍」 | 新会话首轮自动注入稳定记忆段；或 `evolve_recall` 走 FTS5/BM25 + bigram RRF 检索 |
| 「把这个沉淀成技能」 | `evolve_skill_save` 生成中/高危提案 → 原生弹窗批准 → 技能 v1 落库、不可变版本、可切指针回滚 |
| 「撤销刚才那次改动」 | `/evolve rollback 1` 或面板「撤销最近变更」→ 同一套 Host 回滚函数 + 审计留痕 |

![dsh-evolve-ultimate 闭环概览](docs/images/hero-banner.png)

## 🌱 自维持闭环的五条承诺

契约不是口号，每一条都落在可验证的机制上：

| 承诺 | 含义 | 在插件中的实现 |
|---|---|---|
| ✦ **记住** | 说过的项目事实不会白说 | `evolve_remember` 去重落库；新会话首轮注入稳定段落（默认 1200 字符、硬上限 2400） |
| 🪤 **长出** | 重复做的活会变成可复用技能 | 重复需求/错误计数 → 技能草案 → 分级批准 → 不可变版本 + 调用计数 |
| 🚦 **可收** | 学什么由你拍板，不由模型决定 | 中/高危原生确认；无开轮退回编号队列；物理删除永远人工确认 |
| ↩️ **可退** | 改错了能回来 | 技能回滚只切指针；记忆保留修订；除物理删除外全部可回滚 |
| 🔒 **可证** | 不偷偷联网、不偷偷改配置 | 单一本地 SQLite；运行时源码无 `fetch`/`http(s)`/`net.connect`；模型写面只有记忆与技能 |

> 我的记忆、我的技能、我的改动记录——这些东西构成了我这个 Agent 的「经验层」，它存在，经验就不会丢。

![记忆与技能的闭环](docs/images/loop-flow.png)

## ✨ 核心亮点

- **🧠 不失忆**——按项目隔离的跨会话记忆，首轮就带上下文；注入段落内容稳定，不逐轮抖动，不破坏 prompt cache。
- **💸 检索 0 token**——FTS5/BM25 + bigram 倒排 RRF 融合，**不调用模型**；中文用 `@node-rs/jieba` 预分词，缺包自动降级 bigram 并在 `evolve_status` 标明原因。
- **🪤 技能自沉淀与轨迹驱动**——结合 DSH 会话轨迹（`tool/call`→`tool/result` 配对）、`sessionStats` 耗时统计与用户反馈（`feedback/message-put`）：提炼「错误→恢复」避坑记忆、基于真实成功工作流生成带步骤的技能草案，并自动区分人类提问与系统注入消息。
- **🚦 分级门禁**——控制面引用 / 指令劫持 / 凭据泄漏 / 内联远程执行，写入前扫描命中即拦；高危变更永远人工确认。
- **⏰ 双保险兜底**——会话结束立即复盘；另有独立的 45 分钟低频调度器扫未复盘会话（支持从 `sessionQuery` 回填历史轨迹）、积压提案、记忆衰减、技能体检，队列落盘、幂等、可暂停。
- **🖥️ 图形面板**——**设置 → Evolve** 一块面板管完队列、技能、记忆、同步冲突、审计日志、参数；保存写回 `cordis.patch.yml` 并自动重启一次。
- **📊 可复现验证**——254 项测试（`npm test`）+ 真实 Electron 宿主运行时的安装产物链路（`spike/verify-installed-host.mjs`）。

## 🩺 技能审计、硬退役与会话页待批收件箱（v0.4.0 新增）

- **统一审计**——巡逻的 `skill_audit` 现在同时审自沉淀技能与 DSH 官方技能：每项产出 0-100 健康分与原因（低成功率、长期未用、重复步骤、跨技能内容重叠 `duplicate-of`；官方技能另有缺版本/缺触发条件、内容长期未变 `stale-content`、官方已更新 `changed-since-last-audit`、导入副本已分叉 `import-diverged`）。官方技能的内容哈希会快照进数据库，变化与长期不变都可检出。
- **分级处置**——审计结论只走提案：还在被用但内容坏了的自技能生成确定性修订草案（`skill_update`，去重步骤+补触发条件，不依赖模型）；退役信号强且分数低的进 `archived`，其余先标 `stale` 观察；置顶技能永不被提退役。官方技能先走 `native_skill_review` 记录处置意见（update / retire / watch），不直接动文件。
- **官方技能硬退役**——`native_skill_retire`（高危提案）批准后，官方技能的**整个目录**被移到 `<dataDir>/quarantine/native-skills/` 隔离区并写 `manifest.json`，不删除、可从设置页一键恢复；隔离前会校验路径必须落在官方技能根目录内。注意：DSH 升级可能把官方技能文件重新放回——审计会把这种情况检出为 `resurrected`，且恢复时拒绝覆盖新文件（`resurrected-conflict`），先由你决定保留哪份。
- **会话页待批收件箱**——不用再去设置页翻队列：会话输入框下方的 dock 平时只剩一个 44px 悬浮球待机（点开看命令），有待批提案时自动展开成审批卡（类型/风险/等待时长 + 批准/拒绝按钮，高危需二次确认），批完自动收起；dock 每 `reminders.dockPollSeconds` 秒（默认 60）轮询一次，巡逻在会话中途产生的新提案也会自己冒出来。待批摘要（总数/超时数/是否升级）同时出现在设置页快照的 `reminders` 字段。

## 🩹 去重提案不再拖垮任务（v2.0.0 修复）

调度器成批失败时，看这两处：`reflect_session` 任务的 `last_error` 是否为 `memory not created (near-duplicate)`；以及库里是否有 `status='approved'` 但 `payload_json` 里没有 `_applied` 的提案。两者同时出现，就是这个已修的缺陷。

- **去重 = 成功，不是拒绝**——`applyProposal` 过去在 `remember()` 报 `duplicate` / `near-duplicate` 时抛错。而提案的 INSERT 在应用事务**之外**已提交，抛错只回滚应用阶段：提案永远停在 `approved`（既不会再被应用，也不回待批队列），整条 `reflect_session` 任务被判失败并重试三次。现在去重按幂等成功处理，结果里带 `created=false` 与 `deduped`。
- **回滚只撤销自己建的数据**——去重应用只抬高了原记忆的置信度与热度；此时回滚若照常 tombstone，会把用户自己的记忆删掉。现在只有 `_applied.created === true` 才撤销，否则记入 `report.skipped`。
- **标题不再塌缩**——旧标题取 `sample.split(':')[0]`，`tool: FS_EDIT_NOT_FOUND` 与 `tool: INVALID_ARGS` 都变成 `重复错误：tool`，不同错误互相判成近似重复。这才是 near-duplicate 的真正来源。现在标题保留完整错误码，并对已存在同名记忆与开着的提案都设了闸（`LIKE` 元字符按字面转义——错误码里的 `_` 是通配符）。
- **存量清理**——`spike/retire-stranded-proposals.mjs` 把卡死提案归档为 `rejected` 并逐条写审计，不删行。默认 dry-run，`--write` 才落库；执行前请把 `evolve.db`、`-wal`、`-shm` 三个文件一并备份，并先停插件。

## ⏳ 易过期记忆：打标、复核与注入核对提示（v2.0.0 新增）

有些记忆会腐烂：版本号会变、价格会动、「最好用的 X」下个月就换人。v2.0.0 给这类记忆加了一套**纯确定性、零模型调用**的保质期机制（`src/volatility.js`）：

- **写入即打标**——分类器按记忆类型与内容信号判定：`env` 类默认中期；正文命中版本号 / 价格 / 最高级推荐 / 模型名 → 短期（默认 30 天复核）；只命中日期 / 链接 / 时效词 → 中期（默认 90 天）；你的偏好、决策等内部约定无信号则不打标。标签含 `volatile` 可强制打标，含 `permanent` / `stable` 强制不打标。判定结果（档位、命中原因、复核截止）存在记忆的 `meta_json` 里，不新增表结构。
- **到期进待批队列**——巡逻（`memory_maintenance`）发现复核截止已过的记忆，生成低危 `memory_review` 提案，自动出现在会话页 dock 收件箱和设置页队列里。**批准 = 这条仍有效**：只续期复核时钟并记录核对时间，不动正文与状态；**拒绝 = 你判定它已过时**——拒绝本身只关闭提案，请顺手在设置页把那条记忆归档（或更新它，更新后会自动重新分类并重启时钟）。回滚已批准的复核会还原续期前的时间戳。
- **注入时提醒核对**——已到期未复核的易过期记忆被注入会话时，正文后会附「（⚠ 此记忆可能已过时，使用前先核对）」（附在注入副本上，不改库里正文，且渲染在截断之后不会被预算切掉）；未到期的不加标记，不制造噪音。
- **老库兜底补标**——升级前写入、从未打标的旧记忆，巡逻会按年龄补标：引用外部实体且已超龄的会立刻到期并提复核，每轮最多补 10 条，不会一次性淹没队列。
- **人工覆盖优先**——设置页记忆行有「标易过期」按钮，可在短期 / 中期 / 关闭间轮换；人工标记（`manual`）不会被内容更新时的自动重分类覆盖。整套机制可用 `volatility.enabled` 关闭（已打的标保留），周期由 `volatility.shortDays` / `volatility.mediumDays` 调整。

## 🆕 v2.1.0：跟随宿主主题、精读模型三档、手机端适配、悬浮球 dock

- **设置页跟随宿主主题**——面板不再写死深色：读 `body[data-ds-dark-theme]`（MutationObserver 监听变化），兜底 `prefers-color-scheme`，默认深色。浅色主题下用浅底、深色文字与加深的主色，两套令牌都在 `client.js` 里，样式全部走令牌。
- **精读模型改成三档**——`auxModel.mode`：`agnes`（默认，Agnes 免费直连：地址 `https://apihub.agnes-ai.com/v1`、模型 `agnes-3.0-flash` 已预填，只填 API Key，不依赖宿主配没配 Agnes；中国站 `https://api.agnes-ai.cn/v1` 备选）、`host`（DSH 宿主当前主模型，请求里不带 provider/model，由宿主解析）、`custom`（自定义 OpenAI 兼容 API，全部自己填）。设置页按档位显隐字段，测试按钮在 `agnes`/`custom` 下可用、`host` 下禁用。老配置自动迁移：`transport=host` + `provider=agnes` → `agnes`（地址补填，已填的地址/Key 保留）；`transport=openai` → `custom`；`transport=host` + 其他 provider → `host`。
- **手机端适配**——记忆/技能/审计行的标题与按钮组窄屏可换行，`命中 n · 时间` 永不竖排，搜索下拉不溢出；详情面板右上角有显眼的 ✕，底部有一条整宽「收起详情」按钮（点标题行收起保留）。
- **会话页 dock 改成悬浮球**——无待批时只剩一个 44px 的 `E` 悬浮球待机（不占输入框下方一整行），点开看命令；有待批时自动弹出审批卡（220ms 淡入动画）；批完回到悬浮球。`dockEnabled=false` 仍隐藏 dock；`reminders.enabled=false` 时保持原来的命令小条。

## 🗺️ 插件全景

> 这不是一堆工具函数，而是一套有明确分层的自我维护运行时。每层独立可用，模型只会碰到「记忆 + 技能」那一层。

| 层 | 位置 | 系统功能 | 一句话定位 |
|---|---|---|---|
| 🧠 **记忆内核** | [`src/memory.js`](src/memory.js) · [`src/recall.js`](src/recall.js) · [`src/inject.js`](src/inject.js) | 写入 · 召回 · 首轮注入 | 事实/偏好/决策/坑/流程/术语去重落库，BM25 + bigram RRF 零 token 召回 |
| 🪤 **技能层** | [`src/skills.js`](src/skills.js) · [`src/signals.js`](src/signals.js) | 自沉淀 · 版本 · 回滚 | 重复需求计数 → 草案，不可变版本 + 指针回滚 |
| 🚦 **门禁层** | [`src/guard.js`](src/guard.js) · [`src/proposal.js`](src/proposal.js) | 风险分级 · 审批 · 审计 | 模型只能提交提案，裁决权始终在人手里 |
| ⏰ **兜底层** | [`src/reflect.js`](src/reflect.js) · [`src/scheduler.js`](src/scheduler.js) | 复盘 · 巡检 · 幂等队列 | 会话钩子 + 45 分钟调度器，关机漏掉的开机补 |
| 🔄 **同步层** | [`src/sync.js`](src/sync.js) | 多设备文件同步 | 本地目录 / git 工作树两种后端，按行合并、显式解冲突 |
| 🖥️ **面板层** | [`src/panel.js`](src/panel.js) · [`client.js`](client.js) | 图形设置页 | 三条路由挂在同一套 Host 裁决函数上，不是第二套审批 |

![技能版本与回滚](docs/images/skill-versioning.png)

## 🚫 它不是什么

- **不是基础模型**——不发布权重、不做预训练、不替你选模型。
- **不是向量数据库**——没有 embedding、没有向量索引；召回是 BM25 + bigram 的确定性融合。
- **不是自动放行器**——默认所有提案都要人工确认；「自我进化」的前提是你先点头。
- **不联网、不执行 git**——`sync` 只写文件；提交/推送交给你的 git 工具。
- **不宣称 AGI**——它是一套工程机制：记忆怎么存、技能怎么长、变更怎么审、错了怎么退。

## 🏗️ 架构（以 DSH 为例）

```
DeepSeek Harness (cordis)
  Agent Loop ──┬── 工具面 evolve_*（13 个：记忆 / 技能 / 提案 / 状态 / 同步 / 调度）
               └── session/event（首轮注入 · 回合记账 · 会话复盘）
                     │
┌────────────────────▼──────────────────────────────┐
│ dsh-evolve-ultimate（Host bundle）                 │
│   node:sqlite 单库 + WAL + FTS5                    │
│   威胁扫描 → 风险分级 → 提案 → 裁决 → apply → 审计   │
│   技能正文不可变版本；回滚 = 切指针                 │
└─────────────────────────────────────────────────────┘
                     │ GET state / POST action / POST config
        设置 → Evolve  ·  插件详情  ·  /evolve  ·  输入框快捷按钮
```

![架构分层](docs/images/architecture.png)

**记忆只有一个真源**：`dataDir` 下的单个 SQLite 文件（+ WAL）。技能正文的权威副本同样在库里，`dataDir/skills/*.md` 只是默认关闭的可选镜像。面板、斜杠命令、原生弹窗三条入口最终都调用同一套 Host 函数。

## ⚖️ 四个容易误读的设计取舍

### 1. `deep=true` 才精读，注入永远是确定性的

`evolve_recall(deep=true)` 才会把候选池交给辅助模型重排；首轮注入段落走的是**确定性 RRF**，不会因为精读开关而每步多一次模型调用。限流或失败时退回确定性顺序，不会挂起主流程。

### 2. `auxModel.fallback` 被归一化锁死为 `deterministic`

配置里写 `auxFallback: <别的模型>` 不会生效——`normalizeConfig()` 强制 `fallback = 'deterministic'`。这是有意设计：精读是可选增强，不是第二个账单来源。可用写法是 `auxModel: { mode, ... }` 三档（`agnes` / `host` / `custom`，见下）；老简写 `auxModel: agnes/agnes-3.0-flash` 仍可用，升级后自动落到 Agnes 预设。

### 3. `night_window` 是「重型任务允许窗口」，不是停机时间

默认 `[2, 6]` 表示低峰时段允许跑重型巡检；窗口外调度器照常 tick，只是 `allowHeavy = false`，重型任务延后。`forced`（例如 `/evolve scheduler run`）会绕过窗口限制。`idle_only`、`misfire_grace_minutes` 是另外两道独立闸。

### 4. 默认零外呼；唯一的出口是你亲手打开的辅助模型 API

插件默认走 **Agnes 免费直连**（`auxModel.mode: 'agnes'`）：沉淀与精读把会话样本发送到 `https://apihub.agnes-ai.com/v1`（模型 `agnes-3.0-flash`），前提是你在设置页填了 Agnes API Key；没填 Key 时不发任何网络请求，精读退回确定性 RRF。切到「DSH 宿主模型」（`mode: 'host'`）后恢复零外呼——走宿主已配置的当前主模型；「自定义 API」（`mode: 'custom'`）则发往**你自己填写的地址**。这三档是运行时唯一的对外通道（`src/aux-openai.js`），直连只在你启用对应模式并提供 Key 后才存在。除此之外，`spike/probe-aux-live.mjs` 是人工调试用的真实 provider 探针（不在 `package.json` 的 `files` 里，运行时不会加载）。判断「无外呼」应 grep `src/` 与 `index.js`，而不是整个仓库。

## 🧰 工具面（13 个 `evolve_*`）

| 能力 | Host 工具 |
|---|---|
| 写入 · 检索 · 列举 · 遗忘 | `evolve_remember` · `evolve_recall`（支持 `kind`、`includeArchived` 与 `deep=true` 可选精读）· `evolve_memory_list` · `evolve_forget` |
| 技能沉淀 · 查看 · 回滚 | `evolve_skill_save` · `evolve_skill_list` · `evolve_skill_read` · `evolve_skill_rollback` |
| 提案 · 裁决 · 状态 | `evolve_propose` · `evolve_review` · `evolve_status` |
| 兜底调度 · 多设备同步 | `evolve_scheduler` · `evolve_sync` |

> `evolve_forget` 默认只归档；物理删除需要 `security.physicalDelete: 'explicit'` 且高危人工确认，且**不可回滚**。设置页 ④ 记忆的「永久删除」需键入 `DELETE` 二次确认，走的也是这条 `physical_delete` 提案路径。技能 pin 保护会拒绝自动归档/删除/重写。

## 🖥️ 图形界面：设置页怎么用

装完不用记命令。**三个入口，同一块面板**：

| 入口 | 位置 | 适合 |
|---|---|---|
| **设置 → Evolve** | DSH 设置页侧栏，标签「Evolve」 | 完整管理：队列、技能、记忆、配置 |
| **插件页 → 配置区** | Plugins 里点开本插件的 bundle 详情 | 装完就地检查，不用切页面 |
| **会话输入框下方 chips** | 对话页输入区下方一排「Evolve」小按钮 | 高频审批，两次点击完成 |

![设置页六区块](docs/images/panel-settings.png)

*按 `client.js` 的真实控件与文案重绘；图中数字、标题、路径均为示例假数据。*

七个区块从上到下就是使用顺序：

| 区块 | 看什么 | 做什么 |
|---|---|---|
| ① 概览 | 记忆 / 技能 / 待批 / 项目四个数，分词器徽章，数据目录与调度器状态 | 暂停 / 继续巡检、立即巡检一次 |
| ② 待批队列 | 编号提案 + 高危/中危/低危徽章 | 逐条批准 / 拒绝；队列空时撤销最近变更 |
| ③ 技能 | Evolve 技能的版本 / 计数；下方只读列出 DSH 原生技能 | 查看正文与历史版本、切换任意版本回滚、固定/取消固定；原生 SKILL.md 更新后点「导入/更新版本」生成新版 |
| ④ 记忆 | 按热度排序，支持关键词搜索与类别/状态筛选（含已归档） | 展开查看正文与标签、固定/取消固定、归档与恢复；或输入 `DELETE` 永久删除（不可回滚） |
| ⑤ 同步与审计 | 多设备同步状态、未解决冲突列表、最近 25 条审计日志 | 一键 `push` / `pull` / 同步回滚、显式选择保留本地或采用远端解决冲突、展开审计明细 |
| ⑥ 设置 | 19 个开关 / 数字 / 下拉 | 改后点「保存 N 项」→ 写回 `cordis.patch.yml` → 插件重启一次 |
| ⑦ 帮助 | 命令与工具速查 | 复制到会话改用键盘 |

**DSH 原生技能只读可见**：扫描 `%DSH_HOME%/skills`、profile 的 `.dsh/skills` 与 `nativeSkills.paths`，解析 `SKILL.md` frontmatter 展示版本与来源路径；插件不联网、不执行 git、不写 DSH 的技能目录。你更新 SKILL.md 后重新导入，Evolve 会存成新版本，可回滚对照。

面板是**深蓝紫控制室风格**：渐变编号圆圈、半透明蓝框卡片、青/紫强调色与分级风险徽章，配色自带不随宿主明暗主题切换。

会话里还有一排精简按钮——**点击只把命令填进草稿框，不直接执行**：

![会话审批 chips](docs/images/panel-dock.png)

| Chip | 填入命令 | Chip | 填入命令 |
|---|---|---|---|
| 队列 | `/evolve` | 批准 #1 | `/evolve 1` |
| 批准 #2 | `/evolve 2` | 拒绝 #1 | `/evolve reject 1` |
| 状态 | `/evolve status` | — | — |

**不想看到这排按钮？** 在 ⑥ 设置关掉「会话审批按钮」（`composer.dockEnabled`，默认开）并保存，整排 chips 即消失；审批仍可用命令与面板完成。

面板挂在三条 Host 路由上，本身不持有裁决权：

| 路由 | 作用 |
|---|---|
| `GET /_dsh/evolve-ultimate/state` | 一次性快照：记忆/技能（含版本列表）/待批/项目、分词器、数据目录、账本、调度器、同步（含冲突）、最近审计 |
| `POST /_dsh/evolve-ultimate/action` | 批准 / 拒绝 / 回滚 / 调度器 / 记忆搜索与固定恢复 / 技能查看与固定 / 同步与冲突解决 |
| `POST /_dsh/evolve-ultimate/config` | 经配置编辑器写回 `cordis.patch.yml` 并重启一次 |

键盘用户不必点鼠标：`/evolve` 打印编号队列（`!!` 高危 / `!` 中危 / `·` 低危），`/evolve 1` 批准、`/evolve reject 2` 驳回、`/evolve rollback 1` 撤销最近一次已应用的变更；`/evolve status` 看健康快照，`/evolve recall <词>` 零 token 检索，`/evolve audit [条数]` 查审计，`/evolve pin|unpin <id|技能名>` 固定记忆或技能，`/evolve scheduler [run|pause|resume]` 控调度，`/evolve sync [push|pull|rollback|resolve <id> <keep-local|keep-remote>]` 控同步。

**逐场景的操作步骤、报错处理与三条边界见 [设置页使用说明](docs/PANEL.md)。**

## 🔐 权限：读 / 写 / 裁三层

| 面 | 给谁 | 边界 |
|---|---|---|
| 读 | 模型 · 面板 · 巡检 | `evolve_recall` / `*_list` / `*_read` / `evolve_status`；不产生裁决 |
| 写 | 模型 | `evolve_remember` 直接落记忆（过扫描）；技能与既有记忆变更只能提交提案 |
| 裁 | 人 | 面板按钮 / 原生确认弹窗 / `/evolve` 编号队列；物理删除永远显式确认 |

![审批闸门与风险分级](docs/images/approval-gates.png)

写入前扫描覆盖控制面引用、指令劫持、凭据泄漏、内联远程执行；命中即拦并写审计行。模型写不了策略、提示词路由、配置或审计——`evolve_*` 工具面就是这么窄。

## 📚 文档地图

| 去哪里 | 看什么 |
|---|---|
| [docs/ 索引](docs/README.md) | 文档归域规则 · 本仓全部文档入口 |
| **[PANEL](docs/PANEL.md)** | **设置页怎么用：六区块说明 / 会话 chips / 五个常见场景 / 报错处理** |
| **[EFFICACY](docs/EFFICACY.md)** | **实效实测：召回 12/12 top1 / 注入预算 / 自动沉淀 / 回滚 / 生产库证据（脱敏）** |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | 能力矩阵 / 数据模型 DDL / 事件钩子 / 配置全表 / 降级矩阵 / 实现状态 |
| [DETAIL](docs/DETAIL.md) | Plugin Manager 里显示的插件详情、使用方法与已知限制 |
| [DELIVERY](docs/DELIVERY.md) | 各增量交付记录：变更清单 / 测试结果 / 已知风险 |
| [spike/verify-installed-host.mjs](spike/verify-installed-host.mjs) | 真实 Electron 宿主 + 安装产物的端到端链路验证脚本 |
| [Releases](https://github.com/myu28599-source/dsh-evolve-ultimate/releases) | 逐版本变更（本 README 不维护发布日志） |

## 🤝 贡献与验证文化

**尤其欢迎「经过验证有效」的提交。** issue 请给出触发条件、最小复现与实测读数；PR 请附改动说明与复跑命令（`npm test`、必要时 `spike/` 脚本）。结论以**能被独立复跑**为准；缺少证据、无法复现的描述，我们会先回帖请求补充再处置。

- **测试门槛**：新改动必须保持 `npm test` 全绿（当前 199 项）；改配置语义请同步补 `test/unit/config.test.js` 与 [ARCHITECTURE §5](docs/ARCHITECTURE.md)。
- **失败路径优先**：限流、超时、冲突、回滚、降级这类「跑不通」的读数比「跑通了」更有价值，欢迎开 [Issue](https://github.com/myu28599-source/dsh-evolve-ultimate/issues) 并附 `evolve_status` 输出。
- **安全缺陷**：含可直接利用细节的走私密通道，其余仍走公开 issue。

## 📏 六条实现纪律

1. **不写安装目录**——只写 `dataDir`，启动时探测可写性，不可写降级为只读 + 提示。
2. **模型写面收窄**——模型只能写记忆与技能；策略、提示词路由、配置、审计不开放。
3. **变更一律分级**——风险门禁 + 人工裁决；高危永不自动放行。
4. **留痕且可退**——应用/拒绝/回滚都有审计行；除物理删除外可回滚。
5. **失败确定性降级**——jieba 缺失降 bigram，精读限流降 RRF，任务失败按退避重排。
6. **测试先行**——增量独立可编译、可测试，测试不过不进下一个（当前 199 项）。

## 许可证

MIT © 2026 · `dsh-evolve-ultimate`。DeepSeek Harness 为 DeepSeek 官方开源项目（MIT），本插件与之无隶属关系。
