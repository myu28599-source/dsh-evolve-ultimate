> **语言：** [README](../README.md) · [English](../README.en.md) · 本页实测数据均来自作者真机，路径与项目名已脱敏为占位符。

# EFFICACY — 「这插件到底有没有用」实效实测

> 2026-11-27 实测。**不用测试桩**：直接驱动真实引擎路径——`remember()` 写入、`recall()` 召回（模型工具 `evolve_recall` 调的就是它）、`buildInjection()` 组装系统提示、信号 + 反思链路、`createProposal / approve / rollback` 审批链路。另将**真实生产库**只读拷贝核验实际使用痕迹。

**一句话结论：核心承诺逐条兑现，未发现夸大部分。** 两个要实事求是的小边界写在[第 5 节](#5-实事求是的边界)。

---

## 1. 结果总表

| 承诺 | 实测方法 | 结果 | 判定 |
|---|---|---|---|
| 记了能找回来 | 20 条真实风格语料 + 12 条**改述式**查询 | **12/12 全部 top1**；朴素子串基线 **0/12** | ✅ |
| 记忆真的注入系统提示 | `buildInjection` 真实组装 | 568 字符（上限 2400）、pinned 强制保留、块头 `## Project memory (evolve)` 在文本里 | ✅ |
| 冷启动也有东西 | 空 query（会话开始） | fallback 按热度注入 6 条 / 650 字符，不超限 | ✅ |
| 自动沉淀 | 同一错误样本 ×3 → 反思 | 自动立案 → 低危自动应用 → 下一轮注入出现「重复错误：…」 | ✅ |
| 重复需求变技能 | 同一 demand ×3 → 反思 | `skill_create` 中危提案 → 人工批准 → 技能 v1 可见 | ✅ |
| 审批闸门 | 关闭 `lowRiskAuto` 再提案 | 提案挂起等审批；拒绝后活跃池一条不多 | ✅ |
| 可回滚 | 应用一条写入后 `rollbackProposal` | 记忆转 `tombstone`（软删可恢复），活跃池恢复，不再注入 | ✅ |
| 真实使用中在干活 | 只读拷贝生产库 | 见[第 3 节](#3-真实生产库证据只读) | ✅ |

附带发现：36 条种子语料中 16 条近重复被 `remember()` 自动合并（最终入库 23 条）——**自动去重是真的**。

## 2. 召回细节

12 条查询全部是改述而非照抄原文，`recall()`（FTS BM25 + bigram 双通道 + RRF 融合）全部 rank 1：

| 查询（改述） | 期望记忆 | 排名 |
|---|---|---|
| node_modules 目录里新建的文件宿主为什么看不到 | junction 副本不传播新建文件 | 1 |
| pnpm 安装时报 IGNORED_BUILDS 怎么解决 | allowBuilds 占位值报错 | 1 |
| patch 里只写一个 id 没有挂载服务 | 裸 `- id` 只是 override | 1 |
| 打包 HAP 阶段提示找不到 java | PATH 缺 `jbr\bin` 报 ENOENT | 1 |
| 想把模拟器镜像挪到别的盘 | 镜像路径写死 C 盘 | 1 |
| 计划任务启动程序失败路径带空格 | schtasks 拆参数问题 | 1 |
| 出图之前要先启动什么服务 | 先起 8188 端口服务 | 1 |
| 显存不够跑 SDXL 直接崩了 | 8GB 显存开低显存模式 | 1 |
| 组件里读到的状态总是上一次的 | React setState 闭包旧值 | 1 |
| 列表想按容器宽度自动换行列 | grid `auto-fit minmax` | 1 |
| 跨域接口登录态丢了 | fetch `credentials: include` | 1 |
| socket 断线后重连把服务打挂了 | WebSocket 指数退避 | 1 |

朴素基线（query 原文子串匹配 title+body）**12 条全部 0 命中**——对换说法的查询，双通道召回确实有增益。

## 3. 真实生产库证据（只读）

生产库位置：`%USERPROFILE%\.dsh-evolve-ultimate\evolve.db`（`dataDir` 未配置时落到用户主目录默认值）。核验当天，WAL 文件的修改时间就是核验前几分钟——插件在真实使用中持续写入。

| 表 | 行数 | 说明 |
|---|---|---|
| project | 3 | 项目 A / 项目 B / 项目 C（已脱敏） |
| memory | 6（active 4 / archived 2） | 真实会话沉淀 |
| memory_rev | 8 | 版本影子在记 |
| skill / skill_version | 1 / 1 | 一条真实技能 v1 |
| proposal | 6 | archive×2 applied、memory_write×2、skill_create×1 applied、**memory_update×1 rolled_back（真的用过回滚）** |
| audit | 30 | 最新一条在核验当天 12:37（本地时间） |
| token_ledger | 480 | token 账本在记 |
| demand_signal / reflect_log / scheduler_run | 8 / 3 / 7 | 信号、反思、调度都在跑 |

用真实库 + 真实配置做注入验证：

- **冷启动**：活跃最多的项目注入 4 条 / 1401 字符（≤2400 上限），全部为真实踩坑记忆（PowerShell 管道写坏 UTF-8 中文、Windows 保留设备名导致 `open()` 失败等）；
- **带 query**：2 条 / 748 字符。

注入的不是演示数据，是真实会话里沉淀的内容。

## 4. 自动沉淀与回滚链路实测

| 场景 | 链路 | 观测 |
|---|---|---|
| 错误 ×3 | `bumpSignal` ×3 → `noteTurn` → `reflectSession` | 生成 `memory_write` 提案，低危 + `lowRiskAuto` 直接应用；下一次 `buildInjection` 文本含「重复错误：…」 |
| 需求 ×3 | 同上，kind=`demand` | 生成 `skill_create` 中危提案 → 人工批准 → `listSkills` 可见 v1 |
| 回滚 | `rollbackProposal` | 记忆转 `tombstone`，活跃池条数恢复，注入文本不再包含 |
| 拒绝 | 关闭 `lowRiskAuto` 后 `createProposal` → `rejectProposal` | 提案挂起等待审批；拒绝后活跃池不变 |

## 5. 实事求是的边界

不是吹牛，但以下几点要说清：

1. **top1 12/12 是 23 条小语料上的成绩**。几千条语料、跨项目干扰变多后命中率会变化，本次未测大规模。
2. **deep 重排未测**：`evolve_recall deep=true` 依赖可选辅助模型，本次只测确定性 RRF 通道；文档写明 deep 不可用时自动降级。
3. **jieba 通道未单独测**：测试引擎禁用 jieba 走 bigram；生产配置 `tokenizer: jieba`，加载失败自动降级（有 degraded 标志）。
4. **反思层是规则式**：重复错误→pitfall、重复需求→技能草案，均为确定性规则，不是模型提炼；质量上限取决于规则。
5. **模型会不会主动调 `evolve_recall` 未测**（取决于模型行为）。但注入不依赖模型主动性——记忆块直接进系统提示，确定性生效。

## 6. 复现

```bash
# spike/efficacy-test.mjs 用法：
node spike/efficacy-test.mjs <插件源码目录> <输出json> [生产库目录]

# 例（生产库目录缺省时取 %USERPROFILE%\.dsh-evolve-ultimate）：
node spike/efficacy-test.mjs . /tmp/efficacy-results.json
```

脚本 `spike/efficacy-test.mjs` 属调试工具，不随插件包分发（不在 `package.json` 的 `files` 里）。

## 7. 最终判定

| 问题 | 答案 |
|---|---|
| 记忆存了找不回？ | 12/12 改述查询 top1，找得回 |
| 注入是摆设？ | 真实库数据被组进系统提示块，预算内，pinned 强制保留 |
| 「自进化」是营销词？ | 错误 ×3 自动变 pitfall、需求 ×3 自动出技能草案，全链路真实发生 |
| 想反悔怎么办？ | 拒绝不动库；回滚转 tombstone 池子恢复；生产库里有一次真实 rolled_back 记录 |
| 有没有吹牛？ | 未发现。保留意见见第 5 节 |
