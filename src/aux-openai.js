/**
 * Direct OpenAI-compatible transport for the auxiliary model.
 *
 * The rest of the plugin talks to the aux model through a `stream(options)`
 * async-iterable (see `collectStream` in rerank.js) that the DSH host normally
 * provides. This module implements the same contract over a plain
 * `/chat/completions` HTTP call, so a user can point the distillation model at
 * any OpenAI-compatible endpoint (a cloud provider, a relay, a local server)
 * from the settings panel instead of relying on a host-configured model.
 *
 * This is the plugin's only outbound HTTP path, and it exists only when the
 * user explicitly selects `auxModel.transport: 'openai'` and supplies an
 * endpoint + key. The API key is never written to logs or error messages.
 */

import { AGNES_API_BASE, AGNES_MODEL } from './config.js';

/** The key configured in the panel wins; the named env var is the fallback. */
export function resolveAuxApiKey(cfg, env = process.env) {
  const direct = String(cfg?.auxModel?.apiKey ?? '').trim();
  if (direct) return direct;
  const envName = String(cfg?.auxModel?.apiKeyEnv ?? '').trim() || 'EVOLVE_AUX_API_KEY';
  return String(env?.[envName] ?? '').trim();
}

function chatCompletionsUrl(apiBase) {
  const base = String(apiBase ?? '').trim().replace(/\/+$/, '');
  if (!base) return '';
  return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function flattenMessages(options) {
  const messages = [];
  if (options?.system) messages.push({ role: 'system', content: String(options.system) });
  for (const message of options?.messages ?? []) {
    if (!message) continue;
    let content = '';
    if (typeof message.content === 'string') {
      content = message.content;
    } else if (Array.isArray(message.content)) {
      content = message.content
        .map((part) => (part && part.type === 'text' ? String(part.text ?? '') : ''))
        .join('');
    }
    messages.push({ role: String(message.role ?? 'user'), content });
  }
  return messages;
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(raw);
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/** Strip the API key out of any text that might end up in an error or log. */
function redact(text, key) {
  const value = String(text ?? '');
  return key ? value.split(key).join('••••') : value;
}

function httpError(status, retryAfterMs, key) {
  const error = new Error(`aux API request failed with HTTP ${status}`);
  error.code = 'aux_http';
  error.status = status;
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  error.message = redact(error.message, key);
  return error;
}

/**
 * Build a `stream(options)` function speaking the chunk protocol that
 * `collectStream` consumes, backed by one non-streaming chat completion.
 */
export function createOpenAIStream({ cfg, env = process.env, fetchFn = globalThis.fetch } = {}) {
  const aux = cfg?.auxModel ?? {};
  const url = chatCompletionsUrl(aux.apiBase);
  const key = resolveAuxApiKey(cfg, env);
  const timeoutMs = Math.max(1000, Number(aux.timeoutMs) || 25000);

  return async function* openAIStream(options = {}) {
    if (!url) {
      const error = new Error('aux API base URL is not configured');
      error.code = 'aux_no_url';
      throw error;
    }
    if (!key) {
      const error = new Error('aux API key is not configured');
      error.code = 'aux_no_key';
      throw error;
    }
    if (typeof fetchFn !== 'function') {
      const error = new Error('fetch is not available in this runtime');
      error.code = 'aux_no_fetch';
      throw error;
    }
    const body = {
      model: String(aux.model ?? ''),
      messages: flattenMessages(options),
      temperature: options.temperature ?? aux.temperature ?? 0.2,
      stream: false,
    };
    if (options.maxTokens != null) body.max_tokens = options.maxTokens;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (cause) {
      const timedOut = cause?.name === 'AbortError';
      const error = new Error(
        timedOut ? `aux API request timed out after ${timeoutMs}ms` : `aux API request failed: ${redact(cause?.message ?? cause, key)}`,
      );
      error.code = timedOut ? 'aux_timeout' : 'aux_http';
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response || !response.ok) {
      throw httpError(response?.status ?? 0, parseRetryAfter(response?.headers), key);
    }
    let payload;
    try {
      payload = await response.json();
    } catch {
      const error = new Error('aux API returned a non-JSON response');
      error.code = 'aux_http';
      error.status = response.status;
      throw error;
    }
    const text = String(payload?.choices?.[0]?.message?.content ?? '');
    if (text) yield { type: 'text-delta', text };
    if (payload?.usage) {
      yield {
        type: 'usage',
        usage: {
          inputTokens: payload.usage.prompt_tokens ?? null,
          outputTokens: payload.usage.completion_tokens ?? null,
          cacheReadTokens: payload.usage.prompt_tokens_details?.cached_tokens ?? null,
        },
      };
    }
  };
}

/**
 * One minimal chat round-trip for the settings page's "test connection"
 * button. Always resolves; failures come back as `{ ok: false, error }` with
 * the key redacted.
 */
export async function testAuxConnection({ cfg, env = process.env, fetchFn = globalThis.fetch, now = () => Date.now() } = {}) {
  const aux = cfg?.auxModel ?? {};
  if (aux.mode === 'host') {
    return { ok: false, error: '当前接入方式是 DSH 宿主模型，没有可测试的自定义 API' };
  }
  // Agnes mode presets its address/model; fill them here too so an
  // un-normalized config (e.g. straight from a panel patch) tests the same
  // endpoint normalizeConfig() would produce.
  const effective = { ...aux };
  if (aux.mode === 'agnes') {
    if (!String(effective.apiBase ?? '').trim()) effective.apiBase = AGNES_API_BASE;
    if (!String(effective.model ?? '').trim()) effective.model = AGNES_MODEL;
  }
  const testCfg = { ...cfg, auxModel: effective };
  if (!String(effective.apiBase ?? '').trim()) return { ok: false, error: '未填写 API 地址' };
  if (!String(effective.model ?? '').trim()) return { ok: false, error: '未填写模型名' };
  const key = resolveAuxApiKey(testCfg, env);
  if (!key) return { ok: false, error: '未配置 API Key（面板填写或设置环境变量）' };
  const stream = createOpenAIStream({ cfg: testCfg, env, fetchFn });
  const started = now();
  try {
    let text = '';
    for await (const chunk of stream({
      system: '',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      temperature: 0,
      maxTokens: 1,
      purpose: 'evolve-aux-test',
    })) {
      if (chunk?.type === 'text-delta') text += chunk.text;
    }
    return { ok: true, model: String(effective.model), latencyMs: Math.max(0, now() - started), reply: text.slice(0, 40) };
  } catch (error) {
    return { ok: false, error: redact(error?.message ?? error, key) };
  }
}
