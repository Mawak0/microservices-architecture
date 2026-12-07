import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// The first 202 confirms the saved upload. Replaying the same request reads its outcome.
export async function postReceipt(url, body, { role = 'observer', key = randomUUID(), onSaved } = {}) {
  const deadline = Date.now() + 30_000;
  const headers = { 'content-type': 'application/json', 'x-demo-role': role, 'Idempotency-Key': key };
  const payload = JSON.stringify(body);
  while (Date.now() < deadline) {
    const response = await fetch(url, { method: 'POST', headers, body: payload,
      signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) });
    if (response.status !== 202) return response;
    if (onSaved) {
      onSaved(response.headers);
      onSaved = undefined;
    }
    await response.arrayBuffer();
    await delay(100);
  }
  throw new Error('Saved upload did not finish processing');
}
