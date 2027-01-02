> **Language:** [中文](README.md) · English

<div align="center">

<img src="icon.svg" width="96" alt="dsh-evolve-ultimate" />

# dsh-evolve-ultimate 🧬

### Give your Agent a memory of the road it walked — and skills it grew itself

![DSH](https://img.shields.io/badge/DSH-0.4.0--rc.2%20verified-4E9BF1) ![Tests](https://img.shields.io/badge/tests-245%20pass-brightgreen) ![Node](https://img.shields.io/badge/node-%3E%3D24.9-brightgreen) ![License](https://img.shields.io/badge/license-MIT-yellow.svg) ![Telemetry](https://img.shields.io/badge/telemetry-none-blue)

**Persistent memory · Trajectory-driven skills · Tiered approval · Full audit · Instant rollback (v2.4.0)**

> **Current version `2.4.0`** · compatible with `>= 0.2.1-rc.2 < 0.5.0` (verified on DSH `0.2.2-rc.5` and `0.4.0-rc.2`). Includes v2.1.0 (host-theme settings, 3 aux model modes, mobile layout, draggable dock ball), v2.2.0 (3-tab UI, one-click autonomy bar, archived memory single/batch purge, autonomous preference evolution within lean injection budget, hot-reload HTTP 404 fix, collapsible DSH native skills), and v2.3.0 (DSH 0.4.x compatibility, skill delete button on the skills card via high-risk proposal with audit and rollback, recommended terminal-command install, approval tiering and quality gates, project-scoped memory ops, popup-only approval dock, aux fail-safe fallback, lifecycle preference/pinned protection, exact proposal dedupe), v2.4.0 (injection budget fix: when the budget is tight, keep whole memories and drop low-priority entries whole instead of shredding every body into fragments; injection budget 1200→3000 chars, hard cap 2400→6000; the injection prompt is now a direct instruction to follow the memory instead of a "verify first" hint; preference body cap 80→400 chars).
> **Agnes direct by default.** Distillation and rerank samples go to `https://apihub.agnes-ai.com/v1` (model `agnes-3.0-flash`) once you enter an Agnes API key in the settings page; with no key configured nothing is sent anywhere and reranking falls back to deterministic RRF. Switch to host mode (`auxModel.mode: 'host'`) for zero outbound (the host's current main model), or to custom mode for an endpoint of your own — these are the only outbound paths (`src/aux-openai.js`).
> **247-test suite**: 247 pass / 0 fail (1 optional `@node-rs/jieba` test skipped when jieba is absent).

📖 **[Full design note](docs/ARCHITECTURE.md)** — data model, event hooks, configuration table, degradation matrix and implementation status.
🧪 **[Efficacy test](docs/EFFICACY.md)** — real-engine test, no stubs: paraphrased queries 12/12 top-1, injection budget, auto-deposition/rollback end to end, production-DB evidence (sanitized).

</div>

![Closed-loop overview](docs/images/hero-banner.png)

In one sentence: dsh-evolve-ultimate is a DSH (DeepSeek Harness) plugin for DSH users who want the agent to remember facts, decisions, and lessons across sessions — and bring the relevant memories back on the first turn of a new session.

**dsh-evolve-ultimate is a working self-maintenance layer for an Agent.** It writes project facts, pitfalls and decisions into one local SQLite database, brings relevant memories back on the *first turn* of the next session, and turns repeated work into skill drafts that only take effect after you approve them. What gets stored, changed or rejected is decided by deterministic rules; every change leaves an audit row and almost everything can be rolled back. It does not train a model, and it does not call a model for retrieval.

## When to use / when not to use

- **What if DSH forgets what we agreed in the last session?** Install it: project facts, decisions, and pitfalls are written into a local SQLite database, and relevant memories are brought back on the first turn of the next session.
- **Can repeated work become reusable skills?** Yes — repeated work is counted and distilled into skill drafts that only take effect after you approve them; high-risk actions always require explicit approval.
- **Do not use when:** you want cloud-synced memory (the default is local-only storage with no telemetry), or you want fully automatic skill changes with no approval.

> **Where do I start?** Open **Settings → Evolve** (or the bundle detail page) — the approval queue, skill versions, memory archive, parameter form and command sheet all live on one panel.

## ⚠️ Upgrade note: the default data directory is not inside your profile

`resolveDataDir()` uses `${env.DSH_PROFILE_DIR ?? home}/.dsh-evolve-ultimate`. The DSH host process does **not** set `DSH_PROFILE_DIR` (verified locally), so data lands in `~/.dsh-evolve-ultimate` by default, not in the profile directory.

| What you want | What to do |
|---|---|
| Keep the default | Nothing — data stays under `~/.dsh-evolve-ultimate/` |
| Move the profile and take all data with it | Set `dataDir: ${DSH_HOME}/profiles/desktop/.dsh-evolve-ultimate` in `cordis.patch.yml` (`~` also works) |
| Sync between devices | `sync.enabled: true`, `sync.backend: dir`, `sync.path: <dir>`; the plugin only writes files — **no network, no git commands** |

## ⚠️ Upgrade note: every proposal needs a human by default

`approval.mode` defaults to `tiered` and `lowRiskAuto` defaults to **false** — skill drafts and memory updates/merges/archive/deletes are proposals first, never silent writes.

| Config | Behavior |
|---|---|
| `lowRiskAuto: false` (default) | Even low-risk proposals ask; medium/high use the native dialog or numbered queue |
| `lowRiskAuto: true` | Only low-risk proposals apply immediately |
| `mode: all` / `mode: none` | Ask for everything / auto-apply everything except high-risk; **high risk is always manual** |

⚠️ This does **not** mean memory cannot be written: `evolve_remember` writes a memory directly (after a threat scan) and does not enter the proposal queue. The gate covers skills and changes to existing memories.

## 📦 Installation

### Option 1: terminal command (recommended, DSH 0.4.x)

Quit DSH first, then install with the CLI bundled in DSH. `dsh plugin` writes the package into the profile's `dsh.profile.bundles` automatically — **no manual edit to `cordis.patch.yml` needed**:

```powershell
# Windows PowerShell: replace <DSH install dir> with your actual path (e.g. E:\DeepSeek harness\DSH desk)
& "<DSH install dir>\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add -w "github:myu28599-source/dsh-evolve-ultimate#v2.4.0"
```

```bash
# macOS / Linux (when dsh is on PATH)
dsh plugin --profile desktop add -w "github:myu28599-source/dsh-evolve-ultimate#v2.4.0"
```

Restart DSH and open **Settings → Evolve**. Defaults work; every key in `cordis.patch.yml` is optional. Drop `#v2.4.0` to follow `main`, or replace `--profile desktop` with another profile name. If a local proxy breaks the fetch, clear `HTTP_PROXY` / `HTTPS_PROXY` and retry.

> On DSH 0.2.x, `dsh plugin add` does not update `bundles`; use Option 2 there.

### Option 2: clone + GUI (older DSH / local development)

```bash
git clone https://github.com/myu28599-source/dsh-evolve-ultimate.git
cd dsh-evolve-ultimate
npm test        # 247-test suite; npm install only needs optional @node-rs/jieba
```

> No model credentials and no network needed for these commands. Then in DSH: **Plugins → Add plugin → select the `dsh-evolve-ultimate` directory**, restart once.

| You say | What actually happens |
|---|---|
| "Remember: our release window is Wednesday" | `evolve_remember` passes the threat scan → deduplicated write into SQLite → `memory.applied` audit row |
| "What was the interface contract we agreed on?" | The next session injects a stable memory segment on turn one, or `evolve_recall` runs BM25 + bigram RRF |
| "Deposit this as a skill" | `evolve_skill_save` raises a medium/high proposal → native dialog → immutable skill v1, pointer rollback available |
| "Undo that change" | `/evolve rollback 1` or the panel's "undo last change" → the same Host rollback function, with audit |

## 🌱 Five promises of the self-maintenance loop

| Promise | Meaning | Implementation |
|---|---|---|
| ✦ **Remember** | Project facts are not lost | `evolve_remember` deduplicates into SQLite; stable first-turn injection (1200 chars default, 2400 hard cap) |
| 🪤 **Grow** | Repeated work becomes a reusable skill | Repetition counters → skill draft → tiered approval → immutable versions |
| 🚦 **Contain** | You decide what it learns | Medium/high use native confirmation; no open session falls back to the numbered queue; physical delete is always manual |
| ↩️ **Revert** | Mistakes can be undone | Skill rollback flips a pointer; memories keep revisions; everything except physical delete is reversible |
| 🔒 **Prove** | No silent network calls or config edits | One local SQLite file; runtime sources contain no `fetch`/`http(s)`/`net.connect`; the model write surface is memory + skills only |

## ✨ Highlights

- **🧠 No amnesia** — project-scoped cross-session memory, first-turn injection, stable content that does not churn the prompt cache.
- **💸 Zero-token recall** — FTS5/BM25 + bigram inverted-index RRF, no model call; `@node-rs/jieba` is optional and degrades to bigram with a reason in `evolve_status`.
- **🪤 Trajectory-driven skills** — pairs DSH `tool/call`→`tool/result` trajectories, `sessionProjections` (`sessionStats`, `turnOutline`), `sessionQuery` backfill, and `feedback/message-put` ratings to mine error-recovery pitfalls and evidence-backed skill steps while filtering synthetic `agent.inject` notices.
- **🚦 Tiered gates** — control-plane references, prompt hijacking, credential leakage and inline remote execution are scanned before writes; high-risk changes always ask.
- **⏰ Two safety nets** — session-end reflection plus a 45-minute scheduler with a persistent, idempotent, pausable queue.
- **🖥️ One graphical panel** — Settings → Evolve handles queue, skills, memories, sync conflicts, audit logs and parameters; saving writes back to `cordis.patch.yml` and restarts once.
- **📊 Reproducible** — 247-test suite plus an end-to-end check against installed artifacts in a real Electron host (`spike/verify-installed-host.mjs`).

## 🩺 Skill audit, hard retirement and the conversation approval inbox (new in v0.4.0)

- **Unified audit** — the patrol `skill_audit` now covers self-deposited skills and DSH native skills alike, each with a 0-100 health score and reasons (low success rate, long disuse, redundant steps, cross-skill overlap `duplicate-of`; native skills also get missing-version / missing-trigger, `stale-content`, `changed-since-last-audit` and `import-diverged`). Native content hashes are snapshotted in the database, so both drift and long-term stillness are detectable.
- **Graded outcomes, proposals only** — skills still in use but with broken content get a deterministic repair draft (`skill_update`: deduped steps, backfilled trigger, no model call); strong retire signals with a low score archive the skill, everything else is demoted to `stale` watch first; pinned skills are never proposed for retirement. Native skills first get a record-only `native_skill_review` (update / retire / watch) — no file is touched at that stage.
- **Hard retirement for native skills** — once a high-risk `native_skill_retire` proposal is approved, the skill's **whole directory** is moved into `<dataDir>/quarantine/native-skills/` with a `manifest.json`: never deleted, restorable from the settings page, and the path is verified to sit inside an allowlisted native root before anything moves. Note that a DSH upgrade may reinstall the file — the audit then flags it as `resurrected`, and restore refuses to overwrite the fresh copy (`resurrected-conflict`) until you decide which one wins.
- **Conversation-page approval inbox** — no more settings-page trips: the composer dock idles as a 44px floating `E` ball (tap it for the commands) while nothing is pending, and pops open into approval cards (kind / risk / waiting time + approve/reject buttons, two-step confirm for high risk) when proposals arrive, collapsing again when the queue empties. It polls every `reminders.dockPollSeconds` (default 60), so proposals the patrol creates mid-session surface on their own; the same digest (total / overdue / escalated) is in the panel snapshot's `reminders` field.

## 🩹 A deduped proposal no longer sinks the task (fixed in v2.0.0)

Two symptoms point at the same defect: `reflect_session` tasks failing with `memory not created (near-duplicate)`, and proposals sitting at `status='approved'` with no `_applied` block in `payload_json`.

- **Dedupe is a success, not a refusal** — `applyProposal` used to throw when `remember()` reported `duplicate` / `near-duplicate`. The proposal's INSERT is committed *before* the apply transaction, so the throw only rolled back the apply: the row stayed `approved` forever (never applied, never back in the queue) and the whole `reflect_session` task failed after three attempts. A deduped write now applies as an idempotent no-op with `created=false` and `deduped`.
- **Rollback only undoes what the proposal created** — a deduped apply merely bumped the existing row's confidence and heat; tombstoning it on rollback would delete the user's own memory. Only `_applied.created === true` is reverted now; anything else lands in `report.skipped`.
- **Titles keep the whole failure** — the old title took `sample.split(':')[0]`, so `tool: FS_EDIT_NOT_FOUND` and `tool: INVALID_ARGS` both became `重复错误：tool` and read as near-duplicates of each other. That was the actual source of the dedupe. Titles now keep the error code, and both an existing memory and an open proposal retire the signal (`LIKE` metacharacters are escaped — the `_` in an error code is a wildcard).
- **Existing damage** — `spike/retire-stranded-proposals.mjs` retires stranded proposals as `rejected` with one audit row each, deleting nothing. It dry-runs by default and needs `--write`; back up `evolve.db`, `-wal` and `-shm` together and stop the plugin first.

## ⏳ Volatile memories: tagging, review and verify-first injection (new in v2.0.0)

Some memories rot: versions move on, prices change, and "the best X" is dethroned next month. v2.0.0 adds a **fully deterministic, zero-model-call** shelf-life system for them (`src/volatility.js`):

- **Tagged at write time** — the classifier combines the memory kind with content signals: `env` memories default to medium; a version number / price / superlative recommendation / model name in the text means short (review in 30 days by default); dates / URLs / temporal wording alone mean medium (90 days); internal preferences and decisions with no signal stay untagged. A `volatile` tag forces tagging, `permanent` / `stable` forces none. The verdict (tier, matched reasons, review deadline) lives in the memory's `meta_json` — no schema change.
- **Expiry becomes a proposal** — when the patrol (`memory_maintenance`) finds a tagged memory past its deadline, it files a low-risk `memory_review` proposal that surfaces in the conversation dock inbox and the settings queue. **Approving means "still valid"**: it only renews the review clock and stamps the verification time — content and status are untouched. **Rejecting means you judged it stale**: rejection just closes the proposal, so archive (or update) the memory from the settings page afterwards; an update reclassifies it and restarts the clock. Rolling back an approved review restores the pre-renewal timestamps.
- **Verify-first note on injection** — an overdue, unreviewed volatile memory that gets injected into a session carries "（⚠ 此记忆可能已过时，使用前先核对）" after its body (on the injected copy only, rendered after truncation so the budget ladder cannot cut it away). Not-yet-due tags stay silent.
- **Legacy backfill** — memories written before tagging existed are classified by the patrol based on age: an old row referencing external entities becomes due immediately and gets a review proposal, capped at 10 backfills per pass so the queue never floods.
- **Humans override** — each memory row in the settings page has a volatility toggle (short → medium → off); manual tags (`manual`) are never overwritten by automatic reclassification on update. The whole system can be switched off with `volatility.enabled` (existing tags are kept), and the cycles are tuned by `volatility.shortDays` / `volatility.mediumDays`.

## 🆕 v2.1.0: host-theme settings, three-mode aux model, mobile layout, floating-ball dock

- **Settings follow the host theme** — the panel no longer hard-codes dark: it reads `body[data-ds-dark-theme]` (watched with a MutationObserver), falls back to `prefers-color-scheme`, and defaults to dark. The light theme uses a light canvas, dark text and deeper accent colours; both token sets live in `client.js` and every style reads them.
- **Aux model in three modes** — `auxModel.mode`: `agnes` (default, free Agnes direct: `https://apihub.agnes-ai.com/v1` and `agnes-3.0-flash` are prefilled, you only enter an API key; it does not depend on Agnes being configured in the host; `https://api.agnes-ai.cn/v1` is the China alternative), `host` (the DSH host's current main model — provider/model are omitted from requests so the host resolves them), `custom` (your own OpenAI-compatible API, everything filled in by hand). The settings page shows/hides fields per mode, and the test button works in `agnes`/`custom` and is disabled in `host`. Existing configs migrate automatically: `transport=host` + `provider=agnes` → `agnes` (address filled in, an explicit address/key kept); `transport=openai` → `custom`; `transport=host` + another provider → `host`.
- **Mobile layout** — memory/skill/audit rows wrap on narrow screens, the `hits n · time` span never stacks vertically, search selects no longer overflow, and detail panels get a prominent ✕ in the top-right corner plus a full-width "收起详情" button (tapping the title row to collapse still works).
- **Floating-ball dock** — with nothing pending the composer dock is just a 44px `E` ball (no full row under the input box); tap it for the commands. When proposals arrive it pops open into approval cards with a 220ms fade/slide entrance, and returns to the ball once the queue clears. `dockEnabled=false` still hides the dock, and `reminders.enabled=false` keeps the legacy command strip.

## 🧰 Tool surface (13 `evolve_*` tools)

| Capability | Host tools |
|---|---|
| Write · recall · list · forget | `evolve_remember`, `evolve_recall` (`kind`, `includeArchived`, and `deep=true` for optional rerank), `evolve_memory_list`, `evolve_forget` |
| Skills | `evolve_skill_save`, `evolve_skill_list`, `evolve_skill_read`, `evolve_skill_rollback` |
| Proposals · review · status | `evolve_propose`, `evolve_review`, `evolve_status` |
| Scheduler · sync | `evolve_scheduler`, `evolve_sync` |

Keyboard users can type `/evolve` for the numbered queue, `/evolve 1` to approve, `/evolve reject 2` to reject, `/evolve rollback 1` to undo, `/evolve status` for a health snapshot, `/evolve recall <query>` for zero-token search, `/evolve audit [n]` for recent audit rows, `/evolve pin|unpin <id|skill>` to pin/unpin, plus `scheduler` and `sync [push|pull|rollback|resolve]` subcommands.

## 🖥️ Using the settings panel

Three entry points, one panel: **Settings → Evolve**, the bundle config area on the Plugins page, and the compact approval chips below the conversation composer.

![Six sections of the settings panel](docs/images/panel-settings.png)

*Redrawn from the real controls in `client.js`; every number, title and path in the image is sample data.*

| Section | What you see | What you can do |
|---|---|---|
| ① Overview | Four counters, tokenizer badge, data dir, scheduler state | Pause / resume scheduling, run one scan now |
| ② Approval queue | Numbered proposals with risk badges | Approve / reject; undo last applied change when empty |
| ③ Skills | Evolve versions/counters, plus a read-only group of DSH-native skills | Inspect full markdown & version history, switch/roll back to any version, pin/unpin; re-import updated SKILL.md |
| ④ Memories | Heat-sorted rows with search, kind & status filters (including archived) | Expand full body/tags, pin/unpin, archive/restore, or type `DELETE` for a permanent purge |
| ⑤ Sync & Audit | Sync status, open conflicts, and recent 25 audit rows | Trigger `push` / `pull` / `sync-rollback`, resolve conflicts (`keep-local` / `keep-remote`), expand audit log |
| ⑥ Settings | 19 switches / numbers / selects | Save → write back to `cordis.patch.yml` → one plugin restart |
| ⑦ Help | Slash commands and `evolve_*` tools | Copy into the composer to use the keyboard path |

**DSH-native skills are read-only**: the panel scans `%DSH_HOME%/skills`, the profile's `.dsh/skills` and `nativeSkills.paths`, parsing `SKILL.md` frontmatter for name/version/source path. No network, no git, no writes into DSH's skill store. After you update a SKILL.md, re-import it to create a new Evolve version you can diff and roll back.

The panel uses a **dark control-room palette**: gradient numbered circles, translucent blue-bordered cards, cyan/violet accents and risk-tone badges. Its colours are self-contained and do not follow the host's light/dark theme.

The composer chips **only fill the draft box** — they never send or approve on your behalf.

![Approval chips](docs/images/panel-dock.png)

**Don't want that row?** Turn off 「会话审批按钮」 (`composer.dockEnabled`, on by default) in ⑥ Settings and save — the whole dock disappears. Approval still works through commands and the panel.

| Route | Purpose |
|---|---|
| `GET /_dsh/evolve-ultimate/state` | One full snapshot: memories, skills (with versions), queue, projects, tokenizer, data dir, ledger, scheduler, sync (with conflicts), recent audit |
| `POST /_dsh/evolve-ultimate/action` | Approve / reject / rollback / scheduler / memory search, pin & restore / skill inspect & pin / sync & conflict resolution |
| `POST /_dsh/evolve-ultimate/config` | Write one config row through the config editor via `cordis.patch.yml` |

The panel, native dialog and slash commands all call the same Host decision functions.

## 📚 Documentation map

| Go to | For |
|---|---|
| [docs/ index](docs/README.md) | Document domains and every entry point |
| **[PANEL](docs/PANEL.md)** | **Settings page walkthrough: six sections, composer chips, five scenarios, error handling** |
| **[EFFICACY](docs/EFFICACY.md)** | **Efficacy test: recall 12/12 top-1, injection budget, auto-deposition, rollback, production-DB evidence (sanitized)** |
| [ARCHITECTURE](docs/ARCHITECTURE.md) | Capability matrix, DDL, hooks, full config list, degradation matrix, implementation status |
| [DETAIL](docs/DETAIL.md) | Plugin Manager detail copy, usage and known limits |
| [DELIVERY](docs/DELIVERY.md) | Incremental delivery notes: changes, tests, risks |
| [Releases](https://github.com/myu28599-source/dsh-evolve-ultimate/releases) | Version history |

## License

MIT © 2026 · `dsh-evolve-ultimate`. DeepSeek Harness is an open-source project of DeepSeek (MIT); this plugin is not affiliated with it.
