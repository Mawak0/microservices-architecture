// A rejected write must fail its caller without poisoning later independent writes.
export function stateWriter(database) {
  let tail = Promise.resolve();
  return state => {
    const document = JSON.stringify(state);
    const write = tail.then(() => database.query(
      'INSERT INTO demo_state VALUES(1,$1::jsonb) ON CONFLICT(id) DO UPDATE SET document=EXCLUDED.document',
      [document]));
    tail = write.catch(() => {});
    return write;
  };
}

export class EventStore {
  constructor(database) { this.database = database; }

  async initialize() {
    // Transfer the old newest-first array atomically; the original state is
    // removed only if all valid events were inserted successfully.
    await this.database.query(`
      CREATE TABLE IF NOT EXISTS demo_events (
        event_id TEXT PRIMARY KEY, received_order BIGINT GENERATED ALWAYS AS IDENTITY,
        document JSONB NOT NULL
      );
      INSERT INTO demo_events(event_id,document)
        SELECT item->>'eventId',item
        FROM demo_state CROSS JOIN LATERAL jsonb_array_elements(COALESCE(document->'events','[]'::jsonb))
          WITH ORDINALITY AS old(item,ordinal)
        ORDER BY ordinal DESC ON CONFLICT(event_id) DO NOTHING;
      UPDATE demo_state SET document=document-'events' WHERE document ? 'events';
    `);
  }

  async record(event) {
    // The unique constraint arbitrates concurrent deliveries. A duplicate is
    // acknowledged only if an identical durable event exists.
    const result = await this.database.query(`
      INSERT INTO demo_events(event_id,document) VALUES($1,$2::jsonb)
      ON CONFLICT(event_id) DO UPDATE SET document=demo_events.document
      WHERE demo_events.document=EXCLUDED.document
      RETURNING event_id
    `, [event.eventId, JSON.stringify(event)]);
    return result.rowCount === 1;
  }

  async list() {
    const result = await this.database.query('SELECT document FROM demo_events ORDER BY received_order DESC');
    return result.rows.map(row => row.document);
  }
}
