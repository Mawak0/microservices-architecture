import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { Workstation } from '../app';
import type { CaptureDraft } from '../ports';

export type PreviewState = 'checking' | 'verified' | 'unverified' | 'rejected';
type Preview = { key: string; attempt: number; online: boolean; state: PreviewState };
type StorageState =
  | { stage: 'loading' | 'ready' | 'unavailable'; draft?: CaptureDraft }
  | { stage: 'unsaved'; draft: CaptureDraft; conflict?: boolean };

function permanentRejection(error: unknown): string | undefined {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 &&
      ![401, 408, 429].includes(error.status)) return error.code;
  return undefined;
}

function changedPreview(previous: CaptureDraft, next: CaptureDraft) {
  return previous.validationError !== next.validationError ||
    JSON.stringify(previous.blank) !== JSON.stringify(next.blank);
}

/** Keeps a single capture with its original bytes and idempotency key until it is discarded or queued atomically. */
export function useCaptureDraft({ actor, game, drafts, api, online, setDirty, setCaptureUnsafe }: Workstation) {
  const [storage, setStorage] = useState<StorageState>({ stage: 'loading' });
  const current = useRef<StorageState>(storage);
  const [preview, setPreview] = useState<Preview>();
  const [attempt, setAttempt] = useState(0);
  const active = useRef(false);
  const reads = useRef(0);

  const apply = useCallback((next: StorageState) => {
    if (!active.current) return;
    current.current = next;
    setStorage(next);
    setDirty(!!next.draft);
    setCaptureUnsafe?.(next.stage === 'unsaved');
  }, [setDirty, setCaptureUnsafe]);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    const previous = current.current;
    if (previous.stage === 'unsaved') return;
    apply({ stage: 'loading', draft: previous.draft });
    try {
      let draft = await drafts.loadDraft(actor.id, game.id);
      if (active.current && reads.current === read) {
        // Never forget a known rejection after an unsuccessful metadata write while offline.
        if (previous.stage === 'unavailable' && previous.draft?.key === draft?.key &&
            previous.draft?.validationError && draft && !draft.validationError)
          draft = { ...draft, validationError: previous.draft.validationError };
        apply({ stage: 'ready', draft });
        setAttempt(value => value + 1);
      }
    } catch {
      if (active.current && reads.current === read) apply({ stage: 'unavailable', draft: previous.draft });
    }
  }, [actor.id, game.id, drafts, apply]);

  useEffect(() => {
    active.current = true;
    void reload();
    return () => {
      active.current = false;
      reads.current++;
      current.current = { stage: 'loading' };
      setDirty(false);
      setCaptureUnsafe?.(false);
    };
  }, [reload, setDirty, setCaptureUnsafe]);

  const draft = storage.draft;
  const key = draft?.key;
  const stage = storage.stage;
  useEffect(() => {
    if (!key || stage !== 'ready') return;
    const captured = current.current.draft;
    if (!captured || captured.key !== key) return;
    let closed = false;
    const isCurrent = () => !closed && current.current.stage === 'ready' && current.current.draft?.key === key;
    function show(state: PreviewState) {
      if (isCurrent()) setPreview({ key: key!, attempt, online, state });
    }
    if (!online) {
      show(captured.validationError ? 'rejected' : 'unverified');
      return;
    }
    show('checking');
    async function verify() {
      const selected = captured!;
      const retake = selected.retake;
      let next: CaptureDraft;
      try {
        const blank = await api.command<NonNullable<CaptureDraft['blank']>>({
          service: 'intake', path: '/receipts/preview',
          body: { gameId: game.id, qrToken: selected.scan.qrToken,
            ...(retake ? { retake: { receiptId: retake.receiptId, checkId: retake.checkId, retakeId: retake.id } } : {}) },
        });
        // A preview must identify this exact original blank, including a recovered retake.
        if (!blank || !blank.blankId || !blank.teamId || !blank.taskNumber) {
          show(selected.validationError ? 'rejected' : 'unverified');
          return;
        }
        if (retake && (blank.blankId !== retake.blankId || blank.teamId !== retake.teamId || blank.taskNumber !== retake.taskNumber))
          throw new ApiError(422, 'QR_MISMATCH');
        next = { ...selected, blank, validationError: undefined };
      } catch (error) {
        const code = permanentRejection(error);
        if (!code) { show(selected.validationError ? 'rejected' : 'unverified'); return; }
        next = { ...selected, blank: undefined, validationError: retake && code === 'NOT_FOUND' ? 'RETAKE_CONFLICT' : code };
      }
      if (!isCurrent()) return;
      // Avoid concurrent tabs writing identical preview metadata back and forth.
      if (!changedPreview(selected, next)) { show(next.validationError ? 'rejected' : 'verified'); return; }
      const version = selected.localVersion ?? 0;
      try {
        if (!await drafts.saveDraft(actor.id, game.id, next, key, version)) {
          if (isCurrent()) await reload();
          return;
        }
        if (isCurrent()) {
          apply({ stage: 'ready', draft: { ...next, localVersion: version + 1 } });
          show(next.validationError ? 'rejected' : 'verified');
        }
      } catch {
        if (isCurrent()) apply({ stage: 'unavailable', draft: next });
      }
    }
    void verify();
    return () => { closed = true; };
  }, [actor.id, game.id, api, key, stage, attempt, online, drafts, apply, reload]);

  const validation: PreviewState = !draft ? 'unverified' : !online
    ? draft.validationError ? 'rejected' : 'unverified'
    : preview && preview.key === key && preview.attempt === attempt && preview.online && stage === 'ready'
      ? preview.state : 'checking';

  async function persistCandidate(next: CaptureDraft) {
    apply({ stage: 'unsaved', draft: next });
    try {
      if (await drafts.saveDraft(actor.id, game.id, next)) {
        apply({ stage: 'ready', draft: next });
      } else {
        // Preserve the second photograph without overwriting another tab's existing draft.
        apply({ stage: 'unsaved', draft: next, conflict: true });
      }
    } catch {
      apply({ stage: 'unsaved', draft: next });
    }
  }

  async function retrySave() {
    const pending = current.current;
    if (pending.stage === 'unsaved') await persistCandidate(pending.draft);
  }

  async function discard(keyToDiscard: string) {
    const before = current.current;
    if (before.stage === 'unsaved' && before.draft.key === keyToDiscard) {
      apply({ stage: 'ready' });
      await reload();
      return true;
    }
    if (!await drafts.clearDraft(actor.id, game.id, keyToDiscard)) {
      if (active.current) await reload();
      return false;
    }
    forget(keyToDiscard);
    return true;
  }

  function forget(consumedKey: string) {
    if (current.current.draft?.key === consumedKey) apply({ stage: 'ready' });
  }

  return { draft, validation, restoring: stage === 'loading', storageError: stage === 'unavailable',
    unsaved: stage === 'unsaved', conflictingDraft: stage === 'unsaved' && storage.conflict,
    reload, create: persistCandidate, retrySave, discard, forget,
    beginCapture: () => setCaptureUnsafe?.(true),
    finishCapture: () => {
      if (active.current && current.current.stage !== 'unsaved') setCaptureUnsafe?.(false);
    },
    refresh: () => setAttempt(value => value + 1) };
}
