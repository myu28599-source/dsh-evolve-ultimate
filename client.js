/**
 * Client half: a compact composer-dock entry for the approval queue.
 *
 * It deliberately does not read Host state or open its own channel. Every chip
 * writes a `/evolve …` line into the composer through the official
 * `inputActions.setDraft` API, so the Host command stays the single authority
 * and the keyboard flow is unchanged (fill, then Enter). When that API is not
 * present the component renders nothing rather than guessing at DOM.
 */
window.__ModuleLoader__.load({
  id: 'dsh-evolve-ultimate',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const CHIPS = [
      { id: 'queue', label: '队列', draft: '/evolve' },
      { id: 'approve-1', label: '批准 #1', draft: '/evolve 1' },
      { id: 'approve-2', label: '批准 #2', draft: '/evolve 2' },
      { id: 'reject-1', label: '拒绝 #1', draft: '/evolve reject 1' },
      { id: 'status', label: '状态', draft: '/evolve status' },
    ];

    const rowStyle = {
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
      const [flash, setFlash] = React.useState(null);
      const actions = props && props.inputActions;
      const setDraft = actions && typeof actions.setDraft === 'function' ? actions.setDraft : null;
      if (!setDraft) return null;

      const send = (draft) => {
        try {
          setDraft(draft);
          setFlash(draft);
        } catch {
          setFlash(null);
        }
      };

      return h(
        'div',
        { style: rowStyle, 'data-evolve': 'dock' },
        h('span', { style: { opacity: 0.65 } }, 'Evolve'),
        ...CHIPS.map((chip) =>
          h(
            'button',
            { key: chip.id, type: 'button', title: chip.draft, style: chipStyle, onClick: () => send(chip.draft) },
            chip.label,
          ),
        ),
        flash ? h('span', { style: { opacity: 0.6 } }, `已填入 ${flash}，按 Enter 执行`) : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register({ name: 'conversation.composer.dock', id: 'evolve-approval', order: 40 }, EvolveDock),
        );
      },
    };
  },
});
