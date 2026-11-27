// Live probe for the reading layer: does the ranking prompt survive a real model,
// and does 10 RPM actually rate-limit? Reads the key from the environment only.
import { buildRankRequest, parseRanking } from '../src/rerank.js';

const key = process.env.AGNES_API_KEY;
if (!key) {
  console.error('AGNES_API_KEY missing');
  process.exit(1);
}
const BASE = process.env.AGNES_BASE_URL ?? 'https://api.agnes-ai.cn/v1';
const MODEL = process.env.AGNES_MODEL ?? 'agnes-3.0-flash';

const candidates = [
  { id: 'mem_alpha', kind: 'fact', title: '部署端口固定 8188', body: 'ComfyUI 监听 127.0.0.1:8188，启动前先探测端口。' },
  { id: 'mem_beta', kind: 'pitfall', title: '构建前必须清缓存', body: 'pnpm store prune 之后重装，否则 MODULE_NOT_FOUND。' },
  { id: 'mem_gamma', kind: 'preference', title: '审批偏好：先给编号队列', body: '用户希望一次看到待批清单，用数字选择。' },
];
const query = '构建又报 MODULE_NOT_FOUND 了，之前怎么处理的？';
const request = buildRankRequest(candidates, query, { maxInputChars: 20000 });
const allowed = new Set(candidates.map((candidate) => candidate.id));

async function callOnce({ maxTokens = 160 } = {}) {
  const started = Date.now();
  const response = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0.2,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.messages[0].content[0].text },
      ],
    }),
  });
  const latencyMs = Date.now() - started;
  const text = await response.text();
  return { status: response.status, latencyMs, text };
}

const first = await callOnce();
let body = null;
try {
  body = JSON.parse(first.text);
} catch {
  body = null;
}
const content = body?.choices?.[0]?.message?.content ?? '';
const order = parseRanking(content, allowed);
console.log(
  JSON.stringify(
    {
      model: MODEL,
      status: first.status,
      latencyMs: first.latencyMs,
      usage: body?.usage ?? null,
      rawPreview: String(content).slice(0, 300),
      parsed: order,
      parseable: order.length > 0,
    },
    null,
    2,
  ),
);

// Rapid burst: 12 tiny calls. Expect a 429 once the 10 RPM window is spent.
if (process.env.AUX_SKIP_BURST === '1') {
  console.log(JSON.stringify({ burst: 'skipped' }));
} else {
  const burst = [];
for (let i = 0; i < 12; i += 1) {
  const result = await callOnce({ maxTokens: 8 });
  let code = null;
  try {
    code = JSON.parse(result.text)?.error?.code ?? null;
  } catch {
    code = null;
  }
  burst.push({ i: i + 1, status: result.status, latencyMs: result.latencyMs, code });
  if (result.status === 429) break;
}
console.log(JSON.stringify({ burst }, null, 2));
const limited = burst.find((entry) => entry.status === 429);
console.log(
  JSON.stringify({
    rateLimited: Boolean(limited),
    atCall: limited?.i ?? null,
    okCalls: burst.filter((entry) => entry.status === 200).length,
  }),
);
