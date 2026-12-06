import assert from 'node:assert/strict';
import test from 'node:test';
import { EventStore, stateWriter } from './persistence.mjs';

test('a failed state write is reported and does not prevent the next write', async () => {
  const documents = [];
  const save = stateWriter({query: async (_, [text]) => {
    documents.push(JSON.parse(text));
    if (documents.length === 1) throw new Error('database unavailable');
  }});
  const first = save({games:[1]});
  const second = save({games:[1,2]});
  await assert.rejects(first, /database unavailable/);
  await second;
  assert.deepEqual(documents, [{games:[1]}, {games:[1,2]}]);
});

test('event acknowledgement follows the actual database write, including after failure', async () => {
  let fail = true, finish;
  const durable = new Map();
  const database = {query: async (sql, params) => {
    if (sql.startsWith('SELECT')) return { rows: [...durable.values()].reverse().map(document=>({document})) };
    assert.match(sql, /ON CONFLICT\(event_id\)/);
    if (fail) { fail=false; throw new Error('transient failure'); }
    const [key, text] = params;
    await new Promise(resolve => { finish=resolve; });
    const prior = durable.get(key);
    if (prior && JSON.stringify(prior)!==text) return {rowCount:0};
    durable.set(key, JSON.parse(text));
    return {rowCount:1};
  }};
  const events=new EventStore(database), event={eventId:'e1',data:{verdict:'correct'}};
  await assert.rejects(events.record(event), /transient failure/);
  assert.deepEqual(await events.list(), []);
  let acknowledged=false;
  const retry=events.record(event).then(value=>{acknowledged=value;});
  await Promise.resolve();
  assert.equal(acknowledged,false);
  finish(); await retry;
  assert.equal(acknowledged,true);
  assert.deepEqual(await events.list(),[event]);
  const duplicate=events.record(event);finish();assert.equal(await duplicate,true);
  const conflicting=events.record({...event,data:{verdict:'incorrect'}});finish();assert.equal(await conflicting,false);
  assert.deepEqual(await events.list(),[event]);
});
