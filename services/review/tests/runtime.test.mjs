import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { api, scenario, key, expectStatus, expectError, events, eventually, fixture, clockNow, advanceClock, requireService } from '../test-support/client.mjs';
before(requireService);
beforeEach(() => advanceClock(301_000));

async function assignedWork(kind) {
  const s = await scenario();
  expectStatus(await api('PUT', '/appeal-quotas/' + s.game.id, { body: { limit: 2 } }), 200);
  const { id, ...data } = s.receipts[0];
  const c = expectStatus(await api('POST', '/integrations/receipts', { role: 'system', body: {
    eventId: key(), type: 'ReceiptAccepted', aggregateId: id, occurredAt: await clockNow(), data: { receiptId: id, ...data }
  } }), 201);
  const assigned = expectStatus(await api('POST', '/checks/' + c.id + '/claim', { role: 'checker' }), 200);
  if (kind === 'checks') return { s, id: c.id, check: assigned, path: '/checks/' + c.id };
  expectStatus(await api('POST', '/checks/' + c.id + '/verdict', { role: 'checker',
    assignmentToken: assigned.lease.token, body: { verdict: 'incorrect' } }), 200);
  const appeal = expectStatus(await api('POST', '/appeals', { role: 'observer',
    body: { checkId: c.id, reason: 'По просьбе участника' } }), 201);
  const claimed = expectStatus(await api('POST', '/appeals/' + appeal.id + '/claim', { role: 'checker' }), 200);
  return { s, id: appeal.id, check: claimed.check, path: '/appeals/' + appeal.id };
}
async function getQuota(s) { return expectStatus(await api('GET', '/appeal-quotas/' + s.game.id), 200); }
async function expireLease(lease) {
  await advanceClock(Math.max(1, Date.parse(lease.expiresAt) - Date.parse(await clockNow()) + 1));
}
for (const kind of ['checks', 'appeals']) {
  test('Administrator releases another executor in ' + kind + ' without changing verdict or quota', async () => {
    const work = await assignedWork(kind), { path, check, s } = work;
    const beforeQuota = await getQuota(s), options = { assignmentToken: check.lease.token };
    expectError(await api('POST', path + '/release', { ...options, role: 'checker-2' }), 409, 'CHECK_NOT_ASSIGNED_TO_YOU');
    expectError(await api('POST', path + '/release', { ...options, role: 'checker-2', body: { mayReleaseOtherOwner: true } }),
      409, 'CHECK_NOT_ASSIGNED_TO_YOU');
    expectError(await api('POST', path + '/renew', { ...options, role: 'admin' }), 409, 'CHECK_NOT_ASSIGNED_TO_YOU');
    if (kind === 'checks') {
      expectError(await api('POST', path + '/verdict', { ...options, role: 'admin', body: { verdict: 'correct' } }),
        409, 'CHECK_NOT_ASSIGNED_TO_YOU');
    } else {
      expectError(await api('POST', path + '/resolve', { ...options, role: 'admin', body: {
        outcome: 'upheld', reason: 'Администратор не назначен проверяющим'
      } }), 409, 'CHECK_NOT_ASSIGNED_TO_YOU');
    }
    const released = expectStatus(await api('POST', path + '/release', { ...options, role: 'admin' }), 200);
    const current = kind === 'appeals' ? released.check : released;
    assert.equal(current.lease, null); assert.equal(current.assignedTo, null);
    assert.equal(current.status, kind === 'appeals' ? 'appeal-pending' : 'pending');
    assert.deepEqual(current.history, check.history); assert.equal(current.verdict, check.verdict);
    assert.deepEqual(await getQuota(s), beforeQuota);
    if (kind === 'appeals') assert.equal(released.status, 'pending');
    const claimed = expectStatus(await api('POST', path + '/claim', { role: 'checker-2' }), 200);
    const next = kind === 'appeals' ? claimed.check : claimed;
    assert.notEqual(next.lease.token, check.lease.token);
    expectError(await api('POST', path + '/release', { ...options, role: 'admin' }), 409, 'STALE_ASSIGNMENT');
    assert.deepEqual(await getQuota(s), beforeQuota);
  });
  test('Administrator cannot release missing, expired or fenced token in ' + kind, async () => {
    const { path, check, s } = await assignedWork(kind), beforeQuota = await getQuota(s);
    expectError(await api('POST', path + '/release', { role: 'admin' }), 422, 'VALIDATION_ERROR');
    await expireLease(check.lease);
    const options = { role: 'admin', assignmentToken: check.lease.token };
    expectError(await api('POST', path + '/release', options), 409, 'ASSIGNMENT_EXPIRED');
    expectStatus(await api('POST', path + '/claim', { role: 'checker-2' }), 200);
    expectError(await api('POST', path + '/release', options), 409, 'STALE_ASSIGNMENT');
    assert.deepEqual(await getQuota(s), beforeQuota);
    const state = expectStatus(await api('GET', path, { role: 'checker' }), 200);
    assert.deepEqual((kind === 'appeals' ? state.check : state).history, check.history);
  });
}
test('Documented appeal query protects server reference and preserves the original case', async () => {
  const { path, check } = await assignedWork('appeals');
  for (const role of ['admin', 'checker', 'system']) {
    const result = expectStatus(await api('GET', path, { role }), 200);
    assert.equal(result.check.originalVerdict, check.originalVerdict);
    assert.equal(result.check.imageRef, check.imageRef); assert.equal(result.check.referenceAnswer, '4');
  }
  expectError(await api('GET', path, { role: null }), 401, 'UNAUTHENTICATED');
  expectError(await api('GET', path, { role: 'organizer' }), 403, 'FORBIDDEN');
  expectError(await api('GET', path, { role: 'observer' }), 403, 'FORBIDDEN');
});
test('Automatic completion publishes after last verdict without completion GET', async () => {
  const s = await scenario({ submissionOpen: false, appealOpen: false });
  const { id, ...data } = s.receipts[0];
  const c = expectStatus(await api('POST', '/integrations/receipts', { role: 'system', body: {
    eventId: key(), type: 'ReceiptAccepted', aggregateId: id, occurredAt: await clockNow(), data: { receiptId: id, ...data }
  } }), 201);
  expectStatus(await api('POST', '/integrations/intake-closures', { role: 'system', body: {
    eventId: key(), type: 'IntakeClosed', aggregateId: s.game.id, occurredAt: await clockNow(),
    data: { gameId: s.game.id, admissionVersion: s.game.admissionVersion, receiptIds: [id] }
  } }), 200);
  const assigned = expectStatus(await api('POST', '/checks/' + c.id + '/claim', { role: 'checker' }), 200);
  expectStatus(await api('POST', '/checks/' + c.id + '/verdict', { role: 'checker',
    assignmentToken: assigned.lease.token, body: { verdict: 'correct' } }), 200);
  const completed = await eventually(() => events(s.game.id, 'AllChecksCompleted'), e => e.length === 1);
  assert.deepEqual(completed[0].data.receiptIds, [id]);
});
test('Automatic completion observes appeal deadline transition without completion GET', async () => {
  const s = await scenario({ submissionOpen: false, appealOpen: true });
  expectStatus(await api('POST', '/integrations/intake-closures', { role: 'system', body: {
    eventId: key(), type: 'IntakeClosed', aggregateId: s.game.id, occurredAt: await clockNow(),
    data: { gameId: s.game.id, admissionVersion: s.game.admissionVersion, receiptIds: [] }
  } }), 200);
  assert.equal((await events(s.game.id, 'AllChecksCompleted')).length, 0);
  expectStatus(await fixture('PATCH', '/__test/scenarios/' + s.game.id, { appealOpen: false }), 200);
  const completed = await eventually(() => events(s.game.id, 'AllChecksCompleted'), e => e.length === 1);
  assert.deepEqual(completed[0].data.receiptIds, []);
});

test('Queue counts, indexed claims, private search and recovery of assignments', async () => {
  await advanceClock(61_000);
  const s = await scenario();
  const game = s.game.id;
  for (const { id, ...data } of s.receipts) {
    expectStatus(await api('POST', '/integrations/receipts', { role: 'system', body: {
      eventId: key(), type: 'ReceiptAccepted', aggregateId: id, occurredAt: await clockNow(), data: { receiptId: id, ...data }
    } }), 201);
  }
  const queue = await api('GET', '/review-queues?gameId=' + game, { role: 'checker' });
  assert.deepEqual(expectStatus(queue, 200), { answers: s.receipts.length, appeals: 0 });
  assert.equal(queue.headers.get('cache-control'), 'no-store');
  const claims = await Promise.all(['checker', 'checker-2'].map(role => api('POST', '/checks/next', { role, body: { gameId: game } })));
  for (const response of claims) assert.equal(response.status, 200);
  assert.notEqual(claims[0].data.id, claims[1].data.id);
  const mine = expectStatus(await api('GET', '/checks/activity?gameId=' + game, { role: 'checker' }), 200);
  assert.deepEqual(mine.assignments.map(item => item.id), [claims[0].data.id]);
  const url = '/checks/search?gameId=' + game + '&limit=1';
  const first = await api('GET', url, { role: 'observer' });
  assert.equal(first.status, 200);
  assert.equal(first.data.nextOffset, 1);
  assert.equal(first.data.items[0].referenceAnswer, undefined);
  assert.equal((await api('GET', url, { role: 'observer', ifNoneMatch: first.headers.get('etag') })).status, 304);
  assert.equal((await api('GET', url, { role: 'organizer', ifNoneMatch: first.headers.get('etag') })).status, 403);
  const leases = claims.map(claim => claim.data.lease);
  leases.sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
  await expireLease(leases[0]);
  assert.equal(expectStatus(await api('GET', '/review-queues?gameId=' + game, { role: 'checker' }), 200).answers, s.receipts.length);
});

test('Self-correction is fenced by actor and revision and stopped when an appeal starts', async () => {
  const { s, id, check, path } = await assignedWork('checks');
  const verdict = expectStatus(await api('POST', path + '/verdict',
    { role: 'checker', assignmentToken: check.lease.token, body: { verdict: 'incorrect' } }), 200);
  const command = { body: { revision: verdict.revision, verdict: 'correct' } };
  expectError(await api('POST', path + '/self-correction', { ...command, role: 'checker-2' }), 409, 'SELF_CORRECTION_NOT_AVAILABLE');
  const applied = expectStatus(await api('POST', path + '/self-correction', { ...command, role: 'checker' }), 200);
  assert.equal(applied.originalVerdict, 'incorrect');
  assert.equal(applied.verdict, 'correct');
  expectError(await api('POST', path + '/self-correction', { ...command, role: 'checker' }), 409, 'REVISION_CONFLICT');
  const appeal = expectStatus(await api('POST', '/appeals', { role: 'observer',
    body: { checkId: id, reason: 'Проверить ещё раз' } }), 201);
  assert.equal(appeal.check.referenceAnswer, '');
  expectError(await api('POST', path + '/self-correction', { role: 'checker',
    body: { revision: applied.revision, verdict: 'incorrect' } }), 409, 'SELF_CORRECTION_NOT_AVAILABLE');
  assert.equal((await getQuota(s)).used, 1);
});

test('Retake releases a lease, requires a matching event and resumes only the new photo', async () => {
  const { s, id, check, path } = await assignedWork('checks');
  const requested = expectStatus(await api('POST', path + '/retakes', { role: 'checker',
    assignmentToken: check.lease.token, body: { revision: check.revision } }), 201);
  expectError(await api('POST', path + '/verdict', { role: 'checker',
    assignmentToken: check.lease.token, body: { verdict: 'correct' } }), 409, 'STALE_ASSIGNMENT');
  assert.deepEqual(expectStatus(await api('GET', '/retakes?gameId=' + s.game.id, { role: 'observer' }), 200).items, [requested]);
  assert.equal((await api('POST', '/checks/next', { role: 'checker', body: { gameId: s.game.id } })).status, 204);
  const body = { eventId: key(), type: 'RetakeImageStored', aggregateId: check.receiptId, occurredAt: await clockNow(),
    data: { retakeId: requested.id, checkId: id, receiptId: check.receiptId, blankId: check.blankId,
      gameId: check.gameId, imageVersion: 2, admissionVersion: check.admissionVersion } };
  const apply = (body, role = 'system') => api('POST', '/integrations/retake-images', { role, body });
  expectError(await apply(body, 'observer'), 403, 'FORBIDDEN');
  expectError(await apply({ ...body, data: { ...body.data, blankId: 'different' } }), 422, 'RETAKE_MISMATCH');
  expectStatus(await apply(body), 200);
  expectStatus(await apply(body), 200);
  const current = expectStatus(await api('POST', '/checks/next', { role: 'checker-2', body: { gameId: s.game.id } }), 200);
  assert.equal(current.id, id);
  assert.equal(current.imageVersion, 2);
  assert.ok(current.imageRef.endsWith('/versions/2'));
  assert.equal((await getQuota(s)).used, 0);
});

test('Stale retake requests and deliveries cannot replace or unlock a newer photograph', async () => {
  const { s, id, check, path } = await assignedWork('checks');
  const request = (imageVersion, role = 'admin', assignmentToken) => api('POST', path + '/retakes', {
    role, assignmentToken, body: { revision: 0, ...(imageVersion === undefined ? {} : { imageVersion }) }
  });
  const delivery = (ticketId, version) => ({
    eventId: key(), type: 'RetakeImageStored', aggregateId: check.receiptId, occurredAt: check.lease.expiresAt,
    data: { retakeId: ticketId, checkId: id, receiptId: check.receiptId, blankId: check.blankId,
      gameId: check.gameId, imageVersion: version, admissionVersion: check.admissionVersion }
  });
  const apply = body => api('POST', '/integrations/retake-images', { role: 'system', body });
  const getTicket = ticket => api('GET', '/integrations/retakes/' + id + '/' + ticket, { role: 'system' });
  const first = expectStatus(await request(1), 201), firstImage = delivery(first.id, 2);
  expectStatus(await apply(firstImage), 200);
  expectError(await getTicket(first.id), 404, 'RETAKE_NOT_AVAILABLE');
  expectError(await request(1), 409, 'IMAGE_VERSION_CONFLICT');
  expectError(await request(undefined), 409, 'IMAGE_VERSION_CONFLICT');
  expectError(await request(0), 422, 'VALIDATION_ERROR');

  const current = expectStatus(await api('POST', path + '/claim', { role: 'checker-2' }), 200);
  assert.equal(current.revision, 0); assert.equal(current.imageVersion, 2);
  expectError(await request(1, 'checker-2', current.lease.token), 409, 'IMAGE_VERSION_CONFLICT');
  assert.equal(expectStatus(await api('GET', path, { role: 'checker-2' }), 200).lease.token, current.lease.token);
  const second = expectStatus(await request(2), 201);
  assert.notEqual(first.id, second.id);
  // A genuine delayed duplicate is acknowledged without touching the active ticket.
  assert.equal(expectStatus(await apply({ ...firstImage, eventId: key() }), 200).id, first.id);
  expectError(await apply(delivery('unissued-ticket', 2)), 409, 'RETAKE_NOT_AVAILABLE');
  expectError(await apply(delivery(first.id, 3)), 409, 'RETAKE_NOT_AVAILABLE');
  expectError(await apply(delivery(second.id, 2)), 409, 'RETAKE_VERSION_CONFLICT');
  expectError(await api('POST', path + '/retakes/' + first.id + '/approve', {
    role: 'admin', body: { reason: 'Запоздалое подтверждение' }
  }), 409, 'RETAKE_NOT_AVAILABLE');
  assert.deepEqual(expectStatus(await getTicket(second.id), 200), second);
  expectStatus(await apply(delivery(second.id, 3)), 200);
  let updated = expectStatus(await api('GET', path, { role: 'checker-2' }), 200);
  assert.equal(updated.imageVersion, 3); assert.equal(updated.revision, 0); assert.equal(updated.status, 'pending');

  // The original ReceiptAccepted event can also arrive late. Its immutable receipt
  // identity must not be confused with the new working photo.
  const { id: receiptId, ...data } = s.receipts[0];
  const original = { eventId: key(), type: 'ReceiptAccepted', aggregateId: receiptId, occurredAt: await clockNow(),
    data: { receiptId, ...data } };
  updated = expectStatus(await api('POST', '/integrations/receipts', { role: 'system', body: original }), 200);
  assert.equal(updated.id, id); assert.equal(updated.imageVersion, 3);
  expectError(await api('POST', '/integrations/receipts', { role: 'system',
    body: { ...original, eventId: key(), data: { ...original.data, imageRef: 'fixture://tampered' } }
  }), 422, 'RECEIPT_MISMATCH');
  assert.equal((await getQuota(s)).used, 0);
});

test('A replacement requiring approval cannot be applied until the exact ticket is approved', async () => {
  const { s, id, check, path } = await assignedWork('checks');
  const verdict = expectStatus(await api('POST', path + '/verdict', { role: 'checker',
    assignmentToken: check.lease.token, body: { verdict: 'correct' } }), 200);
  const ticket = expectStatus(await api('POST', path + '/retakes', { role: 'admin',
    body: { revision: verdict.revision, imageVersion: verdict.imageVersion } }), 201);
  assert.equal(ticket.requiresApproval, true); assert.equal(ticket.approved, false);
  const body = { eventId: key(), type: 'RetakeImageStored', aggregateId: check.receiptId, occurredAt: await clockNow(),
    data: { retakeId: ticket.id, checkId: id, receiptId: check.receiptId, blankId: check.blankId,
      gameId: check.gameId, imageVersion: 2, admissionVersion: check.admissionVersion } };
  const apply = () => api('POST', '/integrations/retake-images', { role: 'system', body });
  expectError(await apply(), 409, 'RETAKE_APPROVAL_REQUIRED');
  const pending = expectStatus(await api('GET', path, { role: 'checker' }), 200);
  assert.equal(pending.imageVersion, 1); assert.equal(pending.verdict, 'correct');
  assert.deepEqual(pending.history, verdict.history);
  const approved = expectStatus(await api('POST', path + '/retakes/' + ticket.id + '/approve', {
    role: 'admin', body: { reason: 'Требуется фотография получше' }
  }), 200);
  assert.equal(approved.approved, true);
  expectStatus(await apply(), 200); expectStatus(await apply(), 200);
  const updated = expectStatus(await api('GET', path, { role: 'checker' }), 200);
  assert.equal(updated.imageVersion, 2); assert.equal(updated.verdict, null);
  assert.deepEqual(updated.history, verdict.history);
  assert.equal((await eventually(() => events(s.game.id, 'VerdictWithdrawnForRetake'), e => e.length === 1)).length, 1);
});

test('Appeal availability reflects the source of truth without spending quota', async () => {
  const { s, check, path } = await assignedWork('checks');
  const availability = path + '/appeal-availability';
  expectError(await api('GET', availability, { role: 'organizer' }), 403, 'FORBIDDEN');
  assert.equal(expectStatus(await api('GET', availability, { role: 'observer' }), 200).code, 'CHECK_NOT_REVIEWED');
  expectStatus(await api('POST', path + '/verdict', { role: 'checker',
    assignmentToken: check.lease.token, body: { verdict: 'incorrect' } }), 200);
  assert.deepEqual(expectStatus(await api('GET', availability, { role: 'observer' }), 200),
    { allowed: true, remaining: 2, code: null });
  expectStatus(await api('POST', '/appeals', { role: 'observer',
    body: { checkId: check.id, reason: 'Пересмотреть решение' } }), 201);
  assert.equal(expectStatus(await api('GET', availability, { role: 'observer' }), 200).code, 'APPEAL_ALREADY_USED');
});
