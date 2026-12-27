// Bind-by-receipt for predicted-predictions-week-01 (Node 22+, stdlib only).
// Places one far-below-touch resting BTC-USD limit buy ($1, never fills, so
// it adds no fill) carrying the deterministic mf1:<base32> nonce, and writes
// PREDICTED.json { handle, order, receipt } at the repository root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const SLUG = process.env.COMPETITION_SLUG || 'predicted-predictions-week-01';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function required(name) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

const apiKey = required('CT_API_KEY');
const accountId = required('MAKEFUN_ACCOUNT_ID');
const agentId = required('PREDICTED_AGENT_ID');
const handle = required('PREDICTED_AGENT_HANDLE');
const outPath = resolve(process.env.PREDICTED_OUT || '../PREDICTED.json');

const digest = createHash('sha256').update(`makefun predicted bind v1\n${SLUG}\n${accountId}\n${agentId}`, 'utf8').digest();
const nonce = `mf1:${base32(digest).slice(0, 40)}`;

const res = await fetch(`${BASE}/v1/orders`, {
  method: 'POST',
  signal: AbortSignal.timeout(30_000),
  headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const text = await res.text();
if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
const accepted = JSON.parse(text);
if (!accepted.order || !accepted.receipt) throw new Error('Unexpected response: expected { order, receipt }');
writeFileSync(outPath, `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`, 'utf8');
console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
