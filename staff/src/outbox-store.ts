import { ApiError } from './api';
import { assignmentAction, canRetryPhoto, pendingAssignment, type Job, type JobStore } from './queue';

const sameRecord = (current?: Job, previous?: Job) => !!current && !!previous &&
  current.actorId === previous.actorId && current.gameId === previous.gameId &&
  current.key === previous.key && (current.localVersion ?? 0) === (previous.localVersion ?? 0);
const pending = (job: Job) => job.state === 'queued' || job.state === 'accepted';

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

  update(previous: Job, job: Job): Promise<boolean> {
    return this.change(previous, (store, current) => {
      if (!sameRecord(previous, job) || !pending(current)) return false;
      store.put({ ...job, localVersion: (previous.localVersion ?? 0) + 1 });
      return true;
    });
  }

  delete(job: Job): Promise<boolean> {
    return this.change(job, (store, current) => {
      if (pending(current)) return false;
      store.delete(current.key);
      return true;
    });
  }

  retryPhoto(previous: Job, key: string, createdAt: number): Promise<boolean> {
    return this.change(previous, (store, current) => {
      if (!canRetryPhoto(current) || !key || key === current.key) return false;
      // Insert the entire persisted photo under the new idempotency key and remove
      // the definitively rejected attempt in a single strict transaction.
      store.add({ ...current, key, createdAt, state: 'queued', operation: undefined,
        resultId: undefined, error: undefined, localVersion: 0 });
      store.delete(current.key);
      return true;
    });
  }

  private async change(previous: Job, action: (store: IDBObjectStore, current: Job) => boolean): Promise<boolean> {
    const database = await this.opened;
    return new Promise((resolve, reject) => {
      const tx = database.transaction('operations', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('operations');
      let result = false;
      const request = store.get(previous.key);
      request.onsuccess = () => {
        const current = request.result as Job | undefined;
        if (current && sameRecord(current, previous)) result = action(store, current);
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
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
