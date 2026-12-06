import { ApiError } from './api';
import { assignmentAction, pendingAssignment, type Job, type JobStore } from './queue';

export class OutboxStore implements JobStore {
  private readonly opened: Promise<IDBDatabase>;

  constructor(factory: IDBFactory = indexedDB, name = 'olympiad-staff') {
    this.opened = new Promise((resolve, reject) => {
      const open = factory.open(name, 1);
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore('operations', { keyPath: 'key' });
        store.createIndex('actor', 'actorId');
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
  }

  list(actorId: string): Promise<Job[]> {
    return this.run('readonly', store => store.index('actor').getAll(actorId));
  }

  async create(job: Job): Promise<Job> {
    const database = await this.opened;
    return new Promise((resolve, reject) => {
      const tx = database.transaction('operations', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('operations');
      let result = job;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error);
      tx.onerror = () => reject(failure ?? tx.error);
      const existing = store.get(job.key);
      existing.onsuccess = () => {
        const prior = existing.result as Job | undefined;
        if (prior) {
          if (prior.actorId !== job.actorId || prior.gameId !== job.gameId ||
            prior.service !== job.service || prior.path !== job.path ||
            (prior.method ?? 'POST') !== (job.method ?? 'POST') ||
            prior.state !== 'done' && (prior.token !== job.token || JSON.stringify(prior.body) !== JSON.stringify(job.body))) {
            failure = new ApiError(409, 'IDEMPOTENCY_KEY_REUSED'); tx.abort(); return;
          }
          result = prior; return;
        }
        if (!assignmentAction(job)) { store.add(job); return; }
        const candidates = store.index('actor').getAll(job.actorId);
        candidates.onsuccess = () => {
          if ((candidates.result as Job[]).some(other => pendingAssignment(other, job.token))) {
            failure = new ApiError(409, 'ASSIGNMENT_ACTION_PENDING'); tx.abort(); return;
          }
          store.add(job);
        };
      };
    });
  }

  put(job: Job): Promise<IDBValidKey> {
    return this.run('readwrite', store => store.put(job));
  }

  delete(key: string): Promise<undefined> {
    return this.run('readwrite', store => store.delete(key));
  }

  private async run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await this.opened;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('operations', mode);
      const request = action(transaction.objectStore('operations'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }
}
