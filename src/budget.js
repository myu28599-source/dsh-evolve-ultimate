/**
 * Injection budget: character-count packing.
 *
 * The rendered block is deliberately stable — same items, same order, same
 * text for the same content hashes — so it does not invalidate the provider's
 * prompt cache every step.
 *
 * Degradation policy: a memory the model can read to the end is worth more
 * than five memories cut at the first line. So the ladder prefers *keeping
 * whole entries* and *dropping whole low-priority entries* over shredding
 * every body into fragments. Only the single entry that is forced to give
 * up its budget share is truncated.
 */

const ELLIPSIS = '…';
/** Below this many characters an entry cannot be rendered at all. */
const MIN_USABLE_BODY = 120;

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
  const { budgetChars, hardCapChars, maxItems } = cfg.inject;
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

  // Greedy: take whole entries in priority order until the budget is used up.
  // The entry that cannot be taken whole is truncated to the remaining room
  // and nothing after it is kept — a fully readable memory beats five stubs.
  const kept = [];
  let chars = 0;
  let truncated = false;
  let dropped = 0;

  for (const entry of entries) {
    const next = chars + (kept.length > 0 ? 1 : 0) + measure([entry], null);
    if (next <= budgetChars) {
      kept.push({ ...entry, bodyLimit: null });
      chars = next;
      continue;
    }
    if (kept.length === 0) {
      // Even the single best entry does not fit: truncate it to the hard cap
      // rather than rendering something unreadable, and stop.
      const prefix = renderEntry({ ...entry, body: '' }, null).length;
      const room = Math.max(MIN_USABLE_BODY, hardCapChars - prefix);
      const limit = Math.max(MIN_USABLE_BODY, Math.min(room, entry.body.length));
      kept.push({ ...entry, bodyLimit: limit });
      truncated = true;
      chars = measure(kept, kept[0].bodyLimit);
      dropped += entries.length - kept.length;
      break;
    }
    const prefix = chars + 1;
    const room = budgetChars - prefix;
    if (room < MIN_USABLE_BODY) {
      // Not enough room left to keep this entry readable at all: drop it.
      dropped += 1;
      continue;
    }
    const limit = Math.max(MIN_USABLE_BODY, Math.min(room, entry.body.length));
    kept.push({ ...entry, bodyLimit: limit });
    truncated = true;
    chars = measure(kept, kept[kept.length - 1].bodyLimit);
    dropped += entries.length - kept.length;
    break;
  }

  const text = kept.map((entry) => renderEntry(entry, entry.bodyLimit)).join('\n');
  return {
    text,
    items: kept.map(({ bodyLimit, ...rest }) => ({ ...rest, truncated: bodyLimit != null && bodyLimit < rest.body.length })),
    chars: text.length,
    tier: truncated ? 2 : 1,
    dropped,
    truncated,
  };
}
