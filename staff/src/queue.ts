import { ApiError, json, pendingOperation, type Command, type StaffApi } from './api';

export type JobState = 'queued' | 'accepted' | 'done' | 'conflict';
export interface Job extends Command {
  key: string;
  actorId: string;
  gameId: string;
  label: string;
  state: JobState;
  createdAt: number;
  operation?: string;
  resultId?: string;
  error?: string;
  /** Local fencing version for concurrent tabs. Older stored entries start at zero. */
  localVersion?: number;
}
export interface JobStore {
  list(actorId: string): Promise<Job[]>;
  create(job: Job, consumeDraft?: boolean): Promise<Job>;
  update(previous: Job, job: Job): Promise<boolean>;
  delete(job: Job): Promise<boolean>;
  retryPhoto(previous: Job, key: string, createdAt: number): Promise<boolean>;
}
interface RemoteStatus { status: string; resourceId?: string; code?: string; lastError?: string }
/** All terminal actions on the same assignment compete for one local lease. */
export const assignmentAction = (job: Command) => job.service === 'review' && !!job.token &&
  /^\/(?:checks\/[^/]+\/(?:verdict|retakes|release)|appeals\/[^/]+\/(?:resolve|release))$/.test(job.path);
export const pendingAssignment = (job: Job, token?: string) =>
  !!token && job.token === token && assignmentAction(job) && pending(job.state);
const pending = (state: JobState) => state === 'queued' || state === 'accepted';
// A new key is safe only after a definitive business rejection that can stop
// applying when the admission state changes. A transport error, status lookup
// failure or a stale retake must never create another submission.
export function canRetryPhoto(job: Job): boolean {
  if (job.state !== 'conflict' || job.service !== 'intake' ||
      (job.method ?? 'POST') !== 'POST' ||
      job.error !== 'RETAKE_APPROVAL_REQUIRED') return false;
  const body = job.body as { qrToken?: string; imageBase64?: string; imageMediaType?: string;
    legibilityConfirmed?: boolean; gameId?: string; retakeId?: string; checkId?: string } | undefined;
  if (body?.legibilityConfirmed !== true || !body.qrToken || !body.imageBase64 ||
      !['image/png', 'image/jpeg'].includes(body.imageMediaType ?? '')) return false;
  return /^\/receipts\/[^/]+\/retakes$/.test(job.path) && !!body.retakeId && !!body.checkId;
}

type Lock = (name: string, run: () => Promise<void>) => Promise<unknown>;

export const lockTab: Lock = (name, run) =>
  navigator.locks ? navigator.locks.request(name, { ifAvailable: true }, lock => lock ? run() : undefined) : run();

export class OperationQueue {
  private running?: Promise<unknown>;
  readonly changed = new EventTarget();

  constructor(private readonly api: Pick<StaffApi, 'actorId' | 'read' | 'submit'>, private readonly store: JobStore,
    private readonly lock: Lock = lockTab) {}

  async enqueue(gameId: string, label: string, command: Command, consumeDraft = false): Promise<Job> {
    const job: Job = {
      ...command, key: command.key ?? crypto.randomUUID(), createdAt: Date.now(),
      gameId, label, actorId: this.api.actorId, state: 'queued',
    };
    const stored = await this.store.create(job, consumeDraft);
    this.notify();
    return stored;
  }

  list() { return this.store.list(this.api.actorId); }

  async remove(job: Job) {
    if (job.actorId !== this.api.actorId || pending(job.state)) return;
    if (await this.store.delete(job)) this.notify();
  }

  async retryPhoto(job: Job): Promise<boolean> {
    if (job.actorId !== this.api.actorId || !canRetryPhoto(job)) return false;
    const retried = await this.store.retryPhoto(job, crypto.randomUUID(), Date.now());
    this.notify();
    return retried;
  }

  flush(): Promise<unknown> {
    if (!this.running) {
      this.running = this.lock('olympiad-outbox:' + this.api.actorId, async () => {
        const jobs = (await this.list()).filter(job => pending(job.state)).sort((a, b) => a.createdAt - b.createdAt);
        for (const job of jobs) {
          const updated = await advance(job, this.api);
          if (updated !== job && await this.store.update(job, updated)) this.notify();
        }
      }).finally(() => { this.running = undefined; });
    }
    return this.running;
  }

  private notify() { this.changed.dispatchEvent(new Event('change')); }
}

export async function advance(job: Job, api: Pick<StaffApi, 'read' | 'submit'>): Promise<Job> {
  try {
    if (job.operation) {
      const status = await api.read<RemoteStatus>(job.service, job.operation, AbortSignal.timeout(8_000), job.gameId);
      if (status.status === 'Completed') return confirmed(job, status.resourceId);
      if (status.status === 'Failed') return { ...job, state: 'conflict', error: status.lastError ?? status.code ?? 'REQUEST_FAILED' };
      return job;
    }
    const response = await api.submit(job, AbortSignal.timeout(12_000));
    const location = pendingOperation(response);
    if (location) return { ...job, operation: location, state: 'accepted' };
    const data = await json<{ id?: string } | undefined>(response);
    return confirmed(job, data?.id);
  } catch (error) {
    if (!(error instanceof ApiError)) return job;
    // A failed status read does not establish that the already accepted operation failed.
    // If its identifier is unavailable, replay the original request with the exact same key and bytes.
    if (job.operation) return error.status === 404 ? { ...job, operation: undefined, state: 'queued' } : job;
    if ([401, 408, 429].includes(error.status) || error.status >= 500 || error.code === 'SESSION_CHANGED') return job;
    return { ...job, state: 'conflict', error: error.code };
  }
}

function confirmed(job: Job, resultId?: string): Job {
  // An intake receipt or retake always returns an identifier after durable delivery. An empty
  // successful response (for example a proxy error) isn't proof that we can delete the photo.
  const photo = job.service === 'intake' && (job.path === '/receipts' || /^\/receipts\/[^/]+\/retakes$/.test(job.path));
  if (photo && (typeof resultId !== 'string' || !resultId.trim())) return job;
  return { ...job, body: undefined, token: undefined, state: 'done', resultId };
}
