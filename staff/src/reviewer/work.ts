import { filterUrl } from '../query';
import type { StaffClient } from '../ports';
import { ApiError } from '../api';
import { pendingAssignment, type Job } from '../queue';

export type Verdict = 'correct' | 'incorrect';
export type Lane = 'checks' | 'appeals';
export interface Lease { token: string; expiresAt: string }
export interface Check {
  recheckReason?: string; taskId?: string;
  id: string; receiptId: string; teamId: string; taskNumber: string; referenceAnswer?: string; imageRef?: string;
  imageVersion: number; revision: number; status: string; verdict?: Verdict; originalVerdict?: Verdict;
  lease?: Lease; history?: { verdict: Verdict; actorId: string; recordedAt: string; reason?: string }[];
}
export interface Appeal { id: string; check: Check; reason?: string }
export interface Work { check: Check; id: string; lane: Lane; reason?: string; photo?: Blob; observedActions?: string }
export interface Activity { assignments: Check[]; decisions: Check[]; nextOffset: number | null; activeAppeals?: Appeal[] }
export const verdictText = (value?: Verdict) => value === 'correct' ? 'Верно' : value === 'incorrect' ? 'Неправильно' : 'Ожидает';
export const opposite = (value?: Verdict): Verdict => value === 'correct' ? 'incorrect' : 'correct';
export const latestVerdict = (check: Check) => check.verdict ?? check.history?.at(-1)?.verdict ?? check.originalVerdict;
export const validLease = (work: Work, now = Date.now()) => !!work.check.lease && Date.parse(work.check.lease.expiresAt) > now;
export const sameAssignment = (current: Work | undefined, work: Work) => current?.id === work.id &&
  current.lane === work.lane && current.check.id === work.check.id &&
  current.check.lease?.token === work.check.lease?.token && current.check.imageVersion === work.check.imageVersion;

export async function withPhoto(api: StaffClient, work: Work, signal?: AbortSignal): Promise<Work> {
  const { imageRef, receiptId, imageVersion } = work.check;
  const ref = imageRef?.match(/^\/receipts\/([a-zA-Z0-9_-]+)\/image(?:\/versions\/(\d+))?$/);
  // Never pair the mutable latest-image alias with an old assignment's version.
  if (ref?.[1] === receiptId && Number.isSafeInteger(imageVersion) && imageVersion > 0 &&
      (!ref[2] || Number(ref[2]) === imageVersion)) {
    try {
      return { ...work, photo: await api.artifact('intake', '/receipts/' + receiptId + '/image/versions/' + imageVersion, signal) };
    }
    catch { return work; }
  }
  return work;
}

// A recheck can reuse the case ID. Exclude only the exact previous lease.
export async function acquireWork(api: StaffClient, gameId: string, lane: Lane,
    jobs: () => Promise<Job[]>, now: () => number, excludedToken?: string, reserveOnly = false) {
  const before = await jobs();
  const current = await api.read<Activity>('review', filterUrl('/checks/activity', { gameId, limit: 1 }),
    AbortSignal.timeout(8_000));
  const own = availableAssignments(current, before, lane, now())
    .find(item => item.check.lease?.token !== excludedToken);
  const assigned = own ?? await nextWork(api, gameId, lane, excludedToken);
  const item = assigned && !reserveOnly ? await withPhoto(api, assigned) : assigned;
  const latest = await jobs();
  return item && validLease(item, now()) && !latest.some(job => pendingAssignment(job, item.check.lease?.token))
    ? { ...item, observedActions: completedActions(item, before, gameId) } : undefined;
}

export async function nextWork(api: StaffClient, gameId: string, lane: Lane, excludedToken?: string): Promise<Work | undefined> {
  if (lane === 'checks') {
    const check = await api.command<Check | undefined>({ service: 'review', path: '/checks/next', body: { gameId } });
    if (check?.id && check.lease && check.lease.token !== excludedToken) return { id: check.id, lane, check };
  } else {
    const appeal = await api.command<Appeal | undefined>({ service: 'review', path: '/appeals/next', body: { gameId } });
    if (appeal?.id && appeal.check.lease && appeal.check.lease.token !== excludedToken) return { ...appeal, lane };
  }
}

export async function renewOrRelease(api: StaffClient, work: Work, action: 'renew' | 'release'): Promise<Work> {
  const value = await api.command<Check | Appeal | undefined>({
    service: 'review', path: '/' + work.lane + '/' + encodeURIComponent(work.id) + '/' + action,
    token: work.check.lease?.token,
  });
  if (!value) return work;
  const check = 'check' in value ? value.check : value;
  const updated = { ...work, check, id: 'check' in value ? value.id : check.id };
  if (action === 'renew' && !sameAssignment(updated, work)) throw new ApiError(409, 'STALE_ASSIGNMENT');
  return check.lease ? updated : work;
}

/** Reuse the actor's live assignments, including appeals, before acquiring more.
 * A saved disposition owns its lease until the server acknowledges or rejects it. */
export function availableAssignments(activity: Activity | undefined, jobs: Job[], lane: Lane, now = Date.now()): Work[] {
  const candidates: Work[] = lane === 'checks'
    ? (activity?.assignments ?? []).filter(check => check.status === 'checking').map(check => ({ id: check.id, lane, check }))
    : (activity?.activeAppeals ?? []).map(appeal => ({ ...appeal, lane }));
  return candidates.filter(work => validLease(work, now) && !jobs.some(job => pendingAssignment(job, work.check.lease?.token)));
}

/** Completed outbox rows intentionally no longer carry the token. A changed
 * set of such actions is evidence to recheck this exact assignment, not proof
 * of invalidity: a later assignment may have the same check ID. */
export function completedActions(work: Work, jobs: Job[], gameId: string): string {
  const check = '/checks/' + work.check.id;
  const appeal = '/appeals/' + work.id;
  return JSON.stringify(jobs.filter(job => job.gameId === gameId && job.service === 'review' && job.state === 'done' &&
    ([check + '/verdict', check + '/release', check + '/retakes', check + '/corrections'].includes(job.path) ||
      work.lane === 'appeals' && [appeal + '/resolve', appeal + '/release'].includes(job.path)))
    .map(job => job.key).sort());
}
