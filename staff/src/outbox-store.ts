import type { Job, JobStore } from './queue';
import type { CaptureDraft, CaptureDrafts } from './ports';

export class OutboxStore implements JobStore, CaptureDrafts {
  private readonly opened: Promise<IDBDatabase>;

  constructor(factory: IDBFactory = indexedDB, name = 'olympiad-staff') {
    this.opened = new Promise((resolve, reject) => {
      const open = factory.open(name, 2);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains('operations')) {
          const store = open.result.createObjectStore('operations', { keyPath: 'key' });
          store.createIndex('actor', 'actorId');
        }
        if (!open.result.objectStoreNames.contains('drafts')) open.result.createObjectStore('drafts');
      };
      open.onsuccess = () => { open.result.onversionchange = () => open.result.close(); resolve(open.result); };
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('Закройте старые вкладки кабинета и откройте его заново.'));
    });
  }

  list(actorId: string): Promise<Job[]> {
    return this.run('readonly', store => store.index('actor').getAll(actorId));
  }

  put(job: Job, consumeDraft = false): Promise<IDBValidKey> {
    return this.run('readwrite', (store, transaction) => {
      if (consumeDraft) {
        const drafts = transaction.objectStore('drafts');
        const key = JSON.stringify([job.actorId, job.gameId]);
        const current = drafts.get(key);
        current.onsuccess = () => { if (current.result?.key === job.key) drafts.delete(key); };
      }
      return store.put(job);
    }, consumeDraft ? ['operations', 'drafts'] : ['operations']);
  }

  loadDraft(actorId: string, gameId: string): Promise<CaptureDraft | undefined> {
    return this.run('readonly', store => store.get(JSON.stringify([actorId, gameId])), ['drafts']);
  }

  saveDraft(actorId: string, gameId: string, draft: CaptureDraft) {
    return this.run('readwrite', store => store.put(draft, JSON.stringify([actorId, gameId])), ['drafts']);
  }

  clearDraft(actorId: string, gameId: string) {
    return this.run('readwrite', store => store.delete(JSON.stringify([actorId, gameId])), ['drafts']);
  }

  delete(key: string): Promise<undefined> {
    return this.run('readwrite', store => store.delete(key));
  }

  private async run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore, transaction: IDBTransaction) => IDBRequest<T>, stores = ['operations']): Promise<T> {
    const database = await this.opened;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(stores, mode);
      const request = action(transaction.objectStore(stores[0]), transaction);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }
}
