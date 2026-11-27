/**
 * Text layer: Chinese-aware tokenisation plus the fingerprints the engine
 * keys on. jieba is an optional native dependency; when it is unavailable the
 * tokenizer degrades to CJK bigrams, which keeps recall working (coarser) and
 * is reported through `kind` so `evolve_status` can show the downgrade.
 */
import { createHash } from 'node:crypto';

const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF]/;
const ASCII_WORD = /[a-z0-9][a-z0-9_+#.-]*/gi;
// Keep letters, digits and the few symbols that appear inside identifiers;
// everything else becomes a separator.
const NON_WORD = /[^\p{L}\p{N}_+#.\- ]/gu;

const DEFAULT_STOP = new Set([
  '的', '了', '是', '在', '和', '与', '就', '都', '也', '而', '及', '或', '个', '我', '你', '他',
  '她', '它', '这', '那', '有', '没', '不', '要', '把', '被', '给', '对', '中', '上', '下', '一个',
  'the', 'a', 'an', 'of', 'to', 'and', 'or', 'is', 'are', 'be', 'it', 'this', 'that', 'for', 'on',
  'in', 'with', 'as', 'at', 'by', 'from',
]);

/** Normalise for hashing and comparison: width folding, lowercasing, separators. */
export function normalizeText(input) {
  if (!input) return '';
  let text = String(input).normalize('NFKC').toLowerCase();
  text = text.replace(/[\u200B-\u200D\uFEFF]/g, '');
  text = text.replace(/[\r\n\t]+/g, ' ');
  text = text.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  text = text.replace(NON_WORD, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

export function sha1(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

/** Stable dedupe/identity key for a piece of text. */
export function fingerprint(...parts) {
  return sha1(parts.map((p) => normalizeText(p)).join('\u0001'));
}

/** CJK bigrams plus lowercased ASCII words: the fallback token stream and the coarse index. */
export function bigramTokens(text) {
  const normalized = normalizeText(text);
  const out = new Set();
  for (const match of normalized.match(ASCII_WORD) ?? []) out.add(match.toLowerCase());
  const runs = normalized.split(' ').filter(Boolean);
  for (const run of runs) {
    const chars = [...run];
    if (chars.length === 1 && CJK.test(run)) out.add(run);
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const pair = chars[i] + chars[i + 1];
      if (CJK.test(chars[i]) || CJK.test(chars[i + 1])) out.add(pair);
    }
    if (chars.length >= 2) {
      for (let i = 0; i + 2 < chars.length; i += 1) out.add(chars[i] + chars[i + 1] + chars[i + 2]);
    }
  }
  return [...out];
}

function cleanTokens(list) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const token = String(raw).trim().toLowerCase();
    if (!token) continue;
    if (token.length === 1 && !CJK.test(token)) continue;
    if (DEFAULT_STOP.has(token)) continue;
    if (!CJK.test(token) && !/[a-z0-9]/.test(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/**
 * Create a tokenizer. `init()` is async and idempotent; every consumer may
 * call it, and `tokenize()` stays synchronous afterwards by falling back to
 * bigrams when the native dictionary is not loaded yet.
 */
export function createTokenizer({ mode = 'jieba', loadJieba } = {}) {
  const state = { kind: 'bigram', reason: 'not-initialised', dict: null, loading: null };

  async function tryLoad() {
    const loader =
      loadJieba ??
      (async () => {
        const mod = await import('@node-rs/jieba');
        // The dictionary is exposed as a subpath; ESM resolution only accepts
        // the explicit `.js` file on some builds, so try both spellings.
        let dictMod;
        try {
          dictMod = await import('@node-rs/jieba/dict.js');
        } catch {
          dictMod = await import('@node-rs/jieba/dict');
        }
        const dict = dictMod.dict ?? dictMod.default?.dict;
        return { Jieba: mod.Jieba, dict };
      });
    const { Jieba, dict } = await loader();
    return Jieba.withDict(dict);
  }

  async function init() {
    if (mode !== 'jieba') {
      state.kind = 'bigram';
      state.reason = 'configured-bigram';
      return state;
    }
    if (state.dict || state.kind === 'jieba') return state;
    if (!state.loading) {
      state.loading = tryLoad()
        .then((dict) => {
          state.dict = dict;
          state.kind = 'jieba';
          state.reason = 'ok';
          return state;
        })
        .catch((error) => {
          state.kind = 'bigram';
          state.reason = `jieba-unavailable: ${error?.message ?? error}`;
          return state;
        })
        .finally(() => {
          state.loading = null;
        });
    }
    return state.loading;
  }

  function tokenize(text) {
    if (!text) return [];
    if (state.kind !== 'jieba' || !state.dict) return cleanTokens(bigramTokens(text));
    let cut = [];
    try {
      cut = state.dict.cutForSearch(String(text), false);
    } catch {
      cut = [];
    }
    if (cut.length === 0) return cleanTokens(bigramTokens(text));
    const baseline = cleanTokens(cut);
    // jieba drops rare compounds; the bigram tail keeps long-tail recall alive.
    const extra = cleanTokens(bigramTokens(text)).filter((token) => !baseline.includes(token));
    return baseline.concat(extra.slice(0, 24));
  }

  return {
    init,
    tokenize,
    grams: bigramTokens,
    indexText(text) {
      return tokenize(text).join(' ');
    },
    get kind() {
      return state.kind;
    },
    get reason() {
      return state.reason;
    },
  };
}

/** Escape a term for an FTS5 MATCH string. */
export function ftsQuote(term) {
  return `"${String(term).replace(/"/g, '""')}"`;
}

/** Build an OR query from tokens; returns null when nothing is searchable. */
export function ftsQuery(tokens, limit = 24) {
  const unique = [...new Set(tokens)].slice(0, limit);
  if (unique.length === 0) return null;
  return unique.map(ftsQuote).join(' OR ');
}
