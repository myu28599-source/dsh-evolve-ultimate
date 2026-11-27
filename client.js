/**
 * Client half of dsh-evolve-ultimate.
 *
 * Two contributions, one data source:
 *
 *  - `settings.section` — a full Evolve page inside Settings (status, queue,
 *    skills, memories, settings form), so nothing has to be memorised from
 *    slash commands.
 *  - `plugins.bundle.config` — the same page on the bundle's Plugins page.
 *  - `conversation.composer.dock` — the compact approval chips.
 *
 * The panel reads and writes through the Host half's `/_dsh/evolve-ultimate/*`
 * routes. Every mutation reuses the Host-side gate (proposal approval, pin
 * protection, config editor), so this file never decides anything on its own.
 */
window.__ModuleLoader__.load({
  id: 'dsh-evolve-ultimate',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const STATE_ROUTE = '/_dsh/evolve-ultimate/state';
    const ACTION_ROUTE = '/_dsh/evolve-ultimate/action';
    const CONFIG_ROUTE = '/_dsh/evolve-ultimate/config';

    /* ------------------------------------------------------------------ */
    /* theme tokens (fallbacks keep the panel readable if one is renamed)   */
    /* ------------------------------------------------------------------ */
    const T = {
      bg1: 'var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.08))',
      bg2: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.14))',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.28))',
      borderStrong: 'var(--dsw-alias-border-l2, rgba(127,127,127,0.45))',
      primary: 'var(--dsw-alias-brand-primary, #4c8dff)',
      secondary: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))',
      error: 'var(--dsw-alias-state-error-primary, #e5484d)',
      warn: 'var(--dsw-alias-state-warn-primary, #d9a400)',
      ok: 'var(--dsw-alias-state-success-primary, #2f9e44)',
      idle: 'var(--dsw-alias-state-idle-primary, rgba(127,127,127,0.8))',
    };

    const PANEL = {
      fontFamily: 'inherit',
      fontSize: 13,
      color: 'var(--dsw-alias-label-primary, inherit)',
      display: 'flex',
      flexDirection: 'column',
      gap: 14,
      padding: '4px 2px 24px',
      maxWidth: 980,
    };
    const CARD = {
      border: `1px solid ${T.border}`,
      borderRadius: 10,
      background: T.bg1,
      padding: '12px 14px',
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
    };
    const ROW = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
    const GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: 8 };
    const BTN = {
      font: 'inherit',
      fontSize: 12,
      lineHeight: '20px',
      padding: '1px 10px',
      borderRadius: 6,
      border: `1px solid ${T.borderStrong}`,
      background: T.bg2,
      color: 'inherit',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    };
    const BTN_PRIMARY = { ...BTN, borderColor: T.primary, color: T.primary };
    const INPUT = {
      font: 'inherit',
      fontSize: 12,
      lineHeight: '20px',
      padding: '2px 8px',
      borderRadius: 6,
      border: `1px solid ${T.border}`,
      background: 'transparent',
      color: 'inherit',
      minWidth: 120,
    };
    const MUTED = { color: T.secondary, fontSize: 12 };
    const SECTION_TITLE = { fontSize: 13, fontWeight: 600, margin: 0 };
    const TABLE_ROW = {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) auto',
      gap: 8,
      alignItems: 'center',
      padding: '5px 8px',
      borderRadius: 6,
      background: T.bg2,
    };

    function fmtTime(ms) {
      if (!ms) return '—';
      const delta = Date.now() - Number(ms);
      if (delta < 60_000) return '刚刚';
      if (delta < 3_600_000) return `${Math.round(delta / 60_000)} 分钟前`;
      if (delta < 86_400_000) return `${Math.round(delta / 3_600_000)} 小时前`;
      return `${Math.round(delta / 86_400_000)} 天前`;
    }

    function fmtNum(value) {
      const n = Number(value ?? 0);
      return Number.isFinite(n) ? n.toLocaleString('zh-CN') : String(value ?? '');
    }

    const RISK_LABEL = { high: '高危', medium: '中危', low: '低危' };
    function riskColor(risk) {
      if (risk === 'high') return T.error;
      if (risk === 'medium') return T.warn;
      return T.idle;
    }

    function Badge(props) {
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            lineHeight: '16px',
            padding: '0 6px',
            borderRadius: 999,
            border: `1px solid ${props.color ?? T.border}`,
            color: props.color ?? 'inherit',
            whiteSpace: 'nowrap',
          },
        },
        props.children,
      );
    }

    function Switch(props) {
      const { checked, onChange, label } = props;
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked ? 'true' : 'false',
          title: label,
          onClick: () => onChange(!checked),
          style: {
            font: 'inherit',
            fontSize: 12,
            cursor: 'pointer',
            width: 46,
            height: 22,
            borderRadius: 999,
            border: `1px solid ${checked ? T.ok : T.border}`,
            background: checked ? `${T.ok}33` : 'transparent',
            color: checked ? T.ok : T.secondary,
            textAlign: 'center',
            padding: 0,
            lineHeight: '20px',
          },
        },
        checked ? '开' : '关',
      );
    }

    function StatTile({ label, value, hint }) {
      return h(
        'div',
        {
          style: {
            border: `1px solid ${T.border}`,
            borderRadius: 8,
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            background: T.bg2,
          },
        },
        h('span', { style: { ...MUTED, fontSize: 11 } }, label),
        h('span', { style: { fontSize: 20, fontWeight: 600, lineHeight: '26px' } }, value),
        hint ? h('span', { style: { ...MUTED, fontSize: 11 } }, hint) : null,
      );
    }

    function Field({ label, hint, children }) {
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('span', { style: { fontSize: 12, fontWeight: 500 } }, label),
        children,
        hint ? h('span', { style: { ...MUTED, fontSize: 11 } }, hint) : null,
      );
    }

    /* ------------------------------------------------------------------ */
    /* data                                                               */
    /* ------------------------------------------------------------------ */
    function usePanel() {
      const [state, setState] = React.useState(null);
      const [offline, setOffline] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [notice, setNotice] = React.useState('');
      const [error, setError] = React.useState('');
      const alive = React.useRef(true);

      React.useEffect(
        () => () => {
          alive.current = false;
        },
        [],
      );

      const load = React.useCallback(() => {
        return fetch(STATE_ROUTE, { headers: { accept: 'application/json' } })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((payload) => {
            if (!alive.current) return;
            if (!payload || !payload.ok) return setOffline(true);
            setState(payload);
            setOffline(false);
            setError('');
          })
          .catch(() => {
            if (alive.current) setOffline(true);
          });
      }, []);

      React.useEffect(() => {
        load();
      }, [load]);

      const act = React.useCallback(
        (body) => {
          setBusy(true);
          setError('');
          setNotice('');
          return fetch(ACTION_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
            .then((response) => response.json())
            .then((payload) => {
              if (!alive.current) return;
              if (payload && payload.ok) {
                if (payload.state) setState(payload.state);
                else load();
              } else {
                setError((payload && payload.error) || '操作失败');
              }
            })
            .catch((err) => {
              if (alive.current) setError(String(err && err.message ? err.message : err));
            })
            .finally(() => {
              if (alive.current) setBusy(false);
            });
        },
        [load],
      );

      const save = React.useCallback(
        (values) => {
          setBusy(true);
          setError('');
          setNotice('');
          return fetch(CONFIG_ROUTE, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ values }),
          })
            .then((response) => response.json())
            .then((payload) => {
              if (!alive.current) return;
              if (payload && payload.ok) {
                setNotice(payload.restart ? '已保存。插件正在重启并应用新配置…' : '已保存。');
                setTimeout(() => alive.current && load(), 1600);
              } else {
                setError((payload && payload.error) || '保存失败');
              }
            })
            .catch((err) => {
              if (alive.current) setError(String(err && err.message ? err.message : err));
            })
            .finally(() => {
              if (alive.current) setBusy(false);
            });
        },
        [load],
      );

      return { state, offline, busy, notice, error, load, act, save };
    }

    /* ------------------------------------------------------------------ */
    /* sections                                                           */
    /* ------------------------------------------------------------------ */
    function Overview({ state, act }) {
      const s = state.scheduler || {};
      const counts = state.counts || {};
      return h(
        'div',
        { style: CARD },
        h('div', { style: ROW }, h('h3', { style: SECTION_TITLE }, '概览'), h('span', { style: { flex: 1 } }), h(Badge, { color: state.tokenizer?.kind === 'jieba' ? T.ok : T.warn }, `分词 ${state.tokenizer?.kind ?? '?'}`), h(Badge, null, `schema v${state.schemaVersion ?? '?'}`)),
        h(
          'div',
          { style: GRID },
          h(StatTile, { label: '记忆', value: fmtNum(counts.memories), hint: `${fmtNum(counts.memories_active)} 条活跃` }),
          h(StatTile, { label: '技能', value: fmtNum(counts.skills), hint: `${fmtNum(counts.skills_active)} 个活跃` }),
          h(StatTile, { label: '待批提案', value: fmtNum(counts.pending), hint: counts.pending ? '需要你拍板' : '队列为空' }),
          h(StatTile, { label: '项目', value: fmtNum(counts.projects), hint: `${fmtNum(counts.audit_rows)} 条审计` }),
        ),
        h(
          'div',
          { style: { ...MUTED, display: 'flex', flexDirection: 'column', gap: 3 } },
          h('span', null, `数据目录：${state.dataDir ?? '—'}`),
          h(
            'span',
            null,
            `调度器：${s.enabled ? (s.paused ? '已暂停' : '运行中') : '关闭'} · 每 ${s.intervalMinutes ?? '?'} 分钟 · 最近 ${fmtTime(s.lastRun)} · 下次 ${fmtTime(s.nextRun)}`,
          ),
          h('span', null, `账本：${fmtNum(state.ledger?.calls)} 次调用 · 输入 ${fmtNum(state.ledger?.inputTokens)} tokens · 命中缓存 ${fmtNum(state.ledger?.cacheReadTokens)}`),
          h('span', null, `同步：${state.sync?.enabled ? `${state.sync.backend} · 冲突 ${fmtNum(counts.openConflicts)}` : '关闭（本地单库）'}`),
        ),
        h(
          'div',
          { style: ROW },
          h('button', { type: 'button', style: BTN, onClick: () => act({ action: s.paused ? 'scheduler-resume' : 'scheduler-pause' }) }, s.paused ? '继续巡检' : '暂停巡检'),
          h('button', { type: 'button', style: BTN, onClick: () => act({ action: 'scheduler-run' }) }, '立即巡检一次'),
        ),
      );
    }

    function QueueSection({ state, act, busy }) {
      const rows = state.proposals || [];
      return h(
        'div',
        { style: CARD },
        h('div', { style: ROW }, h('h3', { style: SECTION_TITLE }, `待批队列（${rows.length}）`), h('span', { style: { ...MUTED, flex: 1 } }, '低危自动落库后不会再出现在这里；高/中危在会话里会直接弹原生确认。')),
        rows.length === 0
          ? h('span', { style: MUTED }, '队列为空。')
          : rows.map((row) =>
              h(
                'div',
                { key: row.id, style: TABLE_ROW },
                h(
                  'div',
                  { style: { minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 } },
                  h('span', { style: { ...MUTED, minWidth: 18 } }, `${row.index}.`),
                  h(Badge, { color: riskColor(row.risk) }, RISK_LABEL[row.risk] ?? row.risk),
                  h('span', { style: { fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.summary),
                  h('span', { style: { ...MUTED, fontSize: 11 } }, fmtTime(state.now - row.ageMinutes * 60_000)),
                ),
                h(
                  'div',
                  { style: ROW },
                  h('button', { type: 'button', style: BTN_PRIMARY, disabled: busy, onClick: () => act({ action: 'approve', id: row.id }) }, '批准'),
                  h('button', { type: 'button', style: BTN, disabled: busy, onClick: () => act({ action: 'reject', id: row.id }) }, '拒绝'),
                ),
              ),
            ),
        rows.length
          ? null
          : h(
              'div',
              { style: ROW },
              h('button', { type: 'button', style: BTN, disabled: busy, onClick: () => act({ action: 'rollback-proposal', index: 1 }) }, '撤销最近一次已应用的变更'),
            ),
      );
    }

    function SkillsSection({ state, act, busy }) {
      const rows = state.skills || [];
      return h(
        'div',
        { style: CARD },
        h('h3', { style: SECTION_TITLE }, `技能（${rows.length}）`),
        rows.length === 0
          ? h('span', { style: MUTED }, '还没有技能。重复做几次同类任务，或直接让 Agent 提交技能草案。')
          : rows.map((row) =>
              h(
                'div',
                { key: row.name, style: TABLE_ROW },
                h(
                  'div',
                  { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
                  h(
                    'div',
                    { style: ROW },
                    h('span', { style: { fontSize: 12, fontWeight: 500 } }, row.name),
                    h(Badge, null, `v${row.version}`),
                    row.pinned ? h(Badge, { color: T.warn }, '已固定') : null,
                  ),
                  row.description ? h('span', { style: { ...MUTED, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.description) : null,
                  h('span', { style: { ...MUTED, fontSize: 11 } }, `调用 ${fmtNum(row.calls)} 次 · 成功 ${fmtNum(row.successes)} · 失败 ${fmtNum(row.failures)} · ${fmtTime(row.updatedAt)}`),
                ),
                row.version > 1
                  ? h('button', { type: 'button', style: BTN, disabled: busy, onClick: () => act({ action: 'rollback-skill', name: row.name, version: row.version - 1 }) }, `回滚到 v${row.version - 1}`)
                  : null,
              ),
            ),
      );
    }

    function MemoriesSection({ state, act, busy }) {
      const rows = state.memories || [];
      return h(
        'div',
        { style: CARD },
        h('div', { style: ROW }, h('h3', { style: SECTION_TITLE }, `记忆（${rows.length}）`), h('span', { style: { ...MUTED, flex: 1 } }, '按热度排序；归档后不再注入，但可在记忆库里找回。')),
        rows.length === 0
          ? h('span', { style: MUTED }, '还没有记忆。让 Agent 记录事实、决策或踩坑经验即可。')
          : rows.map((row) =>
              h(
                'div',
                { key: row.id, style: TABLE_ROW },
                h(
                  'div',
                  { style: { minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 } },
                  h(Badge, null, row.kind),
                  h('span', { style: { fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title),
                  h('span', { style: { ...MUTED, fontSize: 11 } }, `命中 ${fmtNum(row.hits)} · ${fmtTime(row.updatedAt)}`),
                  row.pinned ? h(Badge, { color: T.warn }, '固定') : null,
                ),
                h('button', { type: 'button', style: BTN, disabled: busy, onClick: () => act({ action: 'archive-memory', id: row.id }) }, '归档'),
              ),
            ),
      );
    }

    const SETTINGS_FIELDS = [
      { path: 'recall.enabled', label: '召回开关', type: 'switch', hint: '关闭后不再注入记忆段落' },
      { path: 'inject.budgetChars', label: '注入预算（字符）', type: 'number', min: 200, max: 8000 },
      { path: 'inject.hardCapChars', label: '注入硬上限（字符）', type: 'number', min: 400, max: 20000 },
      { path: 'scheduler.enabled', label: '兜底调度器', type: 'switch' },
      { path: 'scheduler.interval_minutes', label: '巡检间隔（分钟）', type: 'number', min: 1, max: 1440 },
      { path: 'auxModel.enabled', label: '语义精读', type: 'switch', hint: '只作用于 evolve_recall(deep=true)' },
      { path: 'auxModel.provider', label: '精读 provider', type: 'text' },
      { path: 'auxModel.model', label: '精读模型', type: 'text' },
      { path: 'auxModel.rpm', label: '精读频控（RPM）', type: 'number', min: 1, max: 120 },
      { path: 'approval.mode', label: '审批档位', type: 'select', options: [['tiered', '分级（推荐）'], ['all', '全部人工'], ['none', '全部自动']] },
      { path: 'approval.lowRiskAuto', label: '低危自动落库', type: 'switch', hint: '踩坑记忆、归档不需要再批准' },
      { path: 'approval.mediumRequiresConfirm', label: '中危需确认', type: 'switch' },
      { path: 'ledger.enabled', label: 'Token 账本', type: 'switch' },
      { path: 'ledger.compressToolOutputs', label: '压缩工具输出', type: 'switch' },
      { path: 'sync.enabled', label: '多设备同步', type: 'switch' },
      { path: 'sync.backend', label: '同步后端', type: 'select', options: [['none', '关闭'], ['dir', '本地目录'], ['git', 'git 工作树']] },
      { path: 'security.threatScan', label: '写入威胁扫描', type: 'switch' },
    ];

    function SettingsSection({ state, save, busy }) {
      const current = state.config || {};
      const [draft, setDraft] = React.useState({});
      React.useEffect(() => setDraft({}), [state.now]);
      const valueOf = (path) => (Object.hasOwn(draft, path) ? draft[path] : current[path]);
      const set = (path, value) => setDraft((prev) => ({ ...prev, [path]: value }));

      const changed = Object.fromEntries(
        Object.entries(draft).filter(([path, value]) => String(value) !== String(current[path] ?? '')),
      );

      return h(
        'div',
        { style: CARD },
        h('div', { style: ROW }, h('h3', { style: SECTION_TITLE }, '设置'), h('span', { style: { ...MUTED, flex: 1 } }, '保存后写回 profile 的 cordis.patch.yml，插件会自动重启一次。')),
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 10 } },
          ...SETTINGS_FIELDS.map((field) => {
            const value = valueOf(field.path);
            if (field.type === 'switch') {
              return h(Field, { key: field.path, label: field.label, hint: field.hint }, h(Switch, { checked: Boolean(value), label: field.label, onChange: (next) => set(field.path, next) }));
            }
            if (field.type === 'select') {
              return h(
                Field,
                { key: field.path, label: field.label, hint: field.hint },
                h(
                  'select',
                  { value: value ?? '', style: INPUT, onChange: (event) => set(field.path, event.target.value) },
                  ...field.options.map(([optionValue, optionLabel]) => h('option', { key: optionValue, value: optionValue }, optionLabel)),
                ),
              );
            }
            if (field.type === 'number') {
              return h(
                Field,
                { key: field.path, label: field.label, hint: field.hint },
                h('input', {
                  type: 'number',
                  min: field.min,
                  max: field.max,
                  value: value ?? '',
                  style: INPUT,
                  onChange: (event) => set(field.path, event.target.value === '' ? '' : Number(event.target.value)),
                }),
              );
            }
            return h(
              Field,
              { key: field.path, label: field.label, hint: field.hint },
              h('input', { type: 'text', value: value ?? '', style: INPUT, onChange: (event) => set(field.path, event.target.value) }),
            );
          }),
        ),
        h(
          'div',
          { style: ROW },
          h(
            'button',
            {
              type: 'button',
              style: BTN_PRIMARY,
              disabled: busy || Object.keys(changed).length === 0,
              onClick: () => save(changed),
            },
            Object.keys(changed).length ? `保存 ${Object.keys(changed).length} 项` : '没有改动',
          ),
          h('button', { type: 'button', style: BTN, disabled: busy, onClick: () => setDraft({}) }, '还原'),
        ),
      );
    }

    function HelpSection() {
      const commands = [
        ['/evolve', '打印编号队列'],
        ['/evolve 1', '批准 #1'],
        ['/evolve reject 2', '拒绝 #2'],
        ['/evolve rollback 1', '撤销最近一次已应用的变更'],
        ['/evolve status', '健康快照'],
        ['/evolve scheduler [run|pause|resume]', '巡检控制'],
        ['/evolve sync [push|pull|rollback]', '多设备同步'],
      ];
      const tools = [
        ['evolve_remember', '写一条项目记忆'],
        ['evolve_recall', '0-token 检索（deep=true 可选精读）'],
        ['evolve_forget', '归档（默认）或申请物理删除'],
        ['evolve_skill_save', '提交技能草案（create 中危 / update 高危）'],
        ['evolve_skill_rollback', '切回历史版本'],
        ['evolve_review', '编号队列 list/approve/reject/rollback'],
        ['evolve_scheduler', '调度器 status/pause/resume/run'],
        ['evolve_status', '健康快照'],
        ['evolve_sync', '同步 status/push/pull/both/resolve/rollback'],
      ];
      return h(
        'div',
        { style: CARD },
        h('div', { style: { ...MUTED, fontSize: 12 } }, '上面的面板就是这些命令的图形版。想用键盘时：'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 6 } },
          ...commands.map(([cmd, desc]) => h('div', { key: cmd, style: { fontSize: 12 } }, h('code', null, cmd), h('span', { style: MUTED }, ` — ${desc}`))),
        ),
        h('div', { style: { ...MUTED, fontSize: 12, marginTop: 4 } }, 'Agent 侧工具（面板里的操作走的是同一套 Host 逻辑）：'),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 6 } },
          ...tools.map(([tool, desc]) => h('div', { key: tool, style: { fontSize: 12 } }, h('code', null, tool), h('span', { style: MUTED }, ` — ${desc}`))),
        ),
      );
    }

    /* ------------------------------------------------------------------ */
    /* page                                                               */
    /* ------------------------------------------------------------------ */
    function EvolveSettings() {
      const panel = usePanel();
      const state = panel.state;

      if (panel.offline || (!state && !panel.error)) {
        return h(
          'div',
          { style: PANEL },
          h('span', { style: { ...MUTED, fontSize: 13 } }, 'Evolve 面板未连接（插件可能正在重启，或当前 profile 没有 Web 服务）。'),
          h('button', { type: 'button', style: BTN, onClick: () => panel.load() }, '重试'),
        );
      }
      if (!state) {
        return h('div', { style: PANEL }, h('span', { style: MUTED }, panel.error || '加载中…'));
      }

      return h(
        'div',
        { style: PANEL },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('h2', { style: { margin: 0, fontSize: 16 } }, 'Evolve · 记忆与技能'),
          h('span', { style: { flex: 1 } }),
          panel.notice ? h('span', { style: { color: T.ok, fontSize: 12 } }, panel.notice) : null,
          panel.error ? h('span', { style: { color: T.error, fontSize: 12 } }, panel.error) : null,
          h('button', { type: 'button', style: BTN, disabled: panel.busy, onClick: () => panel.load() }, panel.busy ? '处理中…' : '刷新'),
        ),
        h(Overview, { state, act: panel.act }),
        h(QueueSection, { state, act: panel.act, busy: panel.busy }),
        h(SkillsSection, { state, act: panel.act, busy: panel.busy }),
        h(MemoriesSection, { state, act: panel.act, busy: panel.busy }),
        h(SettingsSection, { state, save: panel.save, busy: panel.busy }),
        h(HelpSection, null),
      );
    }

    /* ------------------------------------------------------------------ */
    /* composer chips                                                     */
    /* ------------------------------------------------------------------ */
    const CHIPS = [
      { id: 'queue', label: '队列', draft: '/evolve' },
      { id: 'approve-1', label: '批准 #1', draft: '/evolve 1' },
      { id: 'approve-2', label: '批准 #2', draft: '/evolve 2' },
      { id: 'reject-1', label: '拒绝 #1', draft: '/evolve reject 1' },
      { id: 'status', label: '状态', draft: '/evolve status' },
    ];

    const dockRowStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      padding: '2px 8px',
      fontSize: '12px',
      color: 'var(--dsw-alias-text-secondary, inherit)',
    };

    const chipStyle = {
      font: 'inherit',
      cursor: 'pointer',
      padding: '1px 8px',
      borderRadius: '999px',
      border: '1px solid var(--dsw-alias-border-neutral, rgba(127,127,127,0.35))',
      background: 'transparent',
      color: 'inherit',
    };

    function EvolveDock(props) {
      const actions = props && props.inputActions;
      const setDraft = actions && typeof actions.setDraft === 'function' ? actions.setDraft : null;
      if (!setDraft) return null;

      const send = (draft) => {
        try {
          setDraft(draft);
        } catch {
          /* nothing to show */
        }
      };

      return h(
        'div',
        { style: dockRowStyle, 'data-evolve': 'dock' },
        h('span', { style: { opacity: 0.65 } }, 'Evolve'),
        ...CHIPS.map((chip) =>
          h('button', { key: chip.id, type: 'button', title: chip.draft, style: chipStyle, onClick: () => send(chip.draft) }, chip.label),
        ),
      );
    }

    /* ------------------------------------------------------------------ */
    /* registration                                                       */
    /* ------------------------------------------------------------------ */
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'evolve', order: 60, label: 'Evolve' }, EvolveSettings),
        );
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-evolve-ultimate' }, EvolveSettings),
        );
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'evolve-approval', order: 40 }, EvolveDock),
        );
      },
    };
  },
});
