import test from 'node:test';
import assert from 'node:assert/strict';
import { createTokenizer } from '../../src/text.js';

// The optional native dependency is installed in this checkout; when it is not
// (for example on a platform without a prebuilt binary) the test skips and the
// bigram degradation path is exercised instead.
test('text: real jieba segments Chinese when the optional dependency is present', async (t) => {
  const tokenizer = createTokenizer({ mode: 'jieba' });
  await tokenizer.init();
  if (tokenizer.kind !== 'jieba') {
    t.skip(`jieba unavailable: ${tokenizer.reason}`);
    return;
  }
  const tokens = tokenizer.tokenize('跨会话记忆与技能自沉淀');
  assert.ok(tokens.includes('记忆'), `tokens: ${tokens.join(',')}`);
  assert.ok(tokens.includes('技能'));
  assert.ok(tokenizer.indexText('跨会话记忆').includes(' '));
  // Throughput guard: 200 segmentations must stay well under a second.
  const started = Date.now();
  for (let i = 0; i < 200; i += 1) tokenizer.tokenize('跨会话记忆与技能自沉淀，零 Token 粗筛。');
  assert.ok(Date.now() - started < 1000);
});
