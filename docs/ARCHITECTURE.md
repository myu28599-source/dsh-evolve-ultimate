# dsh-evolve-ultimate — 设计说明（v0.1）

> 状态：已实现并交付（182 项测试全绿）。
> 形态：单个 DSH bundle（Host half + 可选 Client half），包名 `dsh-evolve-ultimate`。
> 基座策略：`dsh-evolve` 等仅作机制参考，**不引入依赖、不包裹、不复制代码**。

---

## 0. 前置结论：本机运行时的可行性证据（已实测，非推断）

| 事实 | 值 | 探测方式 | 对设计的影响 |
|---|---|---|---|
| Host 运行时 | Electron 44.7.0 / Node 24.21.0 / ABI napi 10 | `DeepSeek Harness.exe -e "process.versions"` | 决定原生模块可用性 |
| 内置 SQLite | 3.53.4，`sqlite_compileoption_used('ENABLE_FTS5')=1` | `probe-sqlite.js` 在 Host 运行时内执行 | **存储层用 `node:sqlite`，零原生编译** |
| FTS5 分词器 | `unicode61`、`trigram` 均可建表 | 同上（建表 + match 命中） | trigram 做子串兜底 |
| unicode61 对中文的缺陷 | 整句被当成 1 个 term（`记忆` 命中整句行） | 同上 `fts5_whole_word_hit=1` | **必须 jieba 预分词写索引** |
| jieba 方案 | `@node-rs/jieba@2.0.4`（N-API 预编译）在 Host 进程内加载成功 | `Jieba.withDict(require('@node-rs/jieba/dict').dict)` | 不依赖 node-gyp / VS 工具链 |
| jieba 词典 | 5,071,843 B，加载 57 ms；500 次切词 2 ms | 同上 | 进程级单例 + 懒加载 |
| jieba 切词效果 | `中文检索需要jieba分词` → `中文/检索/需要/jieba/分词` | 同上 | 索引列写「空格连接的词」 |
| Config 声明式 | `import Schema from '@deepseek-ai/schemastery'` → `export const Config = Schema.object({...})` | 从 app.asar 提取已装 ACP 插件源码 | 配置结构化 + Plugins 页面自动出表单 |
| schemastery 可解析 | `@deepseek-ai/schemastery@3.18.5` 位于 profile `node_modules` | `require.resolve` | 仍需在 manifest 声明 `~3.18.4` |
| 事件与 Session 事件类型 | `turn/end{turn,reason}`、`assistant/message{usage}`、`tool/result{error}` 等 | `cordis_inspect_query` → `SessionEventMap` | 复盘/账本有精确字段可用 |
| 审批服务约束 | `approval.request` **需要开着的 turn**，空闲态 ask 直接 reject | `cordis_inspect_query` → `approval` 契约 | 空闲提案不能走审批 API，必须排队 |
| 技能扩展点 | `skills.registerProvider(create)` / `skills.register(skill)`，同层重名 throw | `cordis_inspect_query` → `skills` | 技能热挂载走 provider，不写文件 |

**结论**：存储层与中文检索所需的两项关键依赖都在 Host 运行时内实测可用，实施风险从「原生编译」降为「纯 JS + 一个 N-API 包」。

---

## 1. 能力矩阵

「范围」= 本期实现（P0）或后续可选（P1）；「验收」= 单测 / 集成 / 场景。

| # | 能力 | 实现机制 | DSH 扩展点 | 范围 | 验收 |
|---|---|---|---|---|---|
| C1 | 跨会话记忆写入 | 模型工具 `evolve_remember` → 门禁 → SQLite | `tools.register` | P0 | 单测+场景 |
| C2 | 零 Token 召回粗筛 | FTS5 BM25 + bigram 倒排 → RRF 融合，不调模型 | 内部 | P0 | 单测 |
| C3 | 动态预算注入 | 按字符预算装箱，稳定顺序，三档降级 | `systemPrompt.section` | P0 | 单测 |
| C4 | 项目隔离 | `realpath(cwd)` → `project.id`，所有查询带 project_id | `workingDirectory.get` / `session.header.cwd` | P0 | 单测+场景 |
| C5 | 反膨胀 | 归一化去重、近义合并提案、字符硬上限、热度衰减 | 内部 + 门禁 | P0 | 单测 |
| C6 | 软删除 / 归档 | `status=archived|tombstone`；物理删除需显式工具+高审批 | 内部 | P0 | 单测 |
| C7 | 记忆检索工具 | `evolve_recall(query)` 返回候选+证据+分数 | `tools.register` | P0 | 单测 |
| C8 | 低成本语义精读 | auxModel 读 30–120 条候选 → 排序 + 答案合成 + 引用 | `llm.stream` | P1 | 集成 |
| C9 | aux 限流降级 | rpm/burst + 指数退避 + 超时 → RRF 排序或挂起提案 | 内部 | P1 | 集成 |
| C10 | 技能沉淀 | 会话/轮次折叠 → 重复需求信号 → 立案 → 技能草案 | `session/event` + 门禁 | P0 | 集成+场景 |
| C11 | 技能库热挂载 | provider 从 SQLite 出候选，`skills.get` 出正文 | `skills.registerProvider` | P0 | 单测+集成 |
| C12 | 技能版本与回滚 | `skill_version` 不可变，`current_version` 指针切换 | 内部 + 工具 | P0 | 单测+场景 |
| C13 | 用户 pin 保护 | `pinned=1` 拒绝自动归档/删除/重写 | 内部 | P0 | 场景 |
| C14 | 分级审批门禁 | low 自动(可配)/medium 需确认/high 必人工 | 提案队列 + `approval.request` | P0 | 单测+场景 |
| C15 | 写入威胁扫描 | 注入/越权/控制面触碰模式匹配 + 拒写 | 门禁 | P0 | 单测 |
| C16 | 审计日志 | 每次变更 before/after hash + 决策人 | 内部 | P0 | 单测 |
| C17 | Token 账本 | `assistant/message.usage` + 工具输出压缩「原本/实际」 | `session/event` + `tools/post-execute` | P1 | 单测 |
| C18 | 工具输出压缩 | 超阈值结果 head/middle/tail，保留证据哈希 | `tools/post-execute` | P1 | 单测 |
| C19 | 会话复盘 | 会话结束 / 每 N 轮：根因、教训、可复用流程 → 提案 | `agent/turn-stopping` / `agent/disposed` + auxModel | P1 | 集成 |
| C20 | 重复错误检测 | 同一 `error.code+tool` 3 次 → 引导复盘 | `session/event`(tool/result) | P1 | 场景 |
| C21 | 夜巡维护 | 空闲窗口：去重、衰减、冲突标记、图谱建链、技能体检 | `ctx.timer` + `agents.list()` | P1 | 集成 |
| C22 | 冲突标记不覆写 | 矛盾记忆写 `memory_link(contradicts)` + 提案 | 内部 | P1 | 集成 |
| C23 | 技能体检 | 步骤冗余、适用条件过窄、成功率低 → 重写提案（版本化） | 内部 + auxModel | P1 | 集成 |
| C24 | 同步与冲突回滚 | 导出 canonical JSONL/文件树；冲突表 + 快照回滚点 | 内部（git/webdav CLI） | P1 | 场景 |
| C25 | 审批交互 | 编号队列 + 键盘；host 原生审批为主 | `commands.register` + `shell.overlay`/`conversation.composer.dock` | P0 | 集成 |
| C26 | 健康自检 | `evolve_status`：DB、分词器、aux、预算、积压 | `tools.register` | P0 | 单测 |
| — | **明确不做** | 模型分配页面、任务槽位 UI、路由自进化、项目级路由 UI | — | — | — |

---

## 2. 架构设计

### 2.1 运行时形态

```
dsh-evolve-ultimate/
├─ package.json          # type:module, dsh.bundle.patch, dsh.client(可选), engines.dsh
├─ cordis.patch.yml      # 一个 group: true + isolate 的条目组
├─ index.js              # Host apply(ctx, config)
├─ client.js             # 可选：审批面板（I9）
├─ locale/{en,zh}.json   # meta.title / meta.description / meta.detail
├─ icon.svg
├─ docs/DETAIL.md        # 插件详情页
├─ src/
│   ├─ db/               # 连接、迁移、事务、表仓储
│   ├─ text/             # jieba 分词、归一化、bigram、指纹
│   ├─ recall/           # BM25+bigram+RRF、预算装箱
│   ├─ memory/           # 写入门禁、衰减、合并、生命周期
│   ├─ skills/           # provider、版本、回滚、体检
│   ├─ proposal/         # 提案队列、分级风险、应用器、回滚
│   ├─ reflect/          # 会话折叠、复盘、重复信号
│   ├─ patrol/           # 夜巡调度与批处理
│   ├─ ledger/           # Token 账本、工具输出压缩
│   ├─ sync/             # 导出/导入、冲突检测
│   └─ client/           # Client half（I9）
└─ test/                 # node:test（unit/integration/scenario）
```

- 单进程、单 SQLite 文件（WAL）。写操作全部经由一个内存写队列串行化（`node:sqlite` 是同步 API，队列保证不重入、可合批）。
- **不写安装目录**：仅写 `dataDir`（默认 `$DSH_PROFILE_DIR/.dsh-evolve-ultimate/`；宿主无该变量时回落 `~/.dsh-evolve-ultimate/`），启动时探测可写性，不可写则降级为只读 + 提示（规避基座 fsync/只读目录缺陷）。
- 技能正文的权威副本在 SQLite；`dataDir/skills/<name>.md` 只是可选的物化镜像（默认关），供人工查看/编辑后回灌。

### 2.2 分层与模块映射

```
┌──────────────────────────────────────────────────────────────┐
│ 交互层  tools(evolve_*) · Client 面板(可选) · 提案编号队列      │
├──────────────────────────────────────────────────────────────┤
│ 安全层  风险分级 · 威胁扫描 · 控制面护栏 · 审计 · 回滚           │
├──────────────────────────────────────────────────────────────┤
│ 精读层  auxModel 排序/合成（可关）     复盘层 根因/教训/技能草案   │
│ 召回层  BM25+bigram+RRF 粗筛(0 token)  维护层 夜巡/体检/图谱       │
├──────────────────────────────────────────────────────────────┤
│ 记忆层  生命周期/预算/反膨胀   技能层 provider/版本/热挂载 观测层 账本│
├──────────────────────────────────────────────────────────────┤
│ 存储层  node:sqlite(WAL, FTS5) + jieba 预分词 + bigram 倒排        │
└──────────────────────────────────────────────────────────────┘
```

数据流（三条主路径）：

```
A. 写入路径（模型 → 门禁 → 变更）
   tool(evolve_*) / 复盘 / 夜巡
     → proposal(risk, payload, evidence)
     → 风险分级：low 自动应用｜medium 排进队列｜high 必须人工
     → applier：事务内 写表 + 写索引 + 写 audit + 记录可逆快照
     → skills 需要热更新时 invalidate provider 缓存

B. 召回路径（每步开始，0 token 粗筛）
   ctx.systemPrompt.section(project 稳定前缀)
     → 会话 cwd → project_id
     → 粗筛：BM25(topK=40) ∪ bigram(topK=40) → RRF
     → (可选) auxModel 精读 30–120 条 → 排序/合成
     → 预算装箱（字符硬上限 + 三档降级）
     → 注入文本（内容 hash 稳定，禁止逐轮抖动）

C. 观测路径（工具结果返回后）
   session/event('tool/result') → 记录失败信号
   tools/post-execute → 超长输出压缩 → ledger 记「原本 chars vs 实际 chars」
   session/event('assistant/message') → ledger 记 usage(input/output/cache)
```

### 2.3 上下文归属与生命周期

- 每个 agent 的注册（`systemPrompt.section`、`agent.ctx` 上的监听）都在 `agent/created` 里建，disposer 存进插件自有的 `Map<SessionId, () => void>`，并在插件 `ctx.effect()` 里统一清理 —— 遵守「注册是上下文拥有的效果」。
- skill provider 在 `apply` 内**同步**注册（`registerProvider` 要求同步工厂），`list/get` 内部允许异步 IO。
- 插件卸载/禁用后：DB 关闭（`wal_checkpoint(TRUNCATE)`）、timer 清理、provider 失效；不残留任何全局状态。

### 2.4 热挂载策略（技能）

- `skills.registerProvider(control => ({ name, list, get }))`：`list` 按 `options.cwd` → project_id 过滤（**项目隔离在 provider 内做，不靠 cordis 层隔离**，因为全局挂载的 provider 对所有 scope 可见）；`get` 返回 `content` 正文 + `resourceBase: {kind:'opaque'}`。
- 写入技能后调用 `control.invalidate()` 让 catalog 缓存失效。
- 同层重名会 throw：创建前用 `skills.list()` 查重，重名且非本插件来源 → 拒绝并提案改名。

**DSH 原生技能只做只读发现**：`src/native-skills.js` 从 `%DSH_HOME%/skills`、`%DSH_PROFILE_DIR%/.dsh/skills` 与配置里的 `nativeSkills.paths` 扫描 `SKILL.md`，解析 frontmatter 得到 name/description/version，面板里单独成组展示。插件**不联网、不执行 git、不写 DSH 技能目录**；「导入/更新版本」把整份正文通过 `saveSkill()` 存进 Evolve 库形成新版本，之后由 Evolve 的版本历史与回滚管理。内容相同时拒绝重复导入。

### 2.5 cordis.patch.yml 形态（草稿）

```yaml
- insert:
    - id: evolve-ultimate
      name: dsh-evolve-ultimate
      config:
        enabled: true
        auxModel:
          mode: agnes # 直连 Agnes（地址/模型预填，只填 Key）；host=宿主主模型；custom=自填地址
          provider: agnes
          model: agnes-3.0-flash
        # 其余见第 5 节
```

要 `group: true` + `isolate` 时：

```yaml
- insert:
    - id: evolve
      name: dsh-evolve-ultimate
      group: true          # 组内条目独立生效
      isolate:
        evolve-core: {}
        evolve-ui: {}
```

**决策建议**：I0–I8 用单条目（简单、可独立禁用）；I9 加 Client half 时再拆 `group: true`，把 `evolve-ui` 隔离，避免面板与服务互相拖累。

### 2.6 失败降级矩阵

| 故障 | 行为 |
|---|---|
| auxModel 不可用/超时 | 降级 RRF 排序；精读提案挂起，不阻塞主流程 |
| auxModel 429 | 指数退避 30s→60s→120s，上限 3 次；仍失败则挂起 |
| jieba 加载失败 | 退 `bigram` 纯 JS 分块；`tokenizer` 状态写 audit，`evolve_status` 可见 |
| SQLite busy | busy_timeout=4000 + 队列重试 3 次；仍失败则丢本轮写入并审计（不丢已提交事务） |
| dataDir 不可写 | 只读模式：召回可用、写入拒绝并提示 |
| 无开轮时需审批 | 提案入队，下一轮首步以编号队列呈现 |
| 同步冲突 | 保留双方版本 + 冲突行 + 回滚快照，不静默覆盖 |

---

## 3. 统一数据模型

### 3.1 通用约定（每一行都满足「来源/项目/时间/置信度/可逆」）

| 字段 | 含义 |
|---|---|
| `source` / `created_by` | `model:tool:<name>` / `user` / `reflect` / `patrol` / `sync` / `import` |
| `project_id` | `project.id`；`NULL` 表示跨项目全局（仅技能与系统级记忆允许） |
| `created_at` / `updated_at` | epoch ms |
| `confidence` | 0..1，模型产出默认 0.6，用户写入 1.0 |
| `reversible` | 1=可回滚（有快照/版本），0=不可逆（需高审批） |
| `status` | `active` / `stale` / `archived` / `tombstone` |
| `version` | 单调递增，任何正文变更 +1 |
| `meta_json` | 扩展位，禁止模型写控制面字段 |

生命周期：`active → (30d 未命中) stale → (90d 未命中 且 未 pin) archived → (显式删除) tombstone`。
物理删除：`evolve_forget { mode:"delete" }` 或 `evolve_propose(kind:"physical_delete")` + `security.physicalDelete='explicit'` + 高风险人工确认；设置页需输入 `DELETE` 二次确认。底层是 `purgeMemory()` 的 `DELETE FROM memory`，**不可回滚、无 trash 备份**。

### 3.2 DDL（SQLite，`node:sqlite` 执行）

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous  = NORMAL;      -- 崩溃只丢最后事务，不损坏库
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 4000;

CREATE TABLE IF NOT EXISTS schema_meta(k TEXT PRIMARY KEY, v TEXT NOT NULL);
-- schema_meta('schema_version') 迁移游标

CREATE TABLE IF NOT EXISTS project(
  id             TEXT PRIMARY KEY,              -- sha256(realpath)[:16]
  root           TEXT NOT NULL UNIQUE,          -- realpath 归一
  name           TEXT NOT NULL,
  first_seen_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL,
  settings_json  TEXT NOT NULL DEFAULT '{}'
);

-- ── 记忆 ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS memory(
  id             TEXT PRIMARY KEY,              -- mem_<ulid>
  project_id     TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL,                 -- fact|preference|decision|pitfall|procedure|glossary|env
  title          TEXT NOT NULL,
  body           TEXT NOT NULL,
  tags           TEXT NOT NULL DEFAULT '',      -- 空格分隔
  norm_key       TEXT NOT NULL,                 -- 归一化指纹（去重键）
  tier           TEXT NOT NULL DEFAULT 'normal',-- core|normal|ephemeral
  status         TEXT NOT NULL DEFAULT 'active',
  source         TEXT NOT NULL,
  source_session TEXT,
  source_seq     INTEGER,
  evidence       TEXT,                          -- 证据片段/引用
  confidence     REAL NOT NULL DEFAULT 0.6,
  reversible     INTEGER NOT NULL DEFAULT 1,
  pinned         INTEGER NOT NULL DEFAULT 0,
  hits           INTEGER NOT NULL DEFAULT 0,
  last_hit_at    INTEGER,
  heat           REAL NOT NULL DEFAULT 0,
  version        INTEGER NOT NULL DEFAULT 1,
  merge_of       TEXT,                          -- 合并来源 id CSV
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  deleted_reason TEXT,
  meta_json      TEXT NOT NULL DEFAULT '{}',
  CHECK (status IN ('active','stale','archived','tombstone')),
  CHECK (tier   IN ('core','normal','ephemeral')),
  CHECK (length(body) <= 8000),
  CHECK (length(title) <= 200)
);
CREATE INDEX IF NOT EXISTS ix_memory_proj_status ON memory(project_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_memory_heat        ON memory(project_id, heat DESC);
CREATE INDEX IF NOT EXISTS ix_memory_hit         ON memory(project_id, last_hit_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS ux_memory_norm ON memory(project_id, norm_key)
  WHERE status <> 'tombstone';

CREATE TABLE IF NOT EXISTS memory_rev(          -- 正文修订（合并/重写回滚用）
  memory_id  TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  version    INTEGER NOT NULL,
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  tags       TEXT NOT NULL DEFAULT '',
  change     TEXT,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  hash       TEXT NOT NULL,
  PRIMARY KEY(memory_id, version)
);

-- FTS5：索引列为 jieba 预分词的「空格连接词」，原文另存 memory 表
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  memory_id UNINDEXED,
  tok_title,
  tok_body,
  tok_tags,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- bigram 倒排（中文子串/近义粗筛，0 token）
CREATE TABLE IF NOT EXISTS memory_bigram(
  memory_id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  gram      TEXT NOT NULL,
  PRIMARY KEY(memory_id, gram)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS ix_bigram_gram ON memory_bigram(gram);

-- 知识图谱边
CREATE TABLE IF NOT EXISTS memory_link(
  from_id    TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  to_id      TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  rel        TEXT NOT NULL,                     -- relates|refines|supersedes|contradicts|derived_from
  weight     REAL NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY(from_id, to_id, rel)
);

-- ── 技能 ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS skill(
  id              TEXT PRIMARY KEY,             -- skl_<ulid>
  name            TEXT NOT NULL UNIQUE,         -- kebab-case，同 DSH 技能命名
  project_id      TEXT REFERENCES project(id) ON DELETE CASCADE,  -- NULL = 全局
  description     TEXT NOT NULL,
  when_to_use     TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  pinned          INTEGER NOT NULL DEFAULT 0,
  current_version INTEGER NOT NULL DEFAULT 1,
  invocation_json TEXT NOT NULL DEFAULT '{"modelInvocable":true,"userInvocable":true}',
  calls           INTEGER NOT NULL DEFAULT 0,
  successes       INTEGER NOT NULL DEFAULT 0,
  failures        INTEGER NOT NULL DEFAULT 0,
  last_used_at    INTEGER,
  source          TEXT NOT NULL,
  confidence      REAL NOT NULL DEFAULT 0.6,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER,
  meta_json       TEXT NOT NULL DEFAULT '{}',
  CHECK (status IN ('active','stale','archived','tombstone'))
);

CREATE TABLE IF NOT EXISTS skill_version(       -- 不可变，回滚 = 切指针
  skill_id     TEXT NOT NULL REFERENCES skill(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  content      TEXT NOT NULL,                   -- SKILL.md 正文
  frontmatter_json TEXT NOT NULL DEFAULT '{}',
  hash         TEXT NOT NULL,
  change_reason TEXT,
  proposal_id  TEXT,
  rollback_of  INTEGER,
  created_at   INTEGER NOT NULL,
  created_by   TEXT NOT NULL,
  PRIMARY KEY(skill_id, version),
  CHECK (length(content) <= 20000)
);

CREATE TABLE IF NOT EXISTS skill_call(          -- 单次调用记录（成败统计/体检）
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id   TEXT NOT NULL REFERENCES skill(id) ON DELETE CASCADE,
  at         INTEGER NOT NULL,
  session_id TEXT,
  outcome    TEXT NOT NULL,                     -- success|failure|abandoned
  note       TEXT
);

-- ── 提案 / 审批 / 审计 ──────────────────────────────────────────
CREATE TABLE IF NOT EXISTS proposal(
  id            TEXT PRIMARY KEY,               -- prp_<ulid>
  kind          TEXT NOT NULL,                  -- memory_write|memory_update|memory_merge|memory_archive|
                                                -- skill_create|skill_update|skill_rewrite|skill_delete|
                                                -- physical_delete|sync_resolve
  risk          TEXT NOT NULL,                  -- low|medium|high
  status        TEXT NOT NULL DEFAULT 'pending',-- pending|approved|rejected|applied|expired|rolled_back
  project_id    TEXT,
  target_kind   TEXT,
  target_id     TEXT,
  payload_json  TEXT NOT NULL,                  -- 可回滚变更体（含 before/after）
  evidence_json TEXT NOT NULL DEFAULT '[]',     -- 证据片段数组
  confidence    REAL NOT NULL DEFAULT 0.5,
  origin        TEXT NOT NULL,                  -- model_tool|reflect|patrol|sync|user
  origin_session TEXT,
  origin_seq    INTEGER,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER,
  decided_by    TEXT,
  decided_at    INTEGER,
  decision_note TEXT,
  applied_at    INTEGER,
  rollback_of   TEXT,
  CHECK (risk IN ('low','medium','high')),
  CHECK (status IN ('pending','approved','rejected','applied','expired','rolled_back'))
);
CREATE INDEX IF NOT EXISTS ix_proposal_queue ON proposal(status, risk, created_at);

CREATE TABLE IF NOT EXISTS approval(
  id            TEXT PRIMARY KEY,
  proposal_id   TEXT REFERENCES proposal(id) ON DELETE SET NULL,
  session_id    TEXT,
  tool_name     TEXT,
  asked_at      INTEGER NOT NULL,
  outcome       TEXT NOT NULL,                  -- allowed-once|rejected|cancelled|unavailable|auto|deferred
  reason        TEXT,
  display_reason TEXT,
  latency_ms    INTEGER
);

CREATE TABLE IF NOT EXISTS audit(
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  actor       TEXT NOT NULL,                    -- model|user|patrol|sync|system
  action      TEXT NOT NULL,                    -- memory.create / skill.rollback / config.reload ...
  target_kind TEXT,
  target_id   TEXT,
  project_id  TEXT,
  session_id  TEXT,
  seq         INTEGER,
  before_hash TEXT,
  after_hash  TEXT,
  decision    TEXT,
  note        TEXT,
  meta_json   TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ix_audit_at ON audit(at DESC);
CREATE INDEX IF NOT EXISTS ix_audit_target ON audit(target_kind, target_id, at DESC);

-- ── Token 账本 ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS token_ledger(
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  at             INTEGER NOT NULL,
  session_id     TEXT,
  turn           INTEGER,
  step           INTEGER,
  channel        TEXT NOT NULL,                 -- main_request|aux_call|tool_output|inject|reflect|patrol
  provider       TEXT,
  model          TEXT,
  input_tokens   INTEGER,
  output_tokens  INTEGER,
  cache_read     INTEGER,
  cache_write    INTEGER,
  original_chars INTEGER,
  actual_chars   INTEGER,
  saved_chars    INTEGER,
  tool_name      TEXT,
  call_id        TEXT,
  purpose        TEXT,
  meta_json      TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS ix_ledger_at ON token_ledger(at DESC);
CREATE INDEX IF NOT EXISTS ix_ledger_session ON token_ledger(session_id, at DESC);

-- ── 同步 ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sync_state(
  scope        TEXT PRIMARY KEY,                -- memory|skills|config
  backend      TEXT NOT NULL,                   -- git|webdav|none
  last_pull_at INTEGER,
  last_push_at INTEGER,
  local_rev    INTEGER NOT NULL DEFAULT 0,
  remote_rev   TEXT,
  snapshot_dir TEXT,
  last_error   TEXT
);

CREATE TABLE IF NOT EXISTS sync_conflict(
  id           TEXT PRIMARY KEY,
  scope        TEXT NOT NULL,
  kind         TEXT NOT NULL,                   -- memory|skill|skill_version
  entity_id    TEXT NOT NULL,
  local_hash   TEXT NOT NULL,
  remote_hash  TEXT NOT NULL,
  local_json   TEXT NOT NULL,
  remote_json  TEXT NOT NULL,
  local_rev    INTEGER,
  remote_rev   TEXT,
  status       TEXT NOT NULL DEFAULT 'open',    -- open|resolved-local|resolved-remote|resolved-merged|ignored
  detected_at  INTEGER NOT NULL,
  resolved_at  INTEGER,
  resolution   TEXT,
  snapshot_ref TEXT,                            -- 回滚点
  CHECK (status IN ('open','resolved-local','resolved-remote','resolved-merged','ignored'))
);

-- ── 运行期状态 ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS demand_signal(       -- 重复需求 / 重复错误
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  project_id TEXT,
  session_id TEXT,
  kind       TEXT NOT NULL,                     -- demand|error
  norm_key   TEXT NOT NULL,
  sample     TEXT,
  count      INTEGER NOT NULL DEFAULT 1,
  consumed_by TEXT                              -- proposal id（立案后置位）
);
CREATE INDEX IF NOT EXISTS ix_signal ON demand_signal(project_id, kind, norm_key, at DESC);

CREATE TABLE IF NOT EXISTS patrol_run(
  id           TEXT PRIMARY KEY,
  started_at   INTEGER NOT NULL,
  finished_at  INTEGER,
  scope        TEXT,                            -- idle|manual
  actions      INTEGER NOT NULL DEFAULT 0,
  proposals    INTEGER NOT NULL DEFAULT 0,
  tokens_used  INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'running', -- running|done|skipped|failed
  summary_json TEXT NOT NULL DEFAULT '{}'
);
```

### 3.3 索引与写入事务规范

一次写入 = 一个事务，顺序固定：

```
BEGIN IMMEDIATE
  1. memory / skill / skill_version 行变更
  2. 派生索引同步（memory_fts 删除旧行 → 插入新行；memory_bigram 同理）
  3. audit 追加（before_hash / after_hash）
  4. token_ledger（若为模型调用触发）
COMMIT
```

- FTS5 用**存内容的普通表**（不是 `content=''` 也不做 external content）：分词结果与原文双份，最稳，支持 update/delete/bm25；代价是约 2× 存储（记忆正文 ≤8KB，可接受）。
- 删除：先 `DELETE FROM memory_fts WHERE memory_id=?`，再改 `status`（软删除时索引仍移除，保证不召回已删内容）。
- 物理删除只在 `applyProposal()` 的 `physical_delete` 分支执行（工具面与设置页共用同一条路径）：记忆走 `purgeMemory()` 真删，技能只置 `tombstone`；**没有 trash 备份**，不可回滚。历史文档里的 `evolve_purge` / `dataDir/trash/<ts>.jsonl` 均不存在于实现。

---

## 4. 事件钩子清单

「阻塞」列：`否` = emit/listener，不影响主流程；`串行` = serial，必须快返回；`水闸` = waterfall，必须 `return next()` 且不得丢失字段。

| # | 钩子（真实名字/模式） | 触发点 | 我们做什么 | 阻塞 | 增量 |
|---|---|---|---|---|---|
| H1 | `agent/created`（serial, `{agent, source, signal}`） | agent 就绪 | 建 project 绑定、注册 per-agent 注入 section、订阅本会话内部状态；disposer 入 map | 串行 | I1 |
| H2 | `agent/disposed`（emit, `{agent}`） | agent 离场 | 收尾：折叠未落盘信号、入队「会话结束复盘」、释放 disposer | 否 | I1/I6 |
| H3 | `session/event`（emit, `(session, event)`） | 每条已提交事件 | 折叠 `turn/start`、`turn/end`、`user/message`、`tool/call`、`tool/result`、`assistant/message`；更新 `last_seq` 游标（幂等，可重放） | 否 | I1 |
| H4 | `tools/result`（emit, `exec,result`） | 工具最终结果 | 失败计数 → `demand_signal(kind=error)`；技能调用成败入 `skill_call` | 否 | I4/I6 |
| H5 | `tools/post-execute`（水闸） | 工具结果出站前 | 超阈值输出压缩 + 账本记「原本/实际」；非 error、非 diff/patch/图片才压；**必须 `next()`** | 水闸 | I4 |
| H6 | `agent/turn-stopping`（serial） | 本轮将关闭 | 「每 N 轮审查」只做**入队 + 硬超时 50ms**，绝不同步跑精读 | 串行 | I6 |
| H7 | `session/flush`（parallel, awaited） | 持久化检查点 | 保证 SQLite 事务已提交；必要时轻量 `wal_checkpoint(PASSIVE)` | 契约要求完成 | I1 |
| H8 | `skills/change`（emit） | 技能目录可能变化 | 失效本插件 skill 查询缓存（防抖 500ms） | 否 | I2 |
| H9 | `tools/change`（emit） | 工具表变化 | 重建本插件工具可见性快照（仅用于 `evolve_status` 报告） | 否 | I1 |
| H10 | `app-boot/config-reload`（emit） | patch 重载完成 | 重建预算/开关/aux 客户端；重算注入字数上限 | 否 | I1 |
| H11 | `workspace/session-archived`（parallel） | 会话归档 | 触发该 project 的技能/记忆生命周期老化检查（只排队） | 否 | I7 |
| H12 | `agent/inbox/inserted`（emit, `{agent, message}`） | 用户新输入 | 归一化指纹 → `demand_signal(kind=demand)`（重复需求检测） | 否 | I6 |
| H13 | `agent/error`（emit, `{agent,turn,step,error}`） | step/turn 失败 | 错误指纹入 `demand_signal(kind=error)`，连续 3 次引导复盘 | 否 | I6 |
| H14 | `approval/request`（水闸） | 有人发起审批 | **只观察**：记录 asked/outcome 到 `approval`（若我们自己是发起方则跳过，避免双记）；`return next()` | 水闸 | I3 |
| H15 | 空闲定时器（`ctx.timer` + `agents.list()` 全 idle） | 夜巡 | 满足 `patrol.idleMinutes` + `quietHours` + 无活跃 agent → 分批夜巡（每批 ≤N 条后 `setImmediate` 让出） | 否 | I7 |
| H16 | 内部事件（非 Cordis） | 同步回包 | 冲突 → `sync_conflict` + 高风险提案 + 提示 | 否 | I8 |
| H17 | `session/created` / `session/disposed`（emit） | 会话注册表变化 | 仅用于 `evolve_status` 的活跃计数（不写库） | 否 | I1 |

不用 `system-prompt/assemble`（会替换整段装配，风险最高）；注入一律走 `ctx.systemPrompt.section()`，顺序固定常量。

---

## 5. 配置项清单

`Config` 用 `Schema.object`（schemastery），全部有默认值；用户改 `cordis.patch.yml` 即生效，patch 层在升级后仍保留。

| 组 | 键 | 类型/默认 | 说明 |
|---|---|---|---|
| 根 | `enabled` | bool=true | 总开关 |
| | `dataDir` | string=`$DSH_PROFILE_DIR/.dsh-evolve-ultimate`，宿主无该变量时回落 `~/.dsh-evolve-ultimate` | 库与快照目录；支持 `${ENV}` 与 `~`。**实测：Harness 宿主进程里没有 `DSH_PROFILE_DIR`（只有 shell 有），所以默认落在 `~/.dsh-evolve-ultimate`；要按 profile 分库必须显式配置** |
| | `logLevel` | `'error'\|'warn'\|'info'\|'debug'`=`info` | 仅本地日志 |
| 项目 | `project.mode` | `'auto'\|'workspace'\|'cwd'`=`auto` | `auto`=有 workspace 用 workspace，否则 cwd |
| | `project.followSubagents` | bool=true | 子会话继承父项目作用域 |
| 召回 | `recall.enabled` | bool=true | 关掉则完全不注入（工具仍可查） |
| | `recall.bm25Pool` | int=40 | BM25 候选数 |
| | `recall.bigramPool` | int=40 | bigram 候选数 |
| | `recall.fusion` | `'rrf'`=`'rrf'` | 融合算法（预留 `'linear'`） |
| | `recall.rrfK` | number=60 | RRF 平滑常数 |
| | `recall.bm25Weights` | `{title:3, body:1, tags:2}` | FTS5 列权重 |
| | `recall.minScore` | number=0.15 | 低于此分不进预算 |
| | `recall.tokenizer` | `'jieba'\|'bigram'`=`'jieba'` | jieba 失败自动降 bigram |
| | `recall.vector.enabled` | bool=false | 预留向量通道，默认关 |
| 注入 | `inject.budgetChars` | int=1200 | 常规字符预算 |
| | `inject.hardCapChars` | int=2400 | 绝对上限，永不越过 |
| | `inject.maxItems` | int=8 | 单次最多条数 |
| | `inject.tiers` | `[{at:0.7,keep:0.6},{at:0.9,keep:0.35},{at:1,keep:0.15}]` | 三档降级：超预算按比例截断正文并保留标题 |
| | `inject.stablePrefix` | bool=true | 内容 hash 稳定排序（保护 prompt cache） |
| 精读 | `auxModel` | `{mode: 'agnes' \| 'host' \| 'custom'}`；agnes 直连 Agnes（地址/模型预填，只填 Key），host 用宿主当前主模型（请求不带 provider/model），custom 全自填；老简写 `agnes/agnes-3.0-flash` 仍可用，会迁移到 agnes 预设 | 精读模型（**无第二模型回退**） |
| | `auxFallback` | `'deterministic'`（唯一支持值） | 限流/失败一律退回确定性 RRF，不依赖另一个免费模型 |
| | `auxRateLimitRpm` / `auxModel.rpm` | 10 | 保守频控；`burst` 默认 3 |
| | `auxModel.maxCandidates` | int=60（上限 120） | 送精读的候选数 |
| | `auxModel.maxInputChars` | int=60000 | 单次请求字符上限 |
| | `auxModel.temperature` | number=0.2 | |
| | `auxModel.timeoutMs` | int=25000 | |
| | `auxModel.rpm` / `burst` | int=6 / 3 | 频控 |
| | `auxModel.retry` | `{max:2, baseMs:800, jitter:0.3}` | 指数退避 |
| | `auxModel.onRateLimited` | `'rrf'\|'defer'`=`'rrf'` | 限流策略 |
| 记忆 | `memory.softDeleteOnly` | bool=true | 关掉也不允许模型物理删 |
| | `memory.decayHalfLifeDays` | int=45 | 热度衰减半衰期 |
| | `memory.staleAfterDays` | int=30 | 未见命中转 stale |
| | `memory.archiveAfterDays` | int=90 | 未见命中转 archived |
| | `memory.mergeSimilarity` | number=0.86 | 超此相似度生成合并提案 |
| | `memory.conflictPolicy` | `'mark'`=`'mark'` | 冲突只标记不覆写 |
| | `memory.maxBodyChars` | int=8000 | 与 DDL CHECK 对齐 |
| 技能 | `skills.enabled` | bool=true | |
| | `skills.providerName` | string=`'evolve-ultimate'` | catalog 里显示的来源 |
| | `skills.materialize` | bool=false | 是否镜像成 `dataDir/skills/*.md` |
| | `skills.pinProtection` | bool=true | pin 后禁自动归档/删除/重写 |
| | `skills.maxActive` | int=200 | 超限最久未用的转 stale 提案 |
| | `skills.maxContentChars` | int=60000 | 单个技能正文上限（原生 SKILL.md 可能超 20KB） |
| | `skills.autoCreate.minRepeat` | int=3 | 重复需求立案门槛 |
| | `skills.autoCreate.minConfidence` | number=0.6 | |
| | `skills.autoCreate.requireApproval` | bool=true | 自动立案也必须人确认（默认保守） |
| 原生技能 | `nativeSkills.enabled` | bool=true | 设置页只读列出 DSH 已装技能 |
| | `nativeSkills.paths` | string[]=`[]` | 额外扫描目录；默认取 `%DSH_HOME%/skills` 与 `%DSH_PROFILE_DIR%/.dsh/skills` |
| 复盘 | `reflect.enabled` | bool=true | |
| | `reflect.everyNTurns` | int=8 | |
| | `reflect.onSessionEnd` | bool=true | |
| | `reflect.minConfidence` | number=0.55 | 低于则挂起 |
| | `reflect.maxTraceChars` | int=80000 | 送 aux 的会话轨迹上限 |
| | `reflect.evidenceRequired` | bool=true | 提案必须带证据片段，否则丢弃 |
| 维护 | `patrol.enabled` | bool=true | |
| | `patrol.idleMinutes` | int=20 | |
| | `patrol.quietHours` | `[2,6]` | 仅在此时段做重活（跨零点可写 `[23,7]`） |
| | `patrol.maxActions` / `budgetTokens` | int=30 / 20000 | |
| | `patrol.dedupe` / `linkGraph` / `skillAudit` | bool=true | |
| 账本 | `ledger.enabled` | bool=true | |
| | `ledger.compressToolOutputs` | bool=false | 默认关（有侵入性），开启后只压超长非错误输出 |
| | `ledger.compressOverChars` | int=4000 | |
| | `ledger.keepHead` / `keepTail` | int=1200 / 600 | |
| | `ledger.retentionDays` | int=90 | 过期行清理 |
| 审批 | `approval.mode` | `'tiered'\|'all'\|'none'`=`'tiered'` | |
| | `approval.lowRiskAuto` | bool=false | 默认连低风险也要留痕（可开自动） |
| | `approval.mediumRequiresConfirm` | bool=true | |
| | `approval.highRisk` | `'always-ask'` | 不可配置为自动 |
| | `approval.numericHotkeys` | bool=true | 编号 + 数字键 |
| 安全 | `security.threatScan` | bool=true | 注入/越权/控制面关键字拒写 |
| | `security.maxWritesPerTurn` | int=20 | 防刷 |
| | `security.controlPlane` | `'read-only'` | 模型对策略/审计/配置只读 |
| | `security.physicalDelete` | `'explicit'` | 物理删除必须显式指令 |
| 同步 | `sync.enabled` | bool=false | 默认关 |
| | `sync.backend` | `'none'\|'git'\|'webdav'`=`'none'` | |
| | `sync.path` / `url` | string 空 | git 目录或 WebDAV 地址（凭据走 `ctx.credentials`，不落配置文件） |
| | `sync.intervalMinutes` | int=60 | |
| | `sync.conflictPolicy` | `'version-first'\|'first-writer'`=`'version-first'` | |
| | `sync.snapshotKeep` | int=10 | 回滚快照保留数 |
| 遥测 | `telemetry` | 常量 `'off'`（不可配 true） | 无遥测，硬约束 |

---

## 6. 冲突点与决策建议

| # | 冲突/约束 | 事实依据 | 决策建议 | 影响 |
|---|---|---|---|---|
| D1 | 空闲态无法走审批 API | `approval.request` 文档：需要开着的 turn，空闲态 ask 直接 reject | 夜巡/复盘只**产提案**；呈现走「下轮首步编号队列」或 Client 面板；高危动作在 `tools/pre-execute` 里返回 `ask` | 审批链路分两条：轮内（原生审批）/轮外（队列） |
| D2 | 「模型只能写记忆和技能」却又需要模型触发技能提炼 | 安全边界 | 模型只能调 `evolve_propose*` 写 `proposal`，**不能直接写 skill 表**；落库由 applier 执行 | 所有自动沉淀都要过一次风险分级 |
| D3 | 中文 FTS5 退化 | 实测：unicode61 下整句 1 term | 索引列写 jieba 分词结果，查询同样分词；trigram 兜底子串 | 召回精度从「不可用」到可用 |
| D4 | 原生依赖风险（基座的 fsync/只读 bug 教训） | 需要 SQLite + 分词 | `node:sqlite`（内置，实测 FTS5）+ `@node-rs/jieba`（N-API 预编译，实测加载）；失败降级 bigram | 零 node-gyp 依赖 |
| D5 | `agnes-2.5-flash` 在 `llm-pi-ai` 里没声明 `contextWindow`，`agnes-3.0-flash` 根本没声明 | 读 profile `cordis.patch.yml` 第 144–160 行 | **I0 前先补 providers patch**（两行 models），否则 `resolveModelInfo` 无上下文信息、「长上下文」只是口号；上线前用真实长文测一次上限 | 精读层能否成立的前提 |
| D6 | aux 限流/下线 | 免费档常态；`agnes-2.5-flash` 于 2026-11-30 下线 | 频控 10 RPM + 退避 + 超时；限流/失败**一律**退回确定性 RRF 或挂起提案（`auxFallback: deterministic`），不拿另一个免费模型当回退 | 主流程永不因 aux 失败而卡住 |
| D7 | 注入破坏 prompt cache | 前缀一变全量失效 | 注入段按 project 分桶、条目按 `id` 稳定排序、内容 hash 变才刷新；预算内不重排 | 省 token 的前提 |
| D8 | provider 注册在哪个层 | `skills` 契约：按调用上下文 scope 分层，全局挂载对所有 scope 可见 | 项目隔离在 `list(options.cwd)` 内部做，不依赖 isolate | 不会跨项目污染 |
| D9 | 同层技能重名会 throw | 契约明确 | 创建前 `skills.list()` 查重；重名 → 提案改名而非覆盖 | 不会把别人技能打挂 |
| D10 | serial 钩子会拖慢关轮 | `agent/turn-stopping` 是 serial | 只入队 + 50ms 硬超时，任何模型调用都不在此执行 | 交互不变慢 |
| D11 | 不改写工具结果也能记账，为什么压？ | 压缩改变模型可见内容 | 默认 `compressToolOutputs=false`；开启后只压超长、非错误、非 diff/patch，且账本保留原始 hash | 默认零侵入 |
| D12 | 物理删除 vs 软删除 | 需求：默认归档 | 软删用 `archived`/`tombstone`；真删走 `physical_delete` 提案 + 高审批 + 面板 `DELETE` 二次确认，无备份；模型只能提提案，不能自己批准 | 默认可恢复，显式真删不可恢复 |
| D13 | 同步 SQLite 二进制会跨设备损坏 | WAL 不适合直接同步 | 同步的是**导出物**（JSONL + skills/*.md + config.json），冲突在行级比对，回滚用快照 | 可回滚、可读 diff |
| D14 | 与已装记忆类插件共存（dsh-myu 等） | 本 profile 已有多个注入型插件 | 表名/工具名/技能 provider 名全部 `evolve` 前缀；注入段 ≤1200 字符、单段；`evolve_status` 报「本插件注入字符数」 | 避免重复注入挤爆预算 |
| D15 | 会话日志不能加新事件类型 | `practices`：未知 type 会导致 Session 无法重开 | 业务数据全在 SQLite；会话侧只读 `session/event` | 不污染会话格式 |
| D16 | 夜巡在空闲跑也占 CPU/磁盘 | 用户机器 16GB / 8GB 显存，还要跑别的 | `idleMinutes` + `quietHours` + 分批 + `setImmediate` 让出 + 预算上限 | 不干扰前台 |
| D17 | Client 面板需要构建链（esbuild/tsc） | 参考 media-studio 有 build 脚本 | **I9 才引入 Client**；I0–I8 只用 Host（工具 + 原生审批），风险后置 | 最小闭环不需要前端 |
| D18 | 许可证 | 见第 9 节 | 全部 MIT/Apache-2.0，且**不复制代码**；若日后要读代码实现，先记 commit SHA + 许可证 | 合规 |

---

## 7. 增量顺序（依赖驱动，非阶段编号）

每个增量独立可编译、可测试，**测试不过不进下一个**。

| 增量 | 内容 | 完成判据（Gate） |
|---|---|---|
| **I0** 骨架与地勘 | bundle 骨架（package.json/patch/locale/icon/Config）、DB 迁移器、`evolve_status` 工具、jieba 封装 + 降级、`dataDir` 可写探测、补 `agnes` 模型声明 patch | `evolve_status` 在真实会话里返回 schema_version、tokenizer、aux 可用性、dataDir 可写；迁移幂等（连续两次启动 schema 不变） |
| **I1** 记忆最小闭环 | memory 仓储 + FTS/bigram 索引 + 召回(RRF) + 预算注入 + 项目隔离 + 软删除 + 反膨胀去重 + `evolve_remember/evolve_recall` | 单测：召回排序、预算三档降级、去重、软删除不召回、跨项目不串；冷重启后记忆仍在（≥20 项单测） |
| **I2** 技能库与热挂载 | skill/skill_version 仓储、provider、版本切指针、回滚、pin、`evolve_skill_save/rollback/list` | 单测：版本回滚、pin 保护、重名拒绝；集成：保存后 `skills.list()` 立刻可见 |
| **I3** 审批门禁 + 最小闭环达成 | proposal/approval/audit、风险分级、威胁扫描、applier、`evolve_propose/evolve_review/evolve_apply/evolve_rollback` | 场景：模型提案 → 中危排队 → 用户批准 → 应用 → 回滚成功；高危无确认必须拒绝；审计两条链完整 |
| **I4** Token 账本 | ledger 写入（usage + 工具输出原本/实际）、压缩器（默认关） | 单测：usage 落账、压缩后字符数记账、压缩不作用于 error/diff |
| **I5** auxModel 精读 | `llm.stream` 封装、频控退避超时、RRF 降级、精读结果缓存 | 集成：mock LLM 返回排序；429 触发退避并降级；超时降级且记账 |
| **I6** 复盘 | 会话折叠器、每 N 轮入队、会话结束复盘、重复需求/重复错误触发 | 集成：构造 8 轮会话产出提案；同错误 3 次产出复盘引导；证据缺失的提案被丢弃 |
| **I7** 夜巡维护 | 去重合并、衰减、冲突标记、图谱建链、技能体检 → 重写提案（版本化） | 集成：夜巡在 mock 时钟下跑完一批；冲突生成 contradicts 边不覆写；重写产生新版本可回滚 |
| **I8** 同步 | 导出/导入 JSONL + skills 镜像、git/webdav 后端(可选)、冲突检测与回滚快照 | 场景：制造版本分叉 → 冲突行 → 选远端 → 回滚到快照成功 |
| **I9** 交互面板（可选） | Client half：编号队列、键盘操作、设置页、DETAIL.md/图标 | 面板可见、数字键批准/拒绝、与 Host 门禁一致（面板不绕过 Host） |

**最小闭环 = I0–I3**（跨会话记忆 + 技能持久化 + 审批回滚）。

---

## 8. 测试矩阵（对齐验收门槛）

| 验收门槛 | 类型 | 落点 |
|---|---|---|
| 跨会话加载 / 项目隔离 / 审批门禁 / 反膨胀 / 软删除 / 版本回滚 / Token 账本 | 单元 | `test/unit/*`（目标 ≥97 项，与 dsh-memory-plus 量级对齐） |
| auxModel 精读与限流降级 / 会话复盘 / 技能提炼 / 技能体检 / 同步冲突 | 集成 | `test/integration/*`（mock `llm.stream`，无真实网络） |
| 重复任务长出技能 / 重复错误触发复盘 / 过时技能归档 / pin 不被删 / 跨项目不污染 / 多设备同步回滚 | 场景 | `test/scenario/*`（临时 dataDir + 真实 SQLite + 假会话事件序列） |
| 安全边界（模型只能写记忆技能 / 默认归档 / 高危人工 / 无遥测） | 单测+场景 | `test/unit/guard.test.js`、`test/scenario/control-plane.test.js` |
| 冷重启验证 | 集成 | 关闭库→重开→断言行数/索引/版本指针/审计一致 |

另外每条增量都跑：`node --test`、`node --check` 全文件、`evolve_status` 冒烟。

---

## 9. 许可证与版本锚点

| 参考仓库 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| `dsh-evolve`（npm） | 0.0.1 | MIT | 机制参考（FTS5/BM25、热挂载、分级审批、生命周期、回滚） |
| `dsh-memory`（npm） | 0.1.0 | MIT | 动态预算/装箱注入思路 |
| `dsh-augment`（GitHub `Ebony-Vinyl/dsh-augment`） | 未发布 npm | MIT | Token 账本、工具输出压缩 |
| `dsh-self-evolve`（npm） | 0.1.0 | MIT | 会话结束复盘 |
| `dsh-skill-evolve`（npm） | 0.1.0 | MIT | 成功会话技能提炼 |
| `dsh-memory-plus`（GitHub `wyh7v7hykp-netizen/dsh-memory-plus`） | 未发布 npm | Apache-2.0 | skill_delete、用户层、测试深度 |
| `dsh-continual-harness`（npm） | 0.3.3 | MIT | plan→validate→apply→rollback 闭环 |
| `dsh-living-memory`（npm） | 0.2.10 | MIT | 夜巡去重/衰减/冲突标记/图谱 |
| `dsh-enter-using`（npm） | 0.1.0 | MIT | 键盘友好审批 |
| `dsh-sync`（npm） | 0.1.3 | MIT | 私有 Git 同步 |
| `dsh-backup-sync`（npm） | 0.2.0 | MIT | WebDAV 同步 |

**结论与做法**：
1. 全部允许修改与再分发（MIT / Apache-2.0），但本项目**一行代码都不复制**，只借鉴机制 → 不构成衍生作品。
2. 版本锚点写进 `docs/REFERENCES.md`（包名 + 版本 + 来源 URL + 抓取日期 2026-11-27），避免同名衍生项目混淆。
3. 若以后确需阅读某仓库源码（例如想复用其分词策略），先记录该仓库 commit SHA 与 LICENSE 快照再读；Apache-2.0 的仓库还需保留 NOTICE。
4. 本项目自身 `license: MIT`，`engines.dsh: ">=0.2.1-rc.2 <0.5.0"`（DSH 0.2.2-rc.5 与 0.4.0-rc.2 真机验证），`@deepseek-ai/schemastery ~3.18.4`（与 profile 内 3.18.5 兼容）。

---

## 10. 需要你确认的 6 个决策点
| # | 决策 | 我的建议 | 备选 |
|---|---|---|---|
| Q1 | 存储引擎 | `node:sqlite`（已实测 FTS5），不引 better-sqlite3 | 若你要求可换 better-sqlite3（要原生编译） |
| Q2 | 精读模型 | `auxModel.mode: 'agnes'`（直连 Agnes，`auxFallback: deterministic` + `auxRateLimitRpm: 10`；host 模式仍走 `llm.stream`，不需 providers 声明） | 精读默认关（只做 0-token 召回） |
| Q3 | 审批默认档 | `lowRiskAuto=false`（低风险也留痕，只是批量一键批） | 低风险全自动 |
| Q4 | 工具输出压缩默认 | 关（零侵入），需要时开 | 默认开（省 token 但改模型可见内容） |
| Q5 | 同步 | 默认关，后端先只做 `git`（本地私有仓库），WebDAV 留后 | 现在就两条都做 |
| Q6 | Client 面板 | 放到 I9，最小闭环只用 Host 工具 + 宿主原生审批 | 现在就做面板（需 esbuild 构建链） |

确认后我按 **I0 → I1 → I2 → I3**（最小闭环）顺序开工，每个增量交付「变更清单 / 测试结果 / 已知风险 / 下一步」。

> 上述 6 项已按建议默认值实现（I0–I4 完成），实际结果见第 11、12 节与 `docs/DELIVERY.md`。

---

## 11. 独立调度器（补充要求：事件钩子 + 巡检双保险）

### 11.1 为什么不能只靠钩子

`agent/disposed`（会话结束）与空闲事件都是「有事件才触发」。进程崩溃、会话被直接归档、用户长时间挂着不结束，都会让复盘永远不发生。调度器是兜底通道，两者互不依赖。

### 11.2 结构

```
事件钩子（快）                     调度器（稳）
agent/disposed ──┐               每 interval 分钟 tick
session/event    ├─→ reflect_session ─┐   ├─ scanBacklog()：扫描积压 → 入队
turn/end 记账    ┘                    │   ├─ claimTasks()：条件更新防重入
                                      ├─→ proposal / memory / skill
                        skill_candidate、memory_maintenance、skill_audit ─┘
```

| 表 | 作用 |
|---|---|
| `reflect_log` | 每个会话的 `turns` 与 `reflected_turns` 游标；`turns > reflected_turns` 即「未复盘」 |
| `scheduler_task` | 持久队列：`kind/target/payload_json/status/priority/heavy/attempts/max_attempts/dedupe_key(UNIQUE)/not_before` |
| `scheduler_run` | 每次 tick 的明细：扫描/入队/认领/完成/挂起/失败/降级/是否 misfire |

### 11.3 幂等与防重入

- `dedupe_key` 唯一：`reflect:<session>:<turns>`、`skill:<project>:<signalKey>`、`memory:<project>:<day>`、`skill_audit:<day>`；扫描重复执行不会新增行。
- 认领用 `UPDATE … SET status='running' WHERE id=? AND status='pending'`，受影响行数为 1 才算认领成功 → 并发 tick 不会双跑。
- 复盘把 `reflected_turns` 推到当前 `turns`，同一回合再扫也不会重复出提案。
- 提案层再兜一次：`hasOpenProposal()` 对同 name / 同主 id 的 pending/applied 提案跳过。

### 11.4 降级与错峰

| 情形 | 行为 |
|---|---|
| 限流 / 超时 | 任务退回 `pending`，`not_before = now + max(60s, retryAfter)`，指数退避到 `max_attempts` 才 `failed` |
| 其他异常 | 退避 60s×2^(n-1)，同样到上限才失败 |
| 白天 | 重任务（skills 体检/记忆维护/技能草案）入队但 `not_before` 推到下一个 `night_window` 起点；轻量复盘照跑 |
| 资源紧张 (`pressure>0`) | 有效间隔 = `interval × (1 + 2·pressure)` |
| 手动 `run` | `forced=true`，忽略窗口与间隔，重任务立即执行 |
| 暂停 | `kv['scheduler.paused']=1`，持久，重启后仍暂停 |

### 11.5 配置（按补充要求命名）

| 键 | 默认 | 说明 |
|---|---|---|
| `scheduler.enabled` | `true` | 总开关 |
| `scheduler.interval_minutes` | `45` | 巡检间隔（最小 5） |
| `scheduler.idle_only` | `false` | 只在无活跃 agent 时跑 |
| `scheduler.night_window` | `[2,6]` | 低峰窗口，支持跨零点 |
| `scheduler.max_concurrency` | `1` | 单次 tick 最多认领（上限 4） |
| `scheduler.misfire_grace_minutes` | `10` | 超过「间隔+宽限」记为 misfire 并补跑 |

所有触发都写 `audit(action='scheduler.trigger')`，`meta` 带 reason（tick/manual）、scope（idle/busy/pressure）、claimed/done/deferred/failed、allowHeavy、degraded。

### 11.6 验收对照

| 要求 | 测试 |
|---|---|
| 无新事件也能触发积压复盘 | `scheduler: backlog scan finds unreviewed sessions…` |
| 重复巡检不产生重复提案 | 同上（二次扫描行数不变）+ `reflect: repeated demand …`（open-proposal 去重） |
| 冷启动后队列恢复 | `scheduler: the queue survives a cold restart`（真实文件库 + 关闭重开） |
| 限流时挂起、主流程不受影响 | `scheduler: rate limiting suspends the task…` |
| 手动暂停后不再自动触发 | `scheduler: not due, paused and disabled states…`、`plugin: pause stops the scheduler…` |
| 调度器调用复用频控/退避/超时/降级 | `ratelimit: *`（4 项）+ 调度器降级分支 |

---

## 12. 实现状态（截至 2026-11-27）

| 能力 | 状态 | 证据 |
|---|---|---|
| C1–C7 记忆闭环（写入/召回/注入/隔离/反膨胀/软删除/检索工具） | 完成 | 单元 + 集成 + 场景；运行实例 `evolve_remember`→`evolve_recall` |
| C10–C14 技能沉淀/热挂载/版本回滚/pin/分级审批 | 完成 | 单元 + 集成 + 场景；运行实例批准后技能目录立刻出现该技能 |
| C15–C16 威胁扫描 / 审计 | 完成 | 单元 `guard:*`、`gate:*`；实时库审计行 |
| C17–C18 账本 / 压缩 | 完成 | 单测 + 集成 `post-execute`（只压超长非错误、跳过 read/diff/evolve_*） |
| C19–C20 复盘 / 重复错误 | 完成 | `reflect:*`、`turn-stopping` 每 N 轮入队、场景「重复错误→坑」 |
| C21–C23 夜巡 / 冲突标记 / 技能体检 | 完成（确定性版）；图谱仅 contradict/merge 两类边 | 调度器任务 + 场景「过时技能归档」 |
| C8–C9 精读与限流降级 | 完成 | `aux.test.js` 11 项 + 集成 deep 召回；**真实 `agnes-3.0-flash` 调用通过**（输出 `mem_beta\t0.95\t…`，解析成功，917ms） |
| C24 同步 | 完成（`dir` 目录后端 + 相同文件的 git 工作树；不执行 git、不联网） | `sync.test.js` 11 项 + 场景双设备冲突/择边/回滚 |
| C25 审批交互 | 完成：宿主原生审批（高危，开轮内）+ `/evolve` 编号命令 + 客户端 dock 快捷按钮（只填草稿，不做第二套裁决） | `command.test.js` 6 + `client.test.js` 4 + 集成 2 |
| C26 健康自检 | 完成 | `evolve_status` 含 dataDir/tokenizer/sync/aux |

**10 RPM 实测（补充要求）**：真实 provider 连打 12 次，第 10 次返回 `429`，与前 9 次 200 —— 与 `auxRateLimitRpm: 10` 设计一致；本地令牌桶在 burst 用尽后按 6s 间隔放行，第 4 次调用 `waitMs=6000`。限流时 `evolve_recall` 返回 `mode='rrf'` 且仍有候选，主流程不阻塞；回退路径不含任何第二模型。

测试总量：**182 项全通过**（unit 148 + integration 27 + scenario 7）。另外在**真实 Electron 宿主运行时**（Node 24.21 / SQLite 3.53.4 / jieba 原生词典）对**安装后的 profile 软链接产物**跑了一遍完整链路：init → remember → recall → skill_save → approve → skill catalog → skill content → status → scheduler，全部通过（`spike/verify-installed-host.mjs`）。`src/` 与 `index.js` 全文 grep 无 `fetch`/`http(s)://`/`node:https`/`net.connect`，即「无遥测、无外呼」可机械验证。
