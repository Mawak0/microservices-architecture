import { ApiError } from './api';
import type { CaptureDraft, CaptureDrafts } from './ports';
import { assignmentAction, canRetryPhoto, pendingAssignment, pendingJob, type Job, type JobStore } from './queue';

const draftScope = (actorId: string, gameId: string) => JSON.stringify([actorId, gameId]);
const draftKey = (actorId: string, gameId: string, key: string) => JSON.stringify([actorId, gameId, key]);
interface StoredDraft { scope: string; draft: CaptureDraft }
const sameRecord = (current?: Job, previous?: Job) => !!current && !!previous &&
  current.actorId === previous.actorId && current.gameId === previous.gameId &&
  current.key === previous.key && (current.localVersion ?? 0) === (previous.localVersion ?? 0);
const pending = pendingJob;

function samePhoto(first: CaptureDraft, second: CaptureDraft) {
  const a = first.scan, b = second.scan;
  return a.qrToken === b.qrToken && a.imageBase64 === b.imageBase64 &&
    a.imageMediaType === b.imageMediaType && a.url === b.url &&
    first.retake?.id === second.retake?.id && first.retake?.checkId === second.retake?.checkId &&
    first.retake?.receiptId === second.retake?.receiptId;
}

function matchesCapture(job: Job, draft: CaptureDraft) {
  const body = job.body as { qrToken?: string; imageBase64?: string; imageMediaType?: string;
    legibilityConfirmed?: boolean; gameId?: string; checkId?: string; retakeId?: string } | undefined;
  return job.service === 'intake' && (job.method ?? 'POST') === 'POST' &&
    body?.legibilityConfirmed === true && body.qrToken === draft.scan.qrToken &&
    body.imageBase64 === draft.scan.imageBase64 && body.imageMediaType === draft.scan.imageMediaType &&
    (draft.retake
      ? job.path === '/receipts/' + encodeURIComponent(draft.retake.receiptId) + '/retakes' &&
        body.checkId === draft.retake.checkId && body.retakeId === draft.retake.id
      : job.path === '/receipts' && body.gameId === job.gameId);
}

export class OutboxStore implements JobStore, CaptureDrafts {
  private readonly opened: Promise<IDBDatabase>;

  constructor(factory: IDBFactory = indexedDB, name = 'olympiad-staff') {
    this.opened = new Promise((resolve, reject) => {
      const open = factory.open(name, 4);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains('operations')) {
          const store = open.result.createObjectStore('operations', { keyPath: 'key' });
          store.createIndex('actor', 'actorId');
        }
        const drafts = open.result.objectStoreNames.contains('drafts')
          ? open.transaction!.objectStore('drafts') : open.result.createObjectStore('drafts');
        if (!drafts.indexNames.contains('scope')) drafts.createIndex('scope', 'scope');
        // The v2/v3 store used one JSON key per actor and game. Migrate in the
        // upgrade transaction so a failed migration cannot delete a draft.
        const entries = drafts.openCursor();
        entries.onsuccess = () => {
          const entry = entries.result;
          if (!entry) return;
          const parts = JSON.parse(String(entry.key)) as string[];
          if (parts.length === 2) {
            const [actorId, gameId] = parts;
            const draft = entry.value as CaptureDraft;
            drafts.add({ scope: draftScope(actorId, gameId), draft }, draftKey(actorId, gameId, draft.key));
            entry.delete();
          }
          entry.continue();
        };
      };
      open.onsuccess = () => { open.result.onversionchange = () => open.result.close(); resolve(open.result); };
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('Закройте старые вкладки кабинета и откройте его заново.'));
    });
  }

  list(actorId: string): Promise<Job[]> {
    return this.read('operations', store => store.index('actor').getAll(actorId));
  }

  create(job: Job, consumeDraft = false): Promise<Job> {
    return this.write<Job>(consumeDraft ? ['operations', 'drafts'] : ['operations'], (tx, done, fail) => {
      const store = tx.objectStore('operations');
      const existing = store.get(job.key);
      existing.onsuccess = () => {
        const prior = existing.result as Job | undefined;
        if (prior) {
          if (prior.actorId !== job.actorId || prior.gameId !== job.gameId ||
              prior.service !== job.service || prior.path !== job.path ||
              (prior.method ?? 'POST') !== (job.method ?? 'POST') ||
              prior.state !== 'done' && (prior.token !== job.token || JSON.stringify(prior.body) !== JSON.stringify(job.body))) {
            return fail(new ApiError(409, 'IDEMPOTENCY_KEY_REUSED'));
          }
          return done(prior);
        }

        if (!consumeDraft) {
          if (!assignmentAction(job)) {
            store.add(job);
            return done(job);
          }
          const candidates = store.index('actor').getAll(job.actorId);
          candidates.onsuccess = () => {
            if ((candidates.result as Job[]).some(other => pendingAssignment(other, job.token)))
              return fail(new ApiError(409, 'ASSIGNMENT_ACTION_PENDING'));
            store.add(job);
            done(job);
          };
          return;
        }

        const drafts = tx.objectStore('drafts');
        const key = draftKey(job.actorId, job.gameId, job.key);
        const current = drafts.get(key);
        current.onsuccess = () => {
          const draft = (current.result as StoredDraft | undefined)?.draft;
          if (draft?.key !== job.key || draft.validationError || !matchesCapture(job, draft))
            return fail(new ApiError(409, 'STALE_DRAFT'));
          store.add(job);
          drafts.delete(key);
          done(job);
        };
      };
    });
  }

  update(previous: Job, job: Job): Promise<boolean> {
    return this.write<boolean>(['operations'], (tx, done) => {
      const store = tx.objectStore('operations');
      const request = store.get(previous.key);
      request.onsuccess = () => {
        const current = request.result as Job | undefined;
        if (!current || !sameRecord(current, previous) || !sameRecord(previous, job) || !pending(current)) return done(false);
        store.put({ ...job, localVersion: (previous.localVersion ?? 0) + 1 });
        done(true);
      };
    });
  }

  async loadDrafts(actorId: string, gameId: string): Promise<CaptureDraft[]> {
    const records = await this.read<StoredDraft[]>('drafts', store => store.index('scope').getAll(draftScope(actorId, gameId)));
    return records.map(record => record.draft);
  }

  saveDraft(actorId: string, gameId: string, draft: CaptureDraft, expectedKey?: string, expectedVersion = 0): Promise<boolean> {
    return this.write<boolean>(['drafts', 'operations'], (tx, done, fail) => {
      const drafts = tx.objectStore('drafts');
      const key = draftKey(actorId, gameId, draft.key);
      const current = drafts.get(key);
      current.onsuccess = () => {
        const saved = (current.result as StoredDraft | undefined)?.draft;
        if (saved?.key !== expectedKey ||
            (saved && (draft.key !== expectedKey || (saved.localVersion ?? 0) !== expectedVersion ||
              !samePhoto(saved, draft)))) return done(false);
        const operation = tx.objectStore('operations').get(draft.key);
        operation.onsuccess = () => {
          if (operation.result) return done(false);
          try {
            drafts.put({ scope: draftScope(actorId, gameId),
              draft: saved ? { ...draft, localVersion: expectedVersion + 1 } : draft }, key);
            done(true);
          } catch (error) { fail(error); }
        };
      };
    });
  }

  clearDraft(actorId: string, gameId: string, expectedKey: string): Promise<boolean> {
    return this.write<boolean>(['drafts'], (tx, done) => {
      const drafts = tx.objectStore('drafts');
      const key = draftKey(actorId, gameId, expectedKey);
      const current = drafts.get(key);
      current.onsuccess = () => {
        if ((current.result as StoredDraft | undefined)?.draft.key !== expectedKey) return done(false);
        drafts.delete(key);
        done(true);
      };
    });
  }

  retryPhoto(previous: Job, key: string, createdAt: number): Promise<boolean> {
    return this.write(['operations'], (tx, done) => {
      const store = tx.objectStore('operations');
      const request = store.get(previous.key);
      request.onsuccess = () => {
        const current = request.result as Job | undefined;
        if (!current || !sameRecord(current, previous) || !canRetryPhoto(current) || !key || key === current.key)
          return done(false);
        store.add({ ...current, key, createdAt, state: 'queued', operation: undefined,
          resultId: undefined, error: undefined, localVersion: 0 });
        store.delete(current.key);
        done(true);
      };
    });
  }

  delete(job: Job): Promise<boolean> {
    return this.write<boolean>(['operations'], (tx, done) => {
      const store = tx.objectStore('operations');
      const current = store.get(job.key);
      current.onsuccess = () => {
        if (!sameRecord(current.result, job) || pending(current.result)) return done(false);
        store.delete(job.key);
        done(true);
      };
    });
  }

  private async read<T>(name: string, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await this.opened;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(name, 'readonly');
      const request = action(transaction.objectStore(name));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }

  private async write<T>(names: string[], action: (transaction: IDBTransaction, done: (result: T) => void,
    fail: (error: unknown) => void) => void): Promise<T> {
    const database = await this.opened;
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(names, 'readwrite', { durability: 'strict' });
      let result: T;
      let failure: unknown;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure ?? transaction.error);
      transaction.onerror = () => reject(failure ?? transaction.error);
      const fail = (error: unknown) => { failure = error; transaction.abort(); };
      try { action(transaction, value => { result = value; }, fail); }
      catch (error) { fail(error); }
    });
  }
}
