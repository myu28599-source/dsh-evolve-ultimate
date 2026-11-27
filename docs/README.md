> **语言：** [README](../README.md) · [English](../README.en.md)

# docs/ 目录索引

> 按主题归域。新文档先归域、后登记到本页对应清单；跨主题的横切件留 `docs/` 顶层。改配置语义前须核对引用面（`README.md` / `DETAIL.md` / `ARCHITECTURE.md` / `cordis.patch.yml`）。

## 目录结构

```
docs/
├── README.md           ← 本页：全局索引与归域规则
├── PANEL.md            ← 设置页使用说明：六区块 / 会话 chips / 常见场景 / 报错处理
├── EFFICACY.md         ← 实效实测：召回命中率 / 注入预算 / 自动沉淀 / 回滚 / 生产库证据（脱敏）
├── ARCHITECTURE.md     ← 设计真源：能力矩阵 / 数据模型 / 事件钩子 / 配置全表 / 降级 / 实现状态
├── DETAIL.md           ← 面向宿主 Plugin Manager 的插件详情与使用说明
├── DELIVERY.md         ← 增量交付记录（变更清单 / 测试结果 / 已知风险）
└── images/             ← 按源码重绘的示意图（数据均为示例假数据）

spike/                  ← 验证与调试脚本（不随插件包分发）
test/                   ← unit / integration / scenario 三层测试
```

## 设计真源

| 文档 | 内容 |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | 运行时形态、21 个 `src/*.js` 模块映射、SQLite DDL、事件钩子清单、配置项全表、失败降级矩阵、增量顺序、实现状态 |
| [DELIVERY.md](DELIVERY.md) | 各增量交付记录：**当前累计 182 项测试**（unit 148 + integration 27 + scenario 7）；文中的 106 / 146 / 158 / 163 / 172 是各增量当时的读数，属历史记录 |

## 面向使用者

| 文档 | 内容 |
|---|---|
| [PANEL.md](PANEL.md) | **设置页怎么用**：三个入口、六区块逐块说明、会话 chips、五个常见场景、离线/报错处理 |
| [EFFICACY.md](EFFICACY.md) | **实效实测**：不用测试桩直驱真实引擎——改述查询 12/12 top1、注入预算验证、自动沉淀/回滚全链路、生产库只读证据（脱敏） |
| [DETAIL.md](DETAIL.md) | 插件详情页文案：它做什么、五步使用、四条审批入口、已知限制、隐私 |
| [README](../README.md) | 产品主页：升级须知、三条命令上手、五条承诺、工具面、面板、权限、文档地图 |
| [README.en.md](../README.en.md) | English mirror（精简版） |

## 验证脚本（`spike/`）

> 这些是人工调试脚本，**不在 `package.json` 的 `files` 里**，运行时不会加载。`probe-aux-live.mjs` 会从环境变量读 key 并访问可选模型 provider——判断插件本体「无外呼」请 grep `src/` 与 `index.js`。

| 脚本 | 用途 |
|---|---|
| `verify-installed-host.mjs` | 真实 Electron 宿主 + 安装产物链路：init → remember → recall → skill_save → approve → catalog → content → status → scheduler |
| `efficacy-test.mjs` | 实效实测脚本：真实引擎召回/注入/自动沉淀/回滚 + 生产库只读核验（[EFFICACY.md](../docs/EFFICACY.md) 的可复现脚本） |
| `import-smoke.mjs` | 所有模块可导入性冒烟（`npm run check`） |
| `inspect-live.mjs` / `probe-aux-live.mjs` | 真机库体检 / 可选精读模型的真实 provider 探针 |
| `debug-*.mjs` / `probe-sqlite.js` / `probe-asar-config.js` | 提案、同步、SQLite FTS5、宿主配置的一次性探针 |

## 归域规则（新文档放哪）

1. **设计 / 架构 / 数据模型 / 配置语义** → `ARCHITECTURE.md`，改完必须同步 README 的配置表与 `test/unit/config.test.js`。
2. **面向使用者的说明 / 限制 / 隐私口径** → `DETAIL.md` 与根目录 README；**界面操作步骤** → `PANEL.md`；英文镜像同步更新。
2a. **示意图** → `images/`，按源码控件重绘，数据一律用假数据、路径用占位符，不放真机截图（避免本机路径与真实记忆外泄）。
3. **增量施工记录** → `DELIVERY.md` 追加一节，保留当时的测试读数，不回改历史数字。
4. **验证脚本** → `spike/`，并在本页登记表用途；不要把一次性脚本塞进 `src/`。
5. 入域后在本页对应清单登记一行；跨主题的横切件留 `docs/` 顶层，移动前必须核对引用面并全量重写链接。
