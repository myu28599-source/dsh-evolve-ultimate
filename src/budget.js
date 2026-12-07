/**
 * Injection budget: character-count packing with three degradation tiers.
 *
 * The rendered block is deliberately stable — same items, same order, same
 * text for the same content hashes — so it does not invalidate the provider's
 * prompt cache every step.
 */

const ELLIPSIS = '…';

function renderEntry(entry, bodyLimit) {
  const body = bodyLimit == null ? entry.body : truncate(entry.body, bodyLimit);
  const tag = entry.kind ? `${entry.kind}｜` : '';
  // The note rides after the (possibly truncated) body, so a verify-first
  // warning can never be cut away by the budget ladder.
  const note = entry.note ? ` ${entry.note}` : '';
  return `- ${tag}${entry.title}：${body}${note}`;
}

function truncate(text, limit) {
  if (!limit || text.length <= limit) return text;
  if (limit <= 1) return ELLIPSIS;
  return text.slice(0, limit - 1) + ELLIPSIS;
}

function measure(entries, bodyLimit) {
  if (entries.length === 0) return 0;
  return entries.map((entry) => renderEntry(entry, bodyLimit)).join('\n').length;
}

/**
 * @param {Array<{id:string,title:string,body:string,kind?:string,score?:number,pinned?:boolean}>} candidates
 * @param {object} cfg normalised config
 * @returns {{text:string, items:object[], chars:number, tier:number, dropped:number, truncated:boolean}}
 */
export function packInjection(candidates, cfg) {
  const { budgetChars, hardCapChars, maxItems, tiers } = cfg.inject;
  const entries = [...candidates]
    .sort((a, b) => {
      if (Boolean(b.pinned) !== Boolean(a.pinned)) return a.pinned ? -1 : 1;
      return (b.score ?? 0) - (a.score ?? 0) || String(a.id).localeCompare(String(b.id));
    })
    .slice(0, Math.max(1, maxItems))
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind ?? '',
      title: String(entry.title ?? '').trim(),
      body: String(entry.body ?? '').trim(),
      note: entry.note ? String(entry.note) : null,
      pinned: Boolean(entry.pinned),
      score: entry.score ?? 0,
    }));

  if (entries.length === 0) {
    return { text: '', items: [], chars: 0, tier: 0, dropped: 0, truncated: false };
  }

  const full = measure(entries, null);
  if (full <= budgetChars) {
    return {
      text: entries.map((entry) => renderEntry(entry, null)).join('\n'),
      items: entries.map((entry) => ({ ...entry, truncated: false })),
      chars: full,
      tier: 0,
      dropped: 0,
      truncated: false,
    };
  }

  const ratio = Math.min(1, full / Math.max(1, budgetChars));
  const ladder = [...tiers].sort((a, b) => a.at - b.at);
  let tierIndex = ladder.findIndex((tier) => ratio <= tier.at);
  if (tierIndex < 0) tierIndex = ladder.length - 1;
  const tier = ladder[tierIndex] ?? { at: 1, keep: 0.15 };

  let kept = entries.map((entry) => ({ ...entry, bodyLimit: Math.max(24, Math.floor(entry.body.length * tier.keep)) }));
  let chars = measureWithLimits(kept);

  let dropped = 0;
  while (chars > hardCapChars && kept.length > 1) {
    kept = kept.slice(0, -1);
    dropped += 1;
    chars = measureWithLimits(kept);
  }
  if (chars > hardCapChars && kept.length === 1) {
    const overflow = chars - hardCapChars;
    const current = kept[0].bodyLimit ?? kept[0].body.length;
    kept[0] = { ...kept[0], bodyLimit: Math.max(12, current - overflow - 2) };
    chars = measureWithLimits(kept);
  }

  const text = kept.map((entry) => renderEntry(entry, entry.bodyLimit)).join('\n');
  return {
    text,
    items: kept.map(({ bodyLimit, ...rest }) => ({ ...rest, truncated: bodyLimit != null && bodyLimit < rest.body.length })),
    chars: text.length,
    tier: tierIndex,
    dropped,
    truncated: true,
  };
}

function measureWithLimits(entries) {
  if (entries.length === 0) return 0;
  return entries.map((entry) => renderEntry(entry, entry.bodyLimit)).join('\n').length;
}
