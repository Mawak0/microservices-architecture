import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = 'http://127.0.0.1:19180';
async function create(path, body) {
  const r = await fetch(base + path, { method: 'POST', headers: { 'x-demo-role': 'admin',
    'Idempotency-Key': randomUUID(), 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const result = await r.json();
  assert.ok(r.ok, JSON.stringify(result));
  return result;
}
const games = [];
for (let i = 0; i < 3; i++)
  games.push(await create('/demo/game', { name: 'Тур ' + i, system: 'bonuses',
    tournamentGameId: games[0]?.id, materialSettings: {
      answerBlankCount: 1 + i, taskCardCount: 0, taskCardsShared: false,
    } }));
const selected = games[1];
function pdf(team, permitted = games, role = 'admin') {
  const query = new URLSearchParams({ gameId: selected.id, teamId: selected.teams[team].id,
    tournamentId: selected.tournamentId });
  for (const game of permitted) query.append('allowedGame', game.id);
  return fetch(base + '/api/materials/tournament-pdf?' + query, {
    headers: { 'x-demo-role': role }, signal: AbortSignal.timeout(30000) });
}
assert.equal((await pdf(0, games, 'observer')).status, 403);
assert.equal((await pdf(0, [selected])).status, 403);
const documents = [];
for (const team of [0, 1]) {
  assert.equal((await pdf(team)).status, 409);
  for (const game of games) {
    const kit = await create('/api/materials/kits', { gameId: game.id, teamId: game.teams[team].id });
    assert.equal(kit.teamId, game.teams[team].id);
  }
  const r = await pdf(team);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/pdf/);
  const bytes = Buffer.from(await r.arrayBuffer());
  assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
  assert.equal(bytes.toString('latin1').match(/\/Type\s*\/Page\b/g)?.length, 6);
  documents.push(bytes);
}
assert.ok(!documents[0].equals(documents[1]));
console.log('PASS Two teams, three games, six sheets per team and no incomplete PDF');
