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
 *
 * Visual language: the "control room" palette used by the repo's diagrams —
 * deep blue-violet gradient canvas, translucent blue-bordered cards,
 * gradient section numbers, and green/amber/red risk tones. The panel
 * follows the DSH host theme: it reads `body[data-ds-dark-theme]` (with a
 * MutationObserver) and falls back to `prefers-color-scheme`, defaulting to
 * dark. Every colour below lives in one of the two token sets; components
 * read the current set through the module-level `T`, which `useHostTheme()`
 * swaps on theme change (style objects are functions of `T`, evaluated at
 * render time).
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
    /* theme tokens — dark set mirrors docs/images/*; light set follows    */
    /* the host theme. `T` always points at the active set (see            */
    /* useHostTheme below); style objects are functions of `T`.            */
    /* ------------------------------------------------------------------ */
    const T_DARK = {
      bg0: '#0b1020',
      bg1: '#111936',
      bg2: '#1b2748',
      bg3: '#151d38',
      border: 'rgba(91,141,239,0.35)',
      borderSoft: 'rgba(91,141,239,0.18)',
      borderStrong: 'rgba(125,211,252,0.55)',
      primary: '#7dd3fc',
      primarySoft: '#93c5fd',
      primaryBg: 'rgba(91,141,239,0.16)',
      accent: '#a855f7',
      accentSoft: '#d8b4fe',
      text: '#ffffff',
      textSoft: '#dbe4ff',
      secondary: '#a9b6d8',
      muted: '#6f7fa8',
      onAccent: '#ffffff',
      ok: '#7ee2a0',
      okBorder: '#2f9e44',
      okBg: '#0f2a1c',
      warn: '#fbbf24',
      warnBorder: '#d9a400',
      warnBg: '#3a2e10',
      error: '#ff8a8f',
      errorBorder: '#e5484d',
      errorBg: '#3a1418',
      idle: '#93c5fd',
      gradBg: 'linear-gradient(135deg,#0b1020 0%,#151a3a 100%)',
      gradHead: 'linear-gradient(90deg,#5b8def 0%,#a855f7 100%)',
    };
    const T_LIGHT = {
      bg0: '#f6f7fb',
      bg1: '#ffffff',
      bg2: '#edf0f7',
      bg3: '#e6eaf5',
      border: 'rgba(37,99,235,0.35)',
      borderSoft: 'rgba(37,99,235,0.18)',
      borderStrong: 'rgba(37,99,235,0.55)',
      primary: '#1d4ed8',
      primarySoft: '#2563eb',
      primaryBg: 'rgba(37,99,235,0.12)',
      accent: '#7c3aed',
      accentSoft: '#6d28d9',
      text: '#1a2333',
      textSoft: '#2c3a56',
      secondary: '#4d5c7d',
      muted: '#6d7c9c',
      onAccent: '#ffffff',
      ok: '#15803d',
      okBorder: '#16a34a',
      okBg: '#dcfce7',
      warn: '#b45309',
      warnBorder: '#d97706',
      warnBg: '#fef3c7',
      error: '#b91c1c',
      errorBorder: '#dc2626',
      errorBg: '#fee2e2',
      idle: '#2563eb',
      gradBg: 'linear-gradient(135deg,#f6f7fb 0%,#e9edf8 100%)',
      gradHead: 'linear-gradient(90deg,#2563eb 0%,#7c3aed 100%)',
    };
    /* Current token set; swapped by useHostTheme() when the host theme flips. */
    let T = T_DARK;
    const GRAD_BG = () => T.gradBg;
    const GRAD_HEAD = () => T.gradHead;

    /** Host theme, most reliable source first: `body[data-ds-dark-theme]`,
     * then `prefers-color-scheme`, then dark (the historical default). */
    function readHostTheme() {
      try {
        if (typeof document !== 'undefined' && document.body && typeof document.body.getAttribute === 'function') {
          const attr = document.body.getAttribute('data-ds-dark-theme');
          if (attr !== null && attr !== undefined && attr !== '') {
            return attr === 'false' || attr === '0' ? 'light' : 'dark';
          }
        }
      } catch {
        /* fall through to the next source */
      }
      try {
        if (typeof window !== 'undefined' && window.matchMedia) {
          return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
        }
      } catch {
        /* fall through to the default */
      }
      return 'dark';
    }

    /**
     * Follow the host theme and keep `T` in sync for this render. The
     * MutationObserver watches the body's theme attribute; the media query
     * covers hosts that do not set the attribute. The ref guard means the
     * effect never calls setState when nothing changed (and never calls it
     * synchronously in a test shim that runs effects during render).
     */
    function useHostTheme() {
      const themeRef = React.useRef('dark');
      const [theme, setTheme] = React.useState(readHostTheme);
      React.useEffect(() => {
        const apply = () => {
          const next = readHostTheme();
          if (next !== themeRef.current) {
            themeRef.current = next;
            T = next === 'light' ? T_LIGHT : T_DARK;
            setTheme(next);
          }
        };
        apply();
        let observer = null;
        try {
          if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
            observer = new MutationObserver(apply);
            observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
          }
        } catch {
          /* observer unavailable; the media query still covers changes */
        }
        let mq = null;
        let onChange = null;
        try {
          if (typeof window !== 'undefined' && window.matchMedia) {
            mq = window.matchMedia('(prefers-color-scheme: light)');
            onChange = () => apply();
            if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onChange);
            else if (typeof mq.addListener === 'function') mq.addListener(onChange);
          }
        } catch {
          /* media listener unavailable */
        }
        return () => {
          try {
            if (observer) observer.disconnect();
          } catch {
            /* already gone */
          }
          try {
            if (mq && onChange) {
              if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onChange);
              else if (typeof mq.removeListener === 'function') mq.removeListener(onChange);
            }
          } catch {
            /* already gone */
          }
        };
      }, []);
      T = theme === 'light' ? T_LIGHT : T_DARK;
      return theme;
    }

    /* Dock enter animation keyframes, injected once; inline styles cannot
     * declare @keyframes, and a missing sheet simply means no animation. */
    let dockKeyframesInjected = false;
    function ensureDockKeyframes() {
      if (dockKeyframesInjected) return;
      try {
        if (typeof document === 'undefined' || !document.head) return;
        const style = document.createElement('style');
        style.textContent =
          '@keyframes evolve-dock-in { from { opacity: 0; transform: translateY(8px) scale(0.96); } to { opacity: 1; transform: none; } }';
        document.head.appendChild(style);
        dockKeyframesInjected = true;
      } catch {
        /* no DOM to inject into (tests); the dock renders without animation */
      }
    }
    const DOCK_ENTER = 'evolve-dock-in 220ms ease';

    const PANEL = () => ({
      fontFamily: 'inherit',
      fontSize: 13,
      color: T.text,
      display: 'flex',
      flexDirection: 'column',
      gap: 14,
      padding: 16,
      borderRadius: 16,
      background: GRAD_BG(),
      border: `1px solid ${T.borderSoft}`,
      maxWidth: 980,
    });
    const CARD = () => ({
      border: `1px solid ${T.border}`,
      borderRadius: 12,
      background: T.bg1,
      padding: '14px 16px',
      display: 'flex',
      flexDirection: 'column',
      gap: 10,
      boxShadow: '0 2px 14px rgba(0,0,0,0.28)',
    });
    const ROW = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
    const GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))', gap: 8 };
    const BTN = () => ({
      font: 'inherit',
      fontSize: 12,
      lineHeight: '20px',
      padding: '2px 12px',
      borderRadius: 8,
      border: `1px solid ${T.borderStrong}`,
      background: T.bg2,
      color: T.primarySoft,
      cursor: 'pointer',
      whiteSpace: 'nowrap',
      fontWeight: 500,
    });
    const BTN_PRIMARY = () => ({ ...BTN(), borderColor: T.primary, color: T.primary, background: T.primaryBg });
    const INPUT = () => ({
      font: 'inherit',
      fontSize: 12,
      lineHeight: '20px',
      padding: '2px 10px',
      borderRadius: 8,
      border: `1px solid ${T.border}`,
      background: T.bg0,
      color: T.text,
      minWidth: 120,
    });
    const MUTED = () => ({ color: T.secondary, fontSize: 12 });
    const SECTION_TITLE = () => ({ fontSize: 15, fontWeight: 600, margin: 0, color: T.text });
    const TABLE_ROW = () => ({
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr) auto',
      gap: 8,
      alignItems: 'center',
      padding: '7px 10px',
      borderRadius: 8,
      background: T.bg2,
      border: `1px solid ${T.borderSoft}`,
    });
    const FONT_MONO = 'Consolas, ui-monospace, SFMono-Regular, Menlo, monospace';
    const CODE = () => ({ color: T.primary, background: T.bg0, padding: '1px 5px', borderRadius: 4, fontFamily: FONT_MONO });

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

    /* gradient numbered circle shown at the left of every section */
    function SectionNo({ n }) {
      return h(
        'span',
        {
          style: {
            width: 22,
            height: 22,
            borderRadius: '50%',
            background: GRAD_HEAD(),
            color: T.onAccent,
            fontSize: 11,
            fontWeight: 700,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            flex: '0 0 auto',
          },
        },
        String(n),
      );
    }

    function SectionHead({ n, children, tail }) {
      return h('div', { style: ROW }, h(SectionNo, { n }), h('h3', { style: SECTION_TITLE() }, children), tail);
    }

    function badgeTone(color) {
      return (
        {
          [T.ok]: { bg: T.okBg, border: T.okBorder },
          [T.warn]: { bg: T.warnBg, border: T.warnBorder },
          [T.error]: { bg: T.errorBg, border: T.errorBorder },
        }[color] || { bg: 'transparent', border: T.borderStrong }
      );
    }
    function Badge(props) {
      const tone = badgeTone(props.color);
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            lineHeight: '16px',
            padding: '1px 8px',
            borderRadius: 999,
            border: `1px solid ${props.border ?? tone.border}`,
            background: props.bg ?? tone.bg,
            color: props.color ?? T.primarySoft,
            fontWeight: 600,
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
            fontSize: 11,
            fontWeight: 600,
            cursor: 'pointer',
            width: 40,
            height: 20,
            borderRadius: 999,
            border: `1px solid ${checked ? T.okBorder : T.border}`,
            background: checked ? T.okBg : T.bg2,
            color: checked ? T.ok : T.muted,
            textAlign: 'center',
            padding: 0,
            lineHeight: '18px',
          },
        },
        checked ? '开' : '关',
      );
    }

    function StatTile({ label, value, hint, color }) {
      return h(
        'div',
        {
          style: {
            border: `1px solid ${T.border}`,
            borderRadius: 9,
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            background: T.bg2,
          },
        },
        h('span', { style: { color: T.primarySoft, fontSize: 11 } }, label),
        h('span', { style: { fontSize: 22, fontWeight: 700, lineHeight: '26px', color: color ?? T.text } }, value),
        hint ? h('span', { style: { color: T.secondary, fontSize: 11 } }, hint) : null,
      );
    }

    function Field({ label, hint, children }) {
      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            background: T.bg2,
            border: `1px solid ${T.borderSoft}`,
            borderRadius: 8,
            padding: '8px 10px',
          },
        },
        h('span', { style: { fontSize: 12, fontWeight: 500, color: T.textSoft } }, label),
        children,
        hint ? h('span', { style: { color: T.muted, fontSize: 11 } }, hint) : null,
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
        return fetch(STATE_ROUTE, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
          .then((payload) => {
            if (!alive.current) return;
            if (!payload || !payload.ok) {
              setError(String((payload && payload.error) || '后端返回异常响应'));
              return setOffline(true);
            }
            setState(payload);
            setOffline(false);
            setError('');
          })
          .catch((err) => {
            if (alive.current) {
              setError(String(err && err.message ? err.message : err || '网络请求失败'));
              setOffline(true);
            }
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
                else if (payload.memories === undefined && payload.skill === undefined) load();
              } else {
                setError((payload && payload.error) || '操作失败');
              }
              return payload;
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
        { style: CARD() },
        h(
          SectionHead,
          {
            n: 1,
            tail: h(
              'span',
              { style: { marginLeft: 'auto', display: 'flex', gap: 6, flexWrap: 'wrap' } },
              h(Badge, { color: state.tokenizer?.kind === 'jieba' ? T.ok : T.warn }, `分词 ${state.tokenizer?.kind ?? '?'}`),
              h(Badge, null, `schema v${state.schemaVersion ?? '?'}`),
            ),
          },
          '概览',
        ),
        h(
          'div',
          { style: GRID },
          h(StatTile, { label: '记忆', value: fmtNum(counts.memories), hint: `${fmtNum(counts.memories_active)} 条活跃` }),
          h(StatTile, { label: '技能', value: fmtNum(counts.skills), hint: `${fmtNum(counts.skills_active)} 个活跃` }),
          h(StatTile, { label: '待批提案', value: fmtNum(counts.pending), hint: counts.pending ? '需要你拍板' : '队列为空', color: counts.pending ? T.warn : undefined }),
          h(StatTile, { label: '项目', value: fmtNum(counts.projects), hint: `${fmtNum(counts.audit_rows)} 条审计` }),
        ),
        h(
          'div',
          { style: { color: T.secondary, display: 'flex', flexDirection: 'column', gap: 3 } },
          h('span', null, `数据目录：${state.dataDir ?? '—'}`),
          h(
            'span',
            null,
            `调度器：${s.enabled ? (s.paused ? '已暂停' : '运行中') : '关闭'} · 每 ${s.intervalMinutes ?? '?'} 分钟 · 最近 ${fmtTime(s.lastRun)} · 下次 ${fmtTime(s.nextRun)}`,
          ),
          h('span', null, `账本：${fmtNum(state.ledger?.calls)} 次调用 · 输入 ${fmtNum(state.ledger?.inputTokens)} tokens · 命中缓存 ${fmtNum(state.ledger?.cacheReadTokens)}`),
          state.trajectory && state.trajectory.totalTurns > 0
            ? h(
                'span',
                null,
                `轨迹统计：${fmtNum(state.trajectory.totalTurns)} 轮 · 完成率 ${Math.round((state.trajectory.completionRate ?? 1) * 100)}% · 平均工具 ${state.trajectory.avgTools} 个 (${fmtNum(state.trajectory.avgToolMs)}ms) · 反馈 +${fmtNum(state.trajectory.positiveFeedback)} / -${fmtNum(state.trajectory.negativeFeedback)}`,
              )
            : null,
          h('span', null, `同步：${state.sync?.enabled ? `${state.sync.backend} · 冲突 ${fmtNum(counts.openConflicts)}` : '关闭（本地单库）'}`),
        ),
        h(
          'div',
          { style: ROW },
          h('button', { type: 'button', style: BTN(), onClick: () => act({ action: s.paused ? 'scheduler-resume' : 'scheduler-pause' }) }, s.paused ? '继续巡检' : '暂停巡检'),
          h('button', { type: 'button', style: BTN(), onClick: () => act({ action: 'scheduler-run' }) }, '立即巡检一次'),
        ),
      );
    }

    function QueueSection({ state, act, busy }) {
      const rows = state.proposals || [];
      return h(
        'div',
        { style: CARD() },
        h(
          SectionHead,
          {
            n: 2,
            tail: h('span', { style: { color: T.muted, fontSize: 11 } }, '低危自动落库后不会再出现在这里；高/中危在会话里会直接弹原生确认。'),
          },
          `待批队列（${rows.length}）`,
        ),
        rows.length === 0
          ? h('span', { style: MUTED() }, '队列为空。')
          : rows.map((row) =>
              h(
                'div',
                { key: row.id, style: TABLE_ROW() },
                h(
                  'div',
                  { style: { minWidth: 0, display: 'flex', alignItems: 'center', gap: 8 } },
                  h('span', { style: { color: T.muted, minWidth: 18 } }, `${row.index}.`),
                  h(Badge, { color: riskColor(row.risk) }, RISK_LABEL[row.risk] ?? row.risk),
                  h('span', { style: { color: T.text, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.summary),
                  h('span', { style: { color: T.muted, fontSize: 11 } }, fmtTime(state.now - row.ageMinutes * 60_000)),
                ),
                h(
                  'div',
                  { style: ROW },
                  h('button', { type: 'button', style: BTN_PRIMARY(), disabled: busy, onClick: () => act({ action: 'approve', id: row.id }) }, '批准'),
                  h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => act({ action: 'reject', id: row.id }) }, '拒绝'),
                ),
              ),
            ),
        rows.length
          ? null
          : h(
              'div',
              { style: ROW },
              h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => act({ action: 'rollback-proposal', index: 1 }) }, '撤销最近一次已应用的变更'),
            ),
      );
    }

    function SkillsSection({ state, act, busy }) {
      const rows = state.skills || [];
      const nativeRows = state.nativeSkills || [];
      const [expandedSkill, setExpandedSkill] = React.useState(null);
      const [skillDetail, setSkillDetail] = React.useState(null);
      const [targetVersion, setTargetVersion] = React.useState('');
      const [showNative, setShowNative] = React.useState(false);

      const inspectSkill = (name, version) => {
        if (expandedSkill === name && version == null) {
          setExpandedSkill(null);
          setSkillDetail(null);
          return;
        }
        act({ action: 'get-skill', name, ...(version != null ? { version } : {}) }).then((res) => {
          if (res && res.ok && res.skill) {
            setExpandedSkill(name);
            setSkillDetail(res.skill);
            setTargetVersion(String(res.skill.viewedVersion ?? res.skill.version ?? ''));
          }
        });
      };

      return h(
        'div',
        { style: CARD() },
        h(SectionHead, { n: 3 }, `技能（${rows.length}）`),
        rows.length === 0
          ? h('span', { style: MUTED() }, '还没有技能。重复做几次同类任务，或直接让 Agent 提交技能草案。')
          : rows.map((row) => {
              const isExpanded = expandedSkill === row.name && skillDetail;
              const versions = Array.isArray(row.versions) && row.versions.length ? row.versions : [row.version];
              return h(
                'div',
                { key: row.name, style: { ...TABLE_ROW(), flexDirection: 'column', alignItems: 'stretch' } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' } },
                  h(
                    'div',
                    { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 220px' } },
                    h(
                      'div',
                      { style: ROW },
                      h('span', { style: { color: T.text, fontSize: 12, fontWeight: 600 } }, row.name),
                      h(Badge, null, `v${row.version}`),
                      row.pinned ? h(Badge, { color: T.warn }, '已固定') : null,
                    ),
                    row.description ? h('span', { style: { color: T.muted, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.description) : null,
                    h('span', { style: { color: T.muted, fontSize: 11 } }, `调用 ${fmtNum(row.calls)} 次 · 成功 ${fmtNum(row.successes)} · 失败 ${fmtNum(row.failures)} · ${fmtTime(row.updatedAt)}`),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => inspectSkill(row.name) }, isExpanded ? '收起' : '正文/版本'),
                    h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => act({ action: row.pinned ? 'unpin-skill' : 'pin-skill', name: row.name }) }, row.pinned ? '取消固定' : '固定'),
                    row.version > 1
                      ? h('button', { type: 'button', style: { ...BTN(), borderColor: T.accent, color: T.accentSoft }, disabled: busy, onClick: () => act({ action: 'rollback-skill', name: row.name, version: row.version - 1 }) }, `回滚到 v${row.version - 1}`)
                      : null,
                  ),
                ),
                isExpanded
                  ? h(
                      'div',
                      { style: { position: 'relative', marginTop: 8, padding: '10px 36px 10px 10px', borderRadius: 8, background: T.bg3, border: `1px solid ${T.borderSoft}`, display: 'flex', flexDirection: 'column', gap: 8 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          'aria-label': '关闭详情',
                          title: '关闭详情',
                          style: {
                            position: 'absolute',
                            top: 8,
                            right: 8,
                            width: 28,
                            height: 28,
                            borderRadius: 8,
                            border: `1px solid ${T.borderStrong}`,
                            background: T.bg2,
                            color: T.text,
                            fontSize: 16,
                            fontWeight: 700,
                            lineHeight: '26px',
                            cursor: 'pointer',
                            padding: 0,
                          },
                          onClick: () => inspectSkill(row.name),
                        },
                        '✕',
                      ),
                      h(
                        'div',
                        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                        h('span', { style: { color: T.muted, fontSize: 11 } }, `查看版本 (当前 v${row.version}):`),
                        h(
                          'select',
                          {
                            value: targetVersion,
                            onChange: (event) => {
                              const v = Number(event.target.value);
                              setTargetVersion(event.target.value);
                              inspectSkill(row.name, v);
                            },
                            style: { ...INPUT(), width: 100 },
                          },
                          ...versions.map((v) => h('option', { key: v, value: String(v) }, `v${v}`)),
                        ),
                        Number(targetVersion) !== row.version
                          ? h(
                              'button',
                              {
                                type: 'button',
                                style: { ...BTN(), borderColor: T.accent, color: T.accentSoft },
                                disabled: busy,
                                onClick: () => act({ action: 'rollback-skill', name: row.name, version: Number(targetVersion) }),
                              },
                              `切换到 v${targetVersion}`,
                            )
                          : null,
                      ),
                      h(
                        'pre',
                        {
                          style: {
                            margin: 0,
                            padding: 8,
                            borderRadius: 6,
                            background: T.bg0,
                            color: T.textSoft,
                            fontFamily: FONT_MONO,
                            fontSize: 11,
                            whiteSpace: 'pre-wrap',
                            maxHeight: 240,
                            overflowY: 'auto',
                          },
                        },
                        skillDetail.content || '(空)',
                      ),
                      h('button', { type: 'button', style: { ...BTN_PRIMARY(), width: '100%' }, onClick: () => inspectSkill(row.name) }, '收起详情'),
                    )
                  : null,
              );
            }),
        h('div', { style: { height: 1, background: T.borderSoft, margin: '12px 0' } }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: showNative ? 8 : 0 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
            h('span', { style: { color: T.textSoft, fontSize: 13, fontWeight: 700 } }, `DSH 原生技能（${nativeRows.length}）`),
            h('span', { style: { color: T.muted, fontSize: 11 } }, '只读发现 · 不联网、不改 DSH 技能目录'),
          ),
          h(
            'button',
            {
              type: 'button',
              style: BTN(),
              'aria-expanded': showNative,
              onClick: () => setShowNative((prev) => !prev),
            },
            showNative ? '收起' : `展开（${nativeRows.length}）`,
          ),
        ),
        !showNative
          ? null
          : nativeRows.length === 0
            ? h('span', { style: MUTED() }, '没有发现 DSH 已装技能，或在设置里关闭了技能发现。')
            : nativeRows.map((row) =>
                h(
                  'div',
                  { key: `native:${row.name}`, style: TABLE_ROW() },
                  h(
                    'div',
                    { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
                    h(
                      'div',
                      { style: ROW },
                      h('span', { style: { color: T.text, fontSize: 12, fontWeight: 600 } }, row.name),
                      row.version ? h(Badge, null, `v${row.version}`) : null,
                      h(Badge, { color: T.accent }, row.origin === 'dsh-home' ? 'DSH 用户技能' : row.origin === 'profile' ? 'Profile 技能' : '自定义目录'),
                    ),
                    row.description ? h('span', { style: { color: T.muted, fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.description) : null,
                    h('span', { style: { color: T.muted, fontSize: 11 } }, `修改于 ${fmtTime(row.modifiedAt)} · ${row.sourcePath}`),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: { ...BTN(), borderColor: T.accent, color: T.accentSoft },
                      disabled: busy,
                      onClick: () => act({ action: 'import-native-skill', name: row.name }),
                    },
                    '导入/更新版本',
                  ),
                ),
              ),
      );
    }

    function MemoriesSection({ state, act, busy }) {
      const [searchRows, setSearchRows] = React.useState(null);
      const [query, setQuery] = React.useState('');
      const [kindFilter, setKindFilter] = React.useState('');
      const [statusFilter, setStatusFilter] = React.useState('active');
      const [expandedId, setExpandedId] = React.useState(null);
      const [pendingDelete, setPendingDelete] = React.useState(null);
      const [confirmText, setConfirmText] = React.useState('');
      const [purgingArchived, setPurgingArchived] = React.useState(false);
      const [purgeConfirmText, setPurgeConfirmText] = React.useState('');
      const rows = searchRows !== null ? searchRows : (state.memories || []);
      const archivedCount = Number(state.counts?.memories_archived ?? 0);
      const dangerBtn = { ...BTN(), borderColor: T.errorBorder, color: T.error, background: T.errorBg };
      const clearDelete = () => {
        setPendingDelete(null);
        setConfirmText('');
      };
      const clearPurgeArchived = () => {
        setPurgingArchived(false);
        setPurgeConfirmText('');
      };
      const runSearch = (nextQ = query, nextKind = kindFilter, nextStatus = statusFilter) => {
        act({ action: 'search-memories', query: nextQ, kind: nextKind, status: nextStatus }).then((res) => {
          if (res && res.ok && Array.isArray(res.memories)) setSearchRows(res.memories);
        });
      };
      const refreshAfterMutation = (promise) =>
        promise.then((res) => {
          if (res && res.ok && searchRows !== null) runSearch();
          return res;
        });

      return h(
        'div',
        { style: CARD() },
        h(
          SectionHead,
          {
            n: 4,
            tail: h('span', { style: { color: T.muted, fontSize: 11 } }, '按热度排序；支持检索/固定/归档恢复，永久删除不可回滚。'),
          },
          `记忆（${rows.length}${searchRows !== null ? ' · 已筛选' : ''}）`,
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
          h('input', {
            type: 'text',
            value: query,
            onChange: (event) => setQuery(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') runSearch();
            },
            placeholder: '搜索标题 / 正文 / 标签…',
            style: { ...INPUT(), flex: 1, minWidth: 160 },
          }),
          h(
            'select',
            {
              value: kindFilter,
              onChange: (event) => {
                setKindFilter(event.target.value);
                runSearch(query, event.target.value, statusFilter);
              },
              style: { ...INPUT(), flex: '1 1 140px' },
            },
            h('option', { value: '' }, '全部类别'),
            ...['fact', 'pitfall', 'decision', 'preference', 'procedure', 'glossary', 'env'].map((k) =>
              h('option', { key: k, value: k }, k),
            ),
          ),
          h(
            'select',
            {
              value: statusFilter,
              onChange: (event) => {
                setStatusFilter(event.target.value);
                runSearch(query, kindFilter, event.target.value);
              },
              style: { ...INPUT(), flex: '1 1 140px' },
            },
            h('option', { value: 'active' }, '活跃/陈旧'),
            h('option', { value: 'archived' }, '已归档'),
            h('option', { value: 'all' }, '全部状态'),
          ),
          h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => runSearch() }, '搜索'),
          archivedCount > 0
            ? h(
                'button',
                {
                  type: 'button',
                  style: dangerBtn,
                  disabled: busy || purgingArchived,
                  onClick: () => {
                    setPurgingArchived(true);
                    setPurgeConfirmText('');
                  },
                },
                `清空已归档 (${archivedCount})`,
              )
            : null,
          searchRows !== null
            ? h(
                'button',
                {
                  type: 'button',
                  style: BTN(),
                  disabled: busy,
                  onClick: () => {
                    setQuery('');
                    setKindFilter('');
                    setStatusFilter('active');
                    setSearchRows(null);
                  },
                },
                '重置',
              )
            : null,
        ),
        purgingArchived
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, padding: 8, borderRadius: 8, border: `1px solid ${T.errorBorder}`, background: T.errorBg, flexWrap: 'wrap' } },
              h('span', { style: { color: T.error, fontSize: 11, flex: 1 } }, `将永久删除全部 ${archivedCount} 条已归档记忆，不可回滚。输入 DELETE 确认：`),
              h('input', {
                type: 'text',
                value: purgeConfirmText,
                onChange: (event) => setPurgeConfirmText(event.target.value),
                placeholder: 'DELETE',
                style: { ...INPUT(), width: 92 },
              }),
              h('button', { type: 'button', style: BTN(), disabled: busy, onClick: clearPurgeArchived }, '取消'),
              h(
                'button',
                {
                  type: 'button',
                  style: dangerBtn,
                  disabled: busy || purgeConfirmText.trim().toUpperCase() !== 'DELETE',
                  onClick: () =>
                    refreshAfterMutation(
                      act({ action: 'purge-archived-memories', confirm: purgeConfirmText.trim() }),
                    ).then(clearPurgeArchived),
                },
                '确认清空',
              ),
            )
          : null,
        rows.length === 0
          ? h('span', { style: MUTED() }, searchRows !== null ? '没有匹配的记忆。' : '还没有记忆。让 Agent 记录事实、决策或踩坑经验即可。')
          : rows.map((row) => {
              const confirming = pendingDelete === row.id;
              const isExpanded = expandedId === row.id;
              return h(
                'div',
                { key: row.id, style: { ...TABLE_ROW(), flexDirection: 'column', alignItems: 'stretch' } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
                  h(
                    'div',
                    {
                      style: { minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', flex: '1 1 220px', flexWrap: 'wrap' },
                      onClick: () => setExpandedId(isExpanded ? null : row.id),
                    },
                    h(Badge, null, row.kind),
                    row.status === 'archived' ? h(Badge, { color: T.muted }, '已归档') : null,
                    h('span', { style: { color: T.text, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title),
                    h('span', { style: { color: T.muted, fontSize: 11, whiteSpace: 'nowrap' } }, `命中 ${fmtNum(row.hits)} · ${fmtTime(row.updatedAt)}`),
                    row.pinned ? h(Badge, { color: T.warn }, '固定') : null,
                    row.volatility
                      ? row.volatility.due
                        ? h(Badge, { color: T.error }, '待复核')
                        : h(Badge, { color: T.warn }, `易过期·${row.volatility.days ?? (row.volatility.tier === 'short' ? 30 : 90)}天`)
                      : null,
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => setExpandedId(isExpanded ? null : row.id) }, isExpanded ? '收起' : '详情'),
                    h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => refreshAfterMutation(act({ action: row.pinned ? 'unpin-memory' : 'pin-memory', id: row.id })) }, row.pinned ? '取消固定' : '固定'),
                    h(
                      'button',
                      {
                        type: 'button',
                        style: BTN(),
                        disabled: busy,
                        title: '易过期标记轮换：短期 → 中期 → 关闭（人工标记不会被自动分类覆盖）',
                        onClick: () => {
                          const nextTier = !row.volatility ? 'short' : row.volatility.tier === 'short' ? 'medium' : row.volatility.tier === 'medium' ? 'off' : 'short';
                          refreshAfterMutation(act({ action: 'set-memory-volatility', id: row.id, tier: nextTier }));
                        },
                      },
                      !row.volatility ? '标易过期' : row.volatility.tier === 'short' ? '易过期:短期' : row.volatility.tier === 'medium' ? '易过期:中期' : '易过期',
                    ),
                    row.status === 'archived'
                      ? h('button', { type: 'button', style: { ...BTN(), borderColor: T.ok, color: T.ok }, disabled: busy, onClick: () => refreshAfterMutation(act({ action: 'restore-memory', id: row.id })) }, '恢复')
                      : h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => refreshAfterMutation(act({ action: 'archive-memory', id: row.id })) }, '归档'),
                    h(
                      'button',
                      { type: 'button', style: dangerBtn, disabled: busy || confirming, onClick: () => { setPendingDelete(row.id); setConfirmText(''); } },
                      '永久删除',
                    ),
                  ),
                ),
                isExpanded
                  ? h(
                      'div',
                      { style: { position: 'relative', marginTop: 8, padding: '8px 36px 8px 8px', borderRadius: 8, background: T.bg3, border: `1px solid ${T.borderSoft}`, display: 'flex', flexDirection: 'column', gap: 4 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          'aria-label': '关闭详情',
                          title: '关闭详情',
                          style: {
                            position: 'absolute',
                            top: 8,
                            right: 8,
                            width: 28,
                            height: 28,
                            borderRadius: 8,
                            border: `1px solid ${T.borderStrong}`,
                            background: T.bg2,
                            color: T.text,
                            fontSize: 16,
                            fontWeight: 700,
                            lineHeight: '26px',
                            cursor: 'pointer',
                            padding: 0,
                          },
                          onClick: () => setExpandedId(null),
                        },
                        '✕',
                      ),
                      h('div', { style: { color: T.textSoft, fontSize: 12, whiteSpace: 'pre-wrap' } }, row.body || '(无正文)'),
                      h(
                        'div',
                        { style: { color: T.muted, fontSize: 11, display: 'flex', gap: 10, flexWrap: 'wrap' } },
                        h('span', null, `ID: ${row.id}`),
                        row.tags ? h('span', null, `标签: ${row.tags}`) : null,
                        h('span', null, `置信度: ${Number(row.confidence ?? 0).toFixed(2)}`),
                      ),
                      h('button', { type: 'button', style: { ...BTN_PRIMARY(), width: '100%' }, onClick: () => setExpandedId(null) }, '收起详情'),
                    )
                  : null,
                confirming
                  ? h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, padding: 8, borderRadius: 8, border: `1px solid ${T.errorBorder}`, background: T.errorBg } },
                      h('span', { style: { color: T.error, fontSize: 11, flex: 1 } }, `将物理删除「${row.title}」，不可回滚。输入 DELETE 确认：`),
                      h('input', {
                        type: 'text',
                        value: confirmText,
                        onChange: (event) => setConfirmText(event.target.value),
                        placeholder: 'DELETE',
                        style: { ...INPUT(), width: 92 },
                      }),
                      h('button', { type: 'button', style: BTN(), disabled: busy, onClick: clearDelete }, '取消'),
                      h(
                        'button',
                        {
                          type: 'button',
                          style: dangerBtn,
                          disabled: busy || confirmText.trim().toUpperCase() !== 'DELETE',
                          onClick: () =>
                            refreshAfterMutation(
                              act({ action: 'delete-memory', id: row.id, confirm: confirmText.trim() }),
                            ).then(clearDelete),
                        },
                        '确认永久删除',
                      ),
                    )
                  : null,
              );
            }),
      );
    }

    const SETTINGS_FIELDS = [
      { path: 'recall.enabled', label: '召回开关', type: 'switch', hint: '关闭后不再注入记忆段落' },
      { path: 'inject.budgetChars', label: '注入预算（字符）', type: 'number', min: 200, max: 8000 },
      { path: 'inject.hardCapChars', label: '注入硬上限（字符）', type: 'number', min: 400, max: 20000 },
      { path: 'scheduler.enabled', label: '兜底调度器', type: 'switch' },
      { path: 'scheduler.interval_minutes', label: '巡检间隔（分钟）', type: 'number', min: 1, max: 1440 },
      { path: 'auxModel.enabled', label: '语义精读', type: 'switch', hint: '辅助模型总开关：同时作用于技能/记忆沉淀（技能草案、踩坑总结）与 evolve_recall(deep=true) 的精排' },
      {
        path: 'auxModel.mode',
        label: '精读模型',
        type: 'select',
        options: [
          ['agnes', 'Agnes 免费（推荐）'],
          ['host', 'DSH 宿主模型'],
          ['custom', '自定义 API（OpenAI 兼容）'],
        ],
        hint: 'Agnes 免费：直连 Agnes，只填 API Key；宿主模型：用 DSH 当前主模型，无需填写；自定义：地址、模型、Key 全部自己填',
      },
      { path: 'auxModel.agnesNote', type: 'note', text: '地址 https://apihub.agnes-ai.com/v1 · 模型 agnes-3.0-flash（中国站备选 https://api.agnes-ai.cn/v1）', modes: ['agnes'] },
      { path: 'auxModel.hostNote', type: 'note', text: '使用 DSH 宿主当前主模型，无需填写地址、模型或 Key。', modes: ['host'] },
      { path: 'auxModel.provider', label: '精读 provider', type: 'text', modes: ['custom'] },
      { path: 'auxModel.model', label: '精读模型', type: 'text', modes: ['custom'] },
      { path: 'auxModel.rpm', label: '精读频控（RPM）', type: 'number', min: 1, max: 120 },
      { path: 'auxModel.apiBase', label: 'API 地址', type: 'text', hint: '如 https://api.deepseek.com/v1；启用自定义 API 后，沉淀用的会话样本会发送到该地址', modes: ['custom'] },
      { path: 'auxModel.apiKey', label: 'API Key', type: 'password', hint: 'Agnes 模式下只填 Agnes 的 Key；保存在 DSH profile 配置中；留空/不改则保持原值', modes: ['agnes', 'custom'] },
      { path: 'auxModel.apiKeyEnv', label: 'Key 环境变量名', type: 'text', hint: '可选，如 EVOLVE_AUX_API_KEY；面板 Key 为空时从该环境变量取 Key', modes: ['custom'] },
      { path: 'approval.mode', label: '审批档位', type: 'select', options: [['tiered', '分级（推荐）'], ['all', '全部人工'], ['none', '全部自动']] },
      { path: 'approval.lowRiskAuto', label: '低危自动落库', type: 'switch', hint: '踩坑记忆、归档不需要再批准' },
      { path: 'approval.mediumRequiresConfirm', label: '中危需确认', type: 'switch' },
      { path: 'composer.dockEnabled', label: '会话审批按钮', type: 'switch', hint: '关掉后输入框下方不再显示 Evolve 快捷按钮' },
      { path: 'nativeSkills.enabled', label: '发现 DSH 原生技能', type: 'switch', hint: '在技能栏只读列出 DSH 已装技能，可导入为带版本历史的 Evolve 技能' },
      { path: 'skillAudit.nativeStaleDays', label: '官方技能过期天数', type: 'number', min: 1, max: 3650, hint: '官方技能内容超过该天数未变化会被审计标为 stale-content' },
      { path: 'skillAudit.retireGraceDays', label: '技能退役宽限（天）', type: 'number', min: 0, max: 3650 },
      { path: 'reminders.enabled', label: '待批提醒', type: 'switch', hint: '关掉后会话页 dock 不再展开待批收件箱，只保留命令小条' },
      { path: 'reminders.staleAfterHours', label: '待批超时提醒（小时）', type: 'number', min: 1, max: 720 },
      { path: 'reminders.escalateAfterDays', label: '待批升级提醒（天）', type: 'number', min: 1, max: 90, hint: '有高危提案或最老待批超过该天数时，收起的收件箱会自动重新展开' },
      { path: 'reminders.dockPollSeconds', label: 'dock 轮询间隔（秒）', type: 'number', min: 15, max: 600 },
      { path: 'volatility.enabled', label: '易过期记忆复核', type: 'switch', hint: '写入时按规则给易过期记忆打标，到期后在待批队列里请你复核（批准 = 仍有效并续期）' },
      { path: 'volatility.shortDays', label: '易过期·短期复核（天）', type: 'number', min: 1, max: 3650, hint: '版本号 / 价格 / 最好 / 模型名类记忆的复核周期' },
      { path: 'volatility.mediumDays', label: '易过期·中期复核（天）', type: 'number', min: 1, max: 3650, hint: '日期 / 链接 / 环境类记忆的复核周期' },
      { path: 'ledger.enabled', label: 'Token 账本', type: 'switch' },
      { path: 'ledger.compressToolOutputs', label: '压缩工具输出', type: 'switch' },
      { path: 'sync.enabled', label: '多设备同步', type: 'switch' },
      { path: 'sync.backend', label: '同步后端', type: 'select', options: [['none', '关闭'], ['dir', '本地目录'], ['git', 'git 工作树']] },
      { path: 'security.threatScan', label: '写入威胁扫描', type: 'switch' },
    ];

    /**
     * The settings fields shown for one auxModel mode. Pure (no React), so
     * it is unit-testable: agnes shows only the key + a read-only preset
     * note, host shows only an explanatory note, custom shows every field.
     * Unknown/missing modes fall back to agnes, the default.
     */
    function visibleSettingsFields(mode) {
      const normalized = mode === 'host' || mode === 'custom' ? mode : 'agnes';
      return SETTINGS_FIELDS.filter((field) => !field.modes || field.modes.includes(normalized));
    }

    function SettingsSection({ state, save, busy, act }) {
      const current = state.config || {};
      const [draft, setDraft] = React.useState({});
      const [auxTest, setAuxTest] = React.useState(null);
      React.useEffect(() => setDraft({}), [state.now]);
      const valueOf = (path) => (Object.hasOwn(draft, path) ? draft[path] : current[path]);
      const set = (path, value) => setDraft((prev) => ({ ...prev, [path]: value }));
      const auxMode = valueOf('auxModel.mode') || 'agnes';
      const visibleFields = visibleSettingsFields(auxMode);

      const changed = Object.fromEntries(
        Object.entries(draft).filter(([path, value]) => String(value) !== String(current[path] ?? '')),
      );

      return h(
        'div',
        { style: CARD() },
        h(
          SectionHead,
          {
            n: 6,
            tail: h('span', { style: { color: T.muted, fontSize: 11 } }, '保存后写回 profile 的 cordis.patch.yml，插件会自动重启一次。'),
          },
          `设置（${visibleFields.length} 项）`,
        ),
        h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 10 } },
          ...visibleFields.map((field) => {
            if (field.type === 'note') {
              return h(Field, { key: field.path, label: '当前预设', hint: field.hint }, h('span', { style: { fontSize: 12, color: T.textSoft } }, field.text));
            }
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
                  { value: value ?? '', style: INPUT(), onChange: (event) => set(field.path, event.target.value) },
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
                  style: INPUT(),
                  onChange: (event) => set(field.path, event.target.value === '' ? '' : Number(event.target.value)),
                }),
              );
            }
            if (field.type === 'password') {
              return h(
                Field,
                { key: field.path, label: field.label, hint: field.hint },
                h('input', {
                  type: 'password',
                  value: value ?? '',
                  autoComplete: 'off',
                  style: INPUT(),
                  onChange: (event) => set(field.path, event.target.value),
                }),
              );
            }
            return h(
              Field,
              { key: field.path, label: field.label, hint: field.hint },
              h('input', { type: 'text', value: value ?? '', style: INPUT(), onChange: (event) => set(field.path, event.target.value) }),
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
              style: BTN_PRIMARY(),
              disabled: busy || Object.keys(changed).length === 0,
              onClick: () => save(changed),
            },
            Object.keys(changed).length ? `保存 ${Object.keys(changed).length} 项` : '没有改动',
          ),
          h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => setDraft({}) }, '还原'),
          h(
            'button',
            {
              type: 'button',
              style: BTN(),
              disabled: busy || typeof act !== 'function' || auxMode === 'host',
              title: auxMode === 'host' ? '当前为 DSH 宿主模型，无自定义 API 可测试' : undefined,
              onClick: () => {
                setAuxTest(null);
                act({ action: 'aux-test', values: changed }).then((payload) => {
                  if (payload && payload.auxTest) setAuxTest(payload.auxTest);
                });
              },
            },
            '测试精读模型连接',
          ),
          auxMode === 'host' ? h('span', { style: { color: T.muted, fontSize: 12 } }, '当前为 DSH 宿主模型，无自定义 API 可测试。') : null,
          auxTest
            ? h(
                'span',
                { style: { color: auxTest.ok ? T.ok : T.error, fontSize: 12 } },
                auxTest.ok ? `连接成功：${auxTest.model} · ${auxTest.latencyMs}ms` : `连接失败：${auxTest.error}`,
              )
            : null,
        ),
      );
    }

    function SyncAndAuditSection({ state, act, busy }) {
      const sync = state.sync || {};
      const conflicts = (sync.conflicts || []).filter((c) => c.status === 'open');
      const auditRows = state.audit || [];
      const [showAudit, setShowAudit] = React.useState(false);

      return h(
        'div',
        { style: CARD() },
        h(
          SectionHead,
          {
            n: 5,
            tail: h(
              'div',
              { style: ROW },
              h('button', { type: 'button', style: BTN(), disabled: busy || !sync.enabled, onClick: () => act({ action: 'sync-push' }) }, '推送 (push)'),
              h('button', { type: 'button', style: BTN(), disabled: busy || !sync.enabled, onClick: () => act({ action: 'sync-pull' }) }, '拉取 (pull)'),
              h('button', { type: 'button', style: BTN(), disabled: busy || !sync.enabled, onClick: () => act({ action: 'sync-rollback' }) }, '同步回滚'),
            ),
          },
          `同步与审计（冲突 ${conflicts.length} · 审计 ${fmtNum(state.counts?.audit_rows ?? auditRows.length)}）`,
        ),
        h(
          'div',
          { style: { color: T.muted, fontSize: 11 } },
          sync.enabled
            ? `后端 ${sync.backend} · 策略 ${sync.conflictPolicy} · 目录 ${sync.dir || '默认'} · 上次推送 ${fmtTime(sync.state?.last_push_at)} · 上次拉取 ${fmtTime(sync.state?.last_pull_at)}`
            : '多设备同步未开启（可在下方设置里开启 sync.enabled 与 sync.backend）。',
        ),
        conflicts.length > 0
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 } },
              ...conflicts.map((c) =>
                h(
                  'div',
                  { key: c.id, style: { ...TABLE_ROW(), borderColor: T.warnBorder } },
                  h(
                    'div',
                    { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
                    h('span', { style: { color: T.warn, fontSize: 12, fontWeight: 600 } }, `冲突：${c.kind} · ${c.entity_id}`),
                    h('span', { style: { color: T.muted, fontSize: 11 } }, `ID: ${c.id}`),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    h('button', { type: 'button', style: BTN(), disabled: busy, onClick: () => act({ action: 'resolve-conflict', id: c.id, choice: 'keep-local' }) }, '保留本地'),
                    h('button', { type: 'button', style: BTN_PRIMARY(), disabled: busy, onClick: () => act({ action: 'resolve-conflict', id: c.id, choice: 'keep-remote' }) }, '采用远端'),
                  ),
                ),
              ),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 6 } },
          h('span', { style: { color: T.textSoft, fontSize: 12, fontWeight: 600 } }, `最近审计记录（${auditRows.length}）`),
          h('button', { type: 'button', style: BTN(), onClick: () => setShowAudit(!showAudit) }, showAudit ? '收起审计' : '展开审计'),
        ),
        showAudit
          ? auditRows.length === 0
            ? h('span', { style: MUTED() }, '暂无审计记录。')
            : h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 240, overflowY: 'auto' } },
                ...auditRows.map((row, index) =>
                  h(
                    'div',
                    { key: row.id || `aud_${index}`, style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, padding: '4px 8px', borderRadius: 6, background: T.bg3, flexWrap: 'wrap' } },
                    h('span', { style: { color: T.muted, fontFamily: FONT_MONO, flexShrink: 0, whiteSpace: 'nowrap' } }, fmtTime(row.at)),
                    h(Badge, null, String(row.actor ?? 'system')),
                    h('span', { style: { color: T.textSoft, fontWeight: 600 } }, String(row.action ?? '')),
                    h('span', { style: { color: T.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${row.targetKind ?? ''}:${row.targetId ?? ''}${row.note ? ` · ${row.note}` : ''}`),
                  ),
                ),
              )
          : null,
      );
    }

    function HelpSection() {
      const [open, setOpen] = React.useState(false);
      const commands = [
        ['/evolve', '打印编号队列'],
        ['/evolve 1', '批准 #1'],
        ['/evolve reject 2', '拒绝 #2'],
        ['/evolve rollback 1', '撤销最近一次已应用的变更'],
        ['/evolve status', '健康快照'],
        ['/evolve recall <词>', '0-token 检索当前项目记忆'],
        ['/evolve audit [条数]', '查看最近审计记录'],
        ['/evolve pin|unpin <id|技能>', '固定或取消固定记忆/技能'],
        ['/evolve scheduler [run|pause|resume]', '巡检控制'],
        ['/evolve sync [push|pull|rollback|resolve]', '多设备同步'],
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
        { style: CARD() },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          h('span', { style: { color: T.textSoft, fontSize: 13, fontWeight: 600 } }, '命令与工具速查'),
          h('button', { type: 'button', style: BTN(), onClick: () => setOpen(!open) }, open ? '收起' : '展开'),
        ),
        open
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 6 } },
                ...commands.map(([cmd, desc]) => h('div', { key: cmd, style: { fontSize: 12, color: T.textSoft } }, h('code', { style: CODE() }, cmd), h('span', { style: MUTED() }, ` — ${desc}`))),
              ),
              h('div', { style: { color: T.muted, fontSize: 12 } }, 'Agent 侧工具：'),
              h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))', gap: 6 } },
                ...tools.map(([tool, desc]) => h('div', { key: tool, style: { fontSize: 12, color: T.textSoft } }, h('code', { style: CODE() }, tool), h('span', { style: MUTED() }, ` — ${desc}`))),
              ),
            )
          : null,
      );
    }

    function AutonomyBar({ state, save, busy }) {
      const cfg = state.config || {};
      const mode = cfg['approval.mode'];
      const lowAuto = Boolean(cfg['approval.lowRiskAuto']);
      const medConfirm = cfg['approval.mediumRequiresConfirm'] !== false;
      const activePreset =
        mode === 'none' || (lowAuto && !medConfirm)
          ? 'autopilot'
          : mode === 'all' || !lowAuto
            ? 'strict'
            : 'balanced';
      const presets = [
        {
          id: 'autopilot',
          label: '全自动进化',
          title: '低/中危自动静默落库与优胜劣汰，仅物理删除与固定项需确认',
          patch: { 'approval.mode': 'none', 'approval.lowRiskAuto': true, 'approval.mediumRequiresConfirm': false },
        },
        {
          id: 'balanced',
          label: '平衡',
          title: '记忆与偏好自动落库，技能新建/合并需确认',
          patch: { 'approval.mode': 'tiered', 'approval.lowRiskAuto': true, 'approval.mediumRequiresConfirm': true },
        },
        {
          id: 'strict',
          label: '严格审批',
          title: '所有变更均需人工确认',
          patch: { 'approval.mode': 'all', 'approval.lowRiskAuto': false, 'approval.mediumRequiresConfirm': true },
        },
      ];
      return h(
        'div',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 4, background: T.bg0, padding: 3, borderRadius: 9, border: `1px solid ${T.borderSoft}` } },
        ...presets.map((preset) => {
          const active = activePreset === preset.id;
          return h(
            'button',
            {
              key: preset.id,
              type: 'button',
              title: preset.title,
              disabled: busy || active,
              onClick: () => save(preset.patch),
              style: {
                font: 'inherit',
                fontSize: 11,
                fontWeight: active ? 700 : 500,
                padding: '2px 9px',
                borderRadius: 6,
                border: active ? `1px solid ${T.okBorder}` : '1px solid transparent',
                background: active ? T.okBg : 'transparent',
                color: active ? T.ok : T.secondary,
                cursor: active ? 'default' : 'pointer',
                whiteSpace: 'nowrap',
              },
            },
            preset.label,
          );
        }),
      );
    }

    function KnowledgeTab({ state, act, busy }) {
      const [sub, setSub] = React.useState('memories');
      const memCount = Number(state.counts?.memories_active ?? (state.memories || []).length);
      const skillCount = Number(state.counts?.skills_active ?? (state.skills || []).length);
      const pill = (id, label) =>
        h(
          'button',
          {
            key: id,
            type: 'button',
            onClick: () => setSub(id),
            style: sub === id ? BTN_PRIMARY() : BTN(),
          },
          label,
        );
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('div', { style: ROW }, pill('memories', `记忆（${memCount}）`), pill('skills', `技能（${skillCount}）`)),
        sub === 'memories'
          ? h(MemoriesSection, { state, act, busy })
          : h(SkillsSection, { state, act, busy }),
      );
    }

    /* ------------------------------------------------------------------ */
    /* page                                                               */
    /* ------------------------------------------------------------------ */
    function EvolveSettings() {
      const panel = usePanel();
      useHostTheme();
      const [tab, setTab] = React.useState('evolve');
      const state = panel.state;

      if (panel.offline || (!state && !panel.error)) {
        return h(
          'div',
          { style: PANEL() },
          h('span', { style: { color: T.secondary, fontSize: 13 } }, 'Evolve 面板未连接（插件可能正在重启，或当前 profile 没有 Web 服务）。'),
          panel.error ? h('span', { style: { color: T.error, fontSize: 12, fontFamily: FONT_MONO } }, `原因：${panel.error}`) : null,
          h('button', { type: 'button', style: { ...BTN(), alignSelf: 'flex-start' }, onClick: () => panel.load() }, '重试'),
        );
      }
      if (!state) {
        return h('div', { style: PANEL() }, h('span', { style: MUTED() }, panel.error || '加载中…'));
      }

      const pendingCount = Number(state.counts?.pending ?? (state.proposals || []).length);
      const knowledgeCount = Number(state.counts?.memories_active ?? 0) + Number(state.counts?.skills_active ?? 0);
      const tabs = [
        { id: 'evolve', label: pendingCount > 0 ? `自进化 · ${pendingCount} 待确认` : '自进化' },
        { id: 'knowledge', label: `知识库 (${knowledgeCount})` },
        { id: 'advanced', label: '高级' },
      ];

      return h(
        'div',
        { style: PANEL() },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              background: T.bg2,
              border: `1px solid ${T.border}`,
              borderRadius: 12,
              padding: '10px 14px',
            },
          },
          h('span', { style: { width: 4, height: 20, borderRadius: 2, background: GRAD_HEAD() } }),
          h('h2', { style: { margin: 0, fontSize: 16, fontWeight: 700, color: T.text } }, 'Evolve'),
          h(AutonomyBar, { state, save: panel.save, busy: panel.busy }),
          h('span', { style: { flex: 1 } }),
          h('button', { type: 'button', style: { ...BTN(), flexShrink: 0 }, disabled: panel.busy, onClick: () => panel.load() }, panel.busy ? '处理中…' : '刷新'),
        ),
        panel.notice || panel.error
          ? h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '6px 12px',
                  borderRadius: 8,
                  background: panel.error ? T.errorBg : T.okBg,
                  border: `1px solid ${panel.error ? T.errorBorder : T.okBorder}`,
                },
              },
              panel.notice ? h('span', { style: { color: T.ok, fontSize: 12 } }, panel.notice) : null,
              panel.error ? h('span', { style: { color: T.error, fontSize: 12 } }, panel.error) : null,
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap', borderBottom: `1px solid ${T.borderSoft}`, paddingBottom: 8 } },
          ...tabs.map((item) => {
            const active = tab === item.id;
            return h(
              'button',
              {
                key: item.id,
                type: 'button',
                onClick: () => setTab(item.id),
                style: {
                  font: 'inherit',
                  fontSize: 12,
                  fontWeight: active ? 700 : 500,
                  padding: '5px 14px',
                  borderRadius: 8,
                  border: `1px solid ${active ? T.primary : T.borderSoft}`,
                  background: active ? T.primaryBg : T.bg1,
                  color: active ? T.primary : T.secondary,
                  cursor: 'pointer',
                },
              },
              item.label,
            );
          }),
        ),
        tab === 'evolve'
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
              pendingCount > 0 ? h(QueueSection, { state, act: panel.act, busy: panel.busy }) : null,
              h(Overview, { state, act: panel.act }),
            )
          : null,
        tab === 'knowledge'
          ? h(KnowledgeTab, { state, act: panel.act, busy: panel.busy })
          : null,
        tab === 'advanced'
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
              h(SettingsSection, { state, save: panel.save, busy: panel.busy, act: panel.act }),
              h(SyncAndAuditSection, { state, act: panel.act, busy: panel.busy }),
              h(HelpSection, null),
            )
          : null,
      );
    }

    /* ------------------------------------------------------------------ */
    /* composer chips                                                     */
    /* ------------------------------------------------------------------ */
    const CHIPS = [
      { id: 'queue', label: '队列', draft: '/evolve', tone: 'info' },
      { id: 'approve-1', label: '批准 #1', draft: '/evolve 1', tone: 'ok' },
      { id: 'approve-2', label: '批准 #2', draft: '/evolve 2', tone: 'info' },
      { id: 'reject-1', label: '拒绝 #1', draft: '/evolve reject 1', tone: 'error' },
      { id: 'status', label: '状态', draft: '/evolve status', tone: 'info' },
    ];

    function chipTones() {
      return {
        info: { color: T.primarySoft, border: T.borderStrong, bg: T.bg0 },
        ok: { color: T.ok, border: T.okBorder, bg: T.okBg },
        error: { color: T.error, border: T.errorBorder, bg: T.bg0 },
      };
    }
    function chipStyleFor(tone) {
      const tones = chipTones();
      const t = tones[tone] || tones.info;
      return {
        font: 'inherit',
        fontSize: 12,
        fontWeight: 600,
        cursor: 'pointer',
        padding: '3px 12px',
        borderRadius: 999,
        border: `1px solid ${t.border}`,
        background: t.bg,
        color: t.color,
        whiteSpace: 'nowrap',
      };
    }

    const dockRowStyle = () => ({
      display: 'flex',
      alignItems: 'center',
      gap: 6,
      padding: '5px 10px',
      borderRadius: 10,
      background: T.bg3,
      border: `1px solid ${T.border}`,
    });
    const DOCK_LABEL = () => ({ color: T.secondary, fontSize: 12, fontWeight: 600, marginRight: 2 });

    const KIND_LABELS = {
      memory_write: '记忆写入',
      memory_update: '记忆更新',
      memory_merge: '记忆合并',
      memory_archive: '记忆归档',
      physical_delete: '永久删除',
      skill_create: '技能新建',
      skill_update: '技能更新',
      skill_rewrite: '技能重写',
      skill_delete: '技能删除',
      skill_review: '技能审计',
      native_skill_review: '官方技能审计',
      native_skill_retire: '官方技能退役',
    };
    const RISK_LABELS = { high: '高危', medium: '中危', low: '低危' };
    const fmtAge = (minutes) => {
      const mins = Math.max(0, Math.round(Number(minutes) || 0));
      if (mins < 1) return '<1m';
      if (mins < 60) return `${mins}m`;
      const hours = Math.floor(mins / 60);
      if (hours < 24) return `${hours}h ${mins % 60}m`;
      return `${Math.floor(hours / 24)}d ${hours % 24}h`;
    };

    /* ------------------------------------------------------------------ */
    /* Floating ball: draggable, resizable, persisted.                     */
    /*                                                                     */
    /* Position/size are per-device UI preferences, so they live in        */
    /* localStorage — deliberately NOT in the plugin config: writing a     */
    /* config field goes through configEditor, which restarts the plugin   */
    /* (see savePanelConfig), so persisting on every drag-end would        */
    /* restart the plugin mid-conversation. localStorage survives          */
    /* restarts and never touches the config. The ball's default spot is   */
    /* the right edge, vertically centred — clear of the composer's        */
    /* submit button, which the old bottom-right spot used to cover.       */
    /* ------------------------------------------------------------------ */
    const BALL_KEY = 'evolve-dock-ball';
    const BALL_MIN_SIZE = 32;
    const BALL_MAX_SIZE = 72;
    const BALL_DEFAULT_SIZE = 44;
    const BALL_MARGIN = 16;
    const BALL_DRAG_THRESHOLD_PX = 4;

    const viewportWidth = () => {
      try {
        return typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : null;
      } catch {
        return null;
      }
    };
    const viewportHeight = () => {
      try {
        return typeof window !== 'undefined' && Number.isFinite(window.innerHeight) ? window.innerHeight : null;
      } catch {
        return null;
      }
    };

    function clampBallSize(size) {
      const n = Number(size);
      if (!Number.isFinite(n)) return BALL_DEFAULT_SIZE;
      return Math.min(BALL_MAX_SIZE, Math.max(BALL_MIN_SIZE, Math.round(n)));
    }

    function clampBallPosition(x, y, size, vw, vh) {
      const s = clampBallSize(size);
      const left = Number.isFinite(vw) ? Math.min(Math.max(0, x), Math.max(0, vw - s)) : Math.max(0, x);
      const top = Number.isFinite(vh) ? Math.min(Math.max(0, y), Math.max(0, vh - s)) : Math.max(0, y);
      return { x: left, y: top };
    }

    /** Default spot: right edge, vertically centred, clear of the submit button. */
    function defaultBallPosition(vw, vh, size) {
      const s = clampBallSize(size);
      return {
        x: Math.max(0, vw - s - BALL_MARGIN),
        y: Math.max(0, Math.round(vh / 2 - s / 2)),
      };
    }

    /** Pointer moved far enough to count as a drag (otherwise it is a tap). */
    function dragMoved(dx, dy) {
      return Math.hypot(dx, dy) >= BALL_DRAG_THRESHOLD_PX;
    }

    function readBallPrefs() {
      try {
        if (typeof localStorage === 'undefined') return null;
        const raw = localStorage.getItem(BALL_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        const size = clampBallSize(parsed.size);
        const x = parsed.x == null ? NaN : Number(parsed.x);
        const y = parsed.y == null ? NaN : Number(parsed.y);
        return { x: Number.isFinite(x) ? x : null, y: Number.isFinite(y) ? y : null, size };
      } catch {
        return null;
      }
    }

    function writeBallPrefs(prefs) {
      try {
        if (typeof localStorage === 'undefined') return;
        localStorage.setItem(BALL_KEY, JSON.stringify(prefs));
      } catch {
        /* storage unavailable (private mode, etc.): the ball still works */
        /* for this session, it just will not remember its spot. */
      }
    }

    /** First-render ball state: saved spot (clamped to this viewport), else the default. */
    function initialBallState() {
      const saved = readBallPrefs();
      const size = clampBallSize(saved?.size);
      const vw = viewportWidth();
      const vh = viewportHeight();
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) && vw && vh) {
        return { ...clampBallPosition(saved.x, saved.y, size, vw, vh), size };
      }
      if (vw && vh) return { ...defaultBallPosition(vw, vh, size), size };
      return { x: null, y: null, size };
    }

    /**
     * Conversation-page approval inbox. With nothing pending it idles as a
     * 44px floating ball (tap for the command chips); when proposals are
     * waiting it pops open into approval cards whose 批准/拒绝 buttons call
     * the same action route as the settings page — no settings trip, no slash
     * command to type. It polls the snapshot so proposals created by the
     * patrol mid-session surface on their own. With reminders off it keeps
     * only the legacy slim command strip.
     */
    function EvolveDock(props) {
      const actions = props && props.inputActions;
      const setDraft = actions && typeof actions.setDraft === 'function' ? actions.setDraft : null;
      const [dockEnabled, setDockEnabled] = React.useState(true);
      const [snapshot, setSnapshot] = React.useState(null);
      const [loaded, setLoaded] = React.useState(false);
      const [showCommands, setShowCommands] = React.useState(false);
      const [collapsed, setCollapsed] = React.useState(false);
      const [confirmId, setConfirmId] = React.useState(null);
      const [busyId, setBusyId] = React.useState(null);
      const [pollSeconds, setPollSeconds] = React.useState(60);
      // Floating-ball placement (x/y are left/top px, null = default spot).
      // These hooks come after the eight above so the existing hook order
      // in the unit tests is unchanged.
      const [ball, setBallState] = React.useState(initialBallState);
      const dragRef = React.useRef(null);
      const suppressClickRef = React.useRef(false);
      const lastTotalRef = React.useRef(0);
      const confirmTimerRef = React.useRef(null);
      const loadRef = React.useRef(null);

      const load = React.useCallback(() => {
        return fetch(STATE_ROUTE, { headers: { accept: 'application/json' } })
          .then((response) => (response.ok ? response.json() : null))
          .then((payload) => {
            if (!payload || !payload.ok) return;
            const total = (payload.proposals || []).length;
            if (total > lastTotalRef.current || payload.reminders?.escalated) setCollapsed(false);
            // Everything handled: drop back to the standby ball instead of
            // leaving the command row open.
            if (total === 0 && lastTotalRef.current > 0) setShowCommands(false);
            lastTotalRef.current = total;
            const poll = Number(payload.config?.['reminders.dockPollSeconds']);
            if (Number.isFinite(poll) && poll >= 15 && poll <= 600) setPollSeconds(poll);
            setSnapshot(payload);
            setLoaded(true);
            // Keep this setter last: it is the opt-out switch for the dock.
            setDockEnabled(payload.config?.['composer.dockEnabled'] !== false);
          })
          .catch(() => {});
      }, []);
      loadRef.current = load;

      // The dock follows the same snapshot as the settings panel. A failed or
      // unfinished fetch keeps it visible (opt-out, never opt-in), so a brief
      // Host hiccup never silently hides the approval controls.
      React.useEffect(() => {
        load();
      }, [load]);

      React.useEffect(() => {
        const timer = setInterval(() => {
          if (loadRef.current) loadRef.current();
        }, pollSeconds * 1000);
        if (timer && typeof timer.unref === 'function') timer.unref();
        const onFocus = () => {
          if (loadRef.current) loadRef.current();
        };
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('focus', onFocus);
        }
        return () => {
          clearInterval(timer);
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onFocus);
          }
        };
      }, [pollSeconds]);

      // Floating-ball drag + resize, same pattern as prompt-whale: window
      // pointermove/pointerup so a drag keeps tracking outside the ball,
      // pointer events (not mouse events) so touch works too. A press under
      // the 4px threshold is a tap, not a drag. Position/size persist to
      // localStorage only when the pointer is released, never mid-drag.
      React.useEffect(() => {
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        const onMove = (event) => {
          const drag = dragRef.current;
          if (!drag) return;
          const dx = (event?.clientX ?? 0) - drag.startX;
          const dy = (event?.clientY ?? 0) - drag.startY;
          if (!drag.moved && !dragMoved(dx, dy)) return;
          drag.moved = true;
          let next;
          if (drag.kind === 'move') {
            const vw = viewportWidth();
            const vh = viewportHeight();
            const pos =
              vw && vh
                ? clampBallPosition(drag.originX + dx, drag.originY + dy, drag.originSize, vw, vh)
                : { x: Math.max(0, drag.originX + dx), y: Math.max(0, drag.originY + dy) };
            next = { ...pos, size: drag.originSize };
          } else {
            // Resize from the grip: grow/shrink with the larger axis, like prompt-whale.
            next = { x: drag.originX, y: drag.originY, size: clampBallSize(Math.round(drag.originSize + Math.max(dx, dy))) };
          }
          drag.final = next;
          setBallState(next);
        };
        const onUp = () => {
          const drag = dragRef.current;
          if (!drag) return;
          dragRef.current = null;
          if (!drag.moved) return;
          if (drag.final) writeBallPrefs(drag.final);
          // The pointerup after a drag must not also fire the ball's click.
          suppressClickRef.current = true;
          setTimeout(() => {
            suppressClickRef.current = false;
          }, 350);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        return () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
        };
      }, []);

      useHostTheme();
      ensureDockKeyframes();

      if (!setDraft || !dockEnabled) return null;

      const send = (draft) => {
        try {
          setDraft(draft);
        } catch {
          /* nothing to show */
        }
      };

      const decide = (proposal, action) => {
        if (action === 'approve' && proposal.risk === 'high' && confirmId !== proposal.id) {
          setConfirmId(proposal.id);
          if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
          confirmTimerRef.current = setTimeout(() => setConfirmId(null), 3000);
          if (confirmTimerRef.current && typeof confirmTimerRef.current.unref === 'function') confirmTimerRef.current.unref();
          return;
        }
        setConfirmId(null);
        setBusyId(proposal.id);
        fetch(ACTION_ROUTE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action, id: proposal.id }),
        })
          .then((response) => response.json())
          .catch(() => null)
          .then(() => {
            setBusyId(null);
            load();
          });
      };

      /** Begin a ball move ('move') or resize ('resize') drag from a pointerdown. */
      const startBallDrag = (event, kind) => {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        const vw = viewportWidth();
        const vh = viewportHeight();
        const origin =
          ball.x == null || ball.y == null
            ? vw && vh
              ? defaultBallPosition(vw, vh, ball.size)
              : { x: 0, y: 0 }
            : { x: ball.x, y: ball.y };
        dragRef.current = {
          kind,
          startX: event?.clientX ?? 0,
          startY: event?.clientY ?? 0,
          originX: origin.x,
          originY: origin.y,
          originSize: ball.size,
          moved: false,
          final: null,
        };
      };

      /** Back to the default spot and size (right edge, centred, 44px). */
      const resetBall = () => {
        const vw = viewportWidth();
        const vh = viewportHeight();
        const size = BALL_DEFAULT_SIZE;
        const next = vw && vh ? { ...defaultBallPosition(vw, vh, size), size } : { x: null, y: null, size };
        setBallState(next);
        writeBallPrefs(next);
      };

      const chipsRow = (extra) =>
        h(
          'div',
          { style: { ...dockRowStyle(), animation: DOCK_ENTER }, 'data-evolve': 'dock' },
          h('span', { style: DOCK_LABEL() }, 'Evolve'),
          ...CHIPS.map((chip) =>
            h('button', { key: chip.id, type: 'button', title: chip.draft, style: chipStyleFor(chip.tone), onClick: () => send(chip.draft) }, chip.label),
          ),
          ...(extra ? [extra] : []),
        );

      // Before the first snapshot arrives, keep the legacy chip row so the
      // approval controls never flash away during load.
      if (!loaded) return chipsRow(null);

      const proposals = snapshot?.proposals ?? [];
      const remindersOn = snapshot?.config?.['reminders.enabled'] !== false;

      if (proposals.length === 0 || !remindersOn) {
        if (showCommands) {
          return chipsRow(
            h(
              'div',
              { key: 'dock-commands-extra', style: { display: 'flex', gap: 6 } },
              h('button', { key: 'hide-commands', type: 'button', style: chipStyleFor('info'), onClick: () => setShowCommands(false) }, '收起'),
              h(
                'button',
                { key: 'reset-ball', type: 'button', style: chipStyleFor('info'), title: '把悬浮球放回右侧中间、恢复默认大小', onClick: resetBall },
                '复位位置',
              ),
            ),
          );
        }
        // Reminders off keeps the legacy slim strip (command entry only, no
        // inbox). Reminders on idles as a floating ball that takes no row:
        // tap it for the commands, and it comes back once approvals clear.
        if (!remindersOn) {
          return h(
            'div',
            { style: { ...dockRowStyle(), animation: DOCK_ENTER }, 'data-evolve': 'dock' },
            h('span', { style: DOCK_LABEL() }, 'Evolve'),
            h('button', { key: 'show-commands', type: 'button', style: chipStyleFor('info'), onClick: () => setShowCommands(true) }, '命令'),
          );
        }
        // Standby ball: draggable, resizable via its corner grip, and parked
        // at the right edge, vertically centred, by default — the old
        // bottom-right spot sat on top of the composer's submit button.
        // No saved spot / unknown viewport falls back to CSS positioning
        // (right edge, centred) instead of pixel coordinates.
        const ballPositionStyle =
          ball.x == null || ball.y == null
            ? { right: BALL_MARGIN, top: '50%', transform: 'translateY(-50%)' }
            : { left: ball.x, top: ball.y };
        return h(
          'div',
          { style: { display: 'flex', justifyContent: 'flex-end' }, 'data-evolve': 'dock' },
          h(
            'div',
            {
              key: 'dock-ball-wrap',
              style: {
                position: 'fixed',
                ...ballPositionStyle,
                width: ball.size,
                height: ball.size,
                zIndex: 50,
                animation: DOCK_ENTER,
              },
            },
            h(
              'button',
              {
                key: 'dock-ball',
                type: 'button',
                title: 'Evolve 命令（按住拖动可移动，右下角可调大小）',
                'aria-label': 'Evolve 命令',
                style: {
                  width: '100%',
                  height: '100%',
                  borderRadius: '50%',
                  border: `1px solid ${T.borderStrong}`,
                  background: T.bg2,
                  color: T.primary,
                  fontSize: Math.max(14, Math.round(ball.size * 0.45)),
                  fontWeight: 700,
                  lineHeight: `${ball.size}px`,
                  textAlign: 'center',
                  cursor: 'grab',
                  padding: 0,
                  boxShadow: '0 4px 16px rgba(0,0,0,0.35)',
                  touchAction: 'none',
                  userSelect: 'none',
                },
                onPointerDown: (event) => startBallDrag(event, 'move'),
                onClick: () => {
                  if (suppressClickRef.current) return;
                  setShowCommands(true);
                },
              },
              'E',
            ),
            h(
              'span',
              {
                key: 'dock-ball-grip',
                role: 'button',
                'aria-label': '调整悬浮球大小',
                title: '拖动调整大小',
                style: {
                  position: 'absolute',
                  right: -5,
                  bottom: -5,
                  width: 16,
                  height: 16,
                  borderRadius: '50%',
                  border: `1px solid ${T.borderStrong}`,
                  background: T.bg1,
                  color: T.primarySoft,
                  fontSize: 10,
                  lineHeight: '14px',
                  textAlign: 'center',
                  cursor: 'nwse-resize',
                  touchAction: 'none',
                  userSelect: 'none',
                },
                onPointerDown: (event) => {
                  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
                  startBallDrag(event, 'resize');
                },
              },
              '↘',
            ),
          ),
        );
      }

      if (collapsed) {
        return h(
          'div',
          { style: { ...dockRowStyle(), animation: DOCK_ENTER }, 'data-evolve': 'dock' },
          h('span', { style: DOCK_LABEL() }, 'Evolve'),
          h(
            'button',
            { key: 'pending-badge', type: 'button', style: chipStyleFor(snapshot?.reminders?.escalated ? 'error' : 'ok'), onClick: () => setCollapsed(false) },
            `待批 ${proposals.length}`,
          ),
        );
      }

      const visible = proposals.slice(0, 5);
      const cardStyle = {
        border: `1px solid ${T.border}`,
        borderRadius: 10,
        padding: '6px 10px',
        background: T.bg0,
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      };
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, animation: DOCK_ENTER }, 'data-evolve': 'dock' },
        h(
          'div',
          { style: dockRowStyle() },
          h('span', { style: DOCK_LABEL() }, 'Evolve'),
          h('span', { style: { fontSize: 12, color: T.text, fontWeight: 600 } }, `待批 ${proposals.length} 条`),
          snapshot?.reminders?.overdueCount
            ? h('span', { style: { fontSize: 12, color: T.warn } }, `其中 ${snapshot.reminders.overdueCount} 条已超时`)
            : null,
          h('span', { style: { flex: 1 } }),
          h('button', { key: 'collapse', type: 'button', style: chipStyleFor('info'), onClick: () => setCollapsed(true) }, '收起'),
        ),
        ...visible.map((proposal) =>
          h(
            'div',
            { key: proposal.id, style: cardStyle },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
              h('span', { style: { fontSize: 12, fontWeight: 700, color: T.text } }, `#${proposal.index} ${KIND_LABELS[proposal.kind] ?? proposal.kind}`),
              h('span', { style: { fontSize: 11, color: proposal.risk === 'high' ? T.error : T.secondary } }, RISK_LABELS[proposal.risk] ?? proposal.risk),
              h('span', { style: { fontSize: 11, color: T.secondary } }, `已等 ${fmtAge(proposal.ageMinutes)}`),
            ),
            h('div', { style: { fontSize: 12, color: T.secondary, wordBreak: 'break-word' } }, proposal.summary),
            h(
              'div',
              { style: { display: 'flex', gap: 6 } },
              h(
                'button',
                {
                  key: 'approve',
                  type: 'button',
                  disabled: busyId === proposal.id,
                  style: chipStyleFor(confirmId === proposal.id ? 'error' : 'ok'),
                  onClick: () => decide(proposal, 'approve'),
                },
                confirmId === proposal.id ? '确认批准？' : '批准',
              ),
              h(
                'button',
                { key: 'reject', type: 'button', disabled: busyId === proposal.id, style: chipStyleFor('error'), onClick: () => decide(proposal, 'reject') },
                '拒绝',
              ),
            ),
          ),
        ),
        proposals.length > visible.length
          ? h('div', { style: { fontSize: 12, color: T.secondary, padding: '0 4px' } }, `还有 ${proposals.length - visible.length} 条，去设置页看全部`)
          : null,
      );
    }

    /* ------------------------------------------------------------------ */
    /* registration                                                       */
    /* ------------------------------------------------------------------ */
    return {
      inject: ['slots'],
      // Pure helper, exposed for unit tests (the settings page itself uses
      // it through SettingsSection).
      visibleSettingsFields,
      // Floating-ball geometry + persistence, exposed for unit tests.
      dockBall: {
        BALL_KEY,
        BALL_MIN_SIZE,
        BALL_MAX_SIZE,
        BALL_DEFAULT_SIZE,
        BALL_DRAG_THRESHOLD_PX,
        clampBallSize,
        clampBallPosition,
        defaultBallPosition,
        dragMoved,
        readBallPrefs,
        writeBallPrefs,
      },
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
