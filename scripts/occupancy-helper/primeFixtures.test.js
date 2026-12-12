// Fixture hygiene (task 1.1): the recorded Prime listing and the model configuration may hold
// metadata only. A prompt, a usage block, a cost, a credential or an absolute path must fail here,
// before any adapter test can quietly depend on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, '__fixtures__', 'prime');
const read = name => JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
const listing = read('list-0.10.5.json');
const models = read('models.json');

/** Every key, and every string value, anywhere in a parsed document. */
function walk(value, visit, key = '') {
  visit(key, value);
  if (Array.isArray(value)) return value.forEach(item => walk(item, visit));
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) walk(v, visit, k);
  }
}
const FORBIDDEN_KEYS = new Set(['firstMessage', 'sessionName', 'sessionFile', 'usage', 'totalUsage',
  'cost', 'costs', 'costTotal', 'costInput', 'costOutput', 'prompt', 'messages', 'transcript',
  'toolResult', 'systemPrompt']);
const PLACEHOLDER = 'fixture-placeholder';

test('the recorded listing keeps Prime 0.10.5 shape and holds five daemon-hosted sessions', () => {
  assert.deepEqual(Object.keys(listing), ['sessions']);
  assert.equal(listing.sessions.length, 5);
  for (const s of listing.sessions) {
    assert.match(s.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(Number.isFinite(Date.parse(s.lastActivityAt)), true);
    assert.equal(typeof s.isSessionActive, 'boolean');
    assert.equal(typeof s.isStreaming, 'boolean');
    assert.equal(typeof s.isSessionActive, 'boolean');
    assert.equal(typeof s.model.provider, 'string');
    assert.equal(typeof s.model.id, 'string');
  }
  // The listing itself carries no address: the base URL comes from models.json.
  const urls = [];
  walk(listing, (key, value) => { if (typeof value === 'string' && /^https?:\/\//i.test(value)) urls.push(value); });
  assert.deepEqual(urls, []);
});

test('neither fixture carries a prompt, usage, a cost or a forbidden field', () => {
  for (const [name, doc] of [['list', listing], ['models', models]]) {
    walk(doc, (key, value) => {
      assert.equal(FORBIDDEN_KEYS.has(key), false, `${name} still has the field ${key}`);
      if (typeof value === 'string') {
        assert.equal(value.length <= 200, true, `${name} has a long value under ${key}`);
        assert.equal(/[\r\n]/.test(value), false, `${name} has a multi-line value under ${key}`);
      }
    });
  }
});

test('no absolute path, home shortcut or Windows path survives redaction', () => {
  const BAD = /^(?:\/|\\\\|[A-Za-z]:[\\/]|~[\\/]|\.\.[\\/])/;
  for (const [name, doc] of [['list', listing], ['models', models]]) {
    walk(doc, (key, value) => {
      if (typeof value !== 'string') return;
      // URLs are the one legitimate absolute form, and only in models.json.
      if (name === 'models' && key === 'baseUrl') return;
      assert.equal(BAD.test(value), false, `${name}.${key} leaks an absolute path: ${value}`);
    });
  }
});

test('the model fixture carries only placeholder credentials and the two providers under test', () => {
  assert.deepEqual(Object.keys(models.providers).sort(), ['openai-codex', 'spark-tf']);
  walk(models, (key, value) => { if (key === 'apiKey') assert.equal(value, PLACEHOLDER); });
  assert.equal(models.providers['spark-tf'].baseUrl, 'http://172.17.0.1:8001/v1');
  assert.equal(models.providers['openai-codex'].baseUrl, 'https://chatgpt.com/backend-api');
  assert.equal(models.providers['spark-tf'].models.some(m => m.id === 'qwen3.8-flash-next-tensorfold'), true);
});
