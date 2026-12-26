import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import type { Workstation } from '../app';
import type { CaptureDraft } from '../ports';

export type PreviewState = 'checking' | 'verified' | 'unverified' | 'rejected';
type Preview = { key: string; attempt: number; online: boolean; state: PreviewState };
type StorageState = { saved: CaptureDraft[] } & (
  | { stage: 'loading' | 'ready' | 'unavailable'; draft?: CaptureDraft }
  | { stage: 'unsaved'; draft: CaptureDraft });

function selectSaved(saved: CaptureDraft[], preferred?: string): StorageState {
  return { stage: 'ready', saved, draft: saved.find(item => item.key === preferred) ?? saved[0] };
}

function withSaved(saved: CaptureDraft[], draft: CaptureDraft): CaptureDraft[] {
  return saved.some(item => item.key === draft.key)
    ? saved.map(item => item.key === draft.key ? draft : item)
    : [...saved, draft];
}

function permanentRejection(error: unknown): string | undefined {
  if (error instanceof ApiError && (error.code === 'SESSION_CHANGED' ||
      (error.status === 403 && error.code === 'GAME_ACCESS_DENIED'))) return undefined;
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 &&
      ![401, 408, 429].includes(error.status)) return error.code;
  return undefined;
}

function changedPreview(previous: CaptureDraft, next: CaptureDraft) {
  return previous.validationError !== next.validationError ||
    JSON.stringify(previous.blank) !== JSON.stringify(next.blank);
}

/** Stores independent captures until each is discarded or queued atomically; only the selected one is previewed. */
export function useCaptureDraft({ actor, game, drafts, api, online, setDirty, setCaptureUnsafe }: Workstation) {
  const [storage, setStorage] = useState<StorageState>({ stage: 'loading', saved: [] });
  const current = useRef<StorageState>(storage);
  const [preview, setPreview] = useState<Preview>();
  const [attempt, setAttempt] = useState(0);
  const active = useRef(false);
  const reads = useRef(0);

  const apply = useCallback((next: StorageState) => {
    if (!active.current) return;
    current.current = next;
    setStorage(next);
    setDirty(!!next.draft || next.saved.length > 0);
    setCaptureUnsafe?.(next.stage === 'unsaved');
  }, [setDirty, setCaptureUnsafe]);

  const reload = useCallback(async () => {
    const read = ++reads.current;
    const previous = current.current;
    if (previous.stage === 'unsaved') return;
    apply({ ...previous, stage: 'loading' });
    try {
      let saved = await drafts.loadDrafts(actor.id, game.id);
      if (active.current && reads.current === read) {
        // Never forget a known rejection after an unsuccessful metadata write while offline.
        const rejected = previous.stage === 'unavailable' && previous.draft?.validationError ? previous.draft : undefined;
        if (rejected) saved = saved.map(item => item.key === rejected.key && !item.validationError
          ? { ...item, validationError: rejected.validationError } : item);
        apply(selectSaved(saved, previous.draft?.key));
        setAttempt(value => value + 1);
      }
    } catch {
      if (active.current && reads.current === read) apply({ ...previous, stage: 'unavailable' });
    }
  }, [actor.id, game.id, drafts, apply]);

  useEffect(() => {
    active.current = true;
    void reload();
    return () => {
      active.current = false;
      reads.current++;
      current.current = { stage: 'loading', saved: [] };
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
          const updated = { ...next, localVersion: version + 1 };
          apply({ stage: 'ready', draft: updated, saved: withSaved(current.current.saved, updated) });
          show(next.validationError ? 'rejected' : 'verified');
        }
      } catch {
        if (isCurrent()) apply({ ...current.current, stage: 'unavailable', draft: next });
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
    const saved = current.current.saved;
    apply({ stage: 'unsaved', draft: next, saved });
    try {
      if (!await drafts.saveDraft(actor.id, game.id, next)) return;
      // Do not drop an independently captured photo from the list. Reload also
      // discovers photos written by another tab during the capture.
      if (!active.current) return true;
      apply({ stage: 'ready', draft: next, saved: withSaved(saved, next) });
      await reload();
      return true;
    } catch {
      apply({ stage: 'unsaved', draft: next, saved });
    }
  }

  async function retrySave() {
    const pending = current.current;
    if (pending.stage === 'unsaved') await persistCandidate(pending.draft);
  }

  async function discard(keyToDiscard: string) {
    const before = current.current;
    if (before.stage === 'unsaved' && before.draft.key === keyToDiscard) {
      apply(selectSaved(before.saved));
      await reload();
      return true;
    }
    if (!await drafts.clearDraft(actor.id, game.id, keyToDiscard)) {
      if (active.current) await reload();
      return false;
    }
    await forget(keyToDiscard);
    return true;
  }

  async function forget(consumedKey: string) {
    if (!active.current) return;
    const before = current.current;
    apply(selectSaved(before.saved.filter(item => item.key !== consumedKey),
      before.draft?.key === consumedKey ? undefined : before.draft?.key));
    await reload();
  }

  function select(key: string) {
    if (current.current.stage !== 'ready') return;
    const saved = current.current.saved;
    apply({ stage: 'ready', saved, draft: saved.find(item => item.key === key) });
    setAttempt(value => value + 1);
  }

  return { draft, saved: storage.saved, validation, restoring: stage === 'loading', storageError: stage === 'unavailable',
    unsaved: stage === 'unsaved',
    reload, create: persistCandidate, retrySave, discard, forget, select,
    beginCapture: () => setCaptureUnsafe?.(true),
    finishCapture: () => {
      if (active.current && current.current.stage !== 'unsaved') setCaptureUnsafe?.(false);
    },
    refresh: () => setAttempt(value => value + 1) };
}
