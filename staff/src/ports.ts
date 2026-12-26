import type { Command } from './api';
import type { Job } from './queue';
import type { Service } from './types';

export interface StaffClient {
  readonly actorId: string;
  /** Monotonic estimate of server time, independent of the device clock. */
  serverNow?(): number;
  read<T>(service: Service, path: string, signal?: AbortSignal, gameId?: string): Promise<T>;
  command<T>(command: Command): Promise<T>;
  artifact(service: Service, path: string, signal?: AbortSignal): Promise<Blob>;
}
export interface PendingActions {
  enqueue(gameId: string, label: string, command: Command, consumeDraft?: boolean): Promise<Job>;
  flush(): Promise<unknown>;
  list?(): Promise<Job[]>;
}
export interface CaptureDraft {
  key: string;
  localVersion?: number;
  scan: { qrToken: string; imageBase64: string; imageMediaType: 'image/png' | 'image/jpeg'; url: string; sourceBytes?: number; sentBytes?: number };
  retake?: { id: string; checkId: string; receiptId: string; blankId: string; teamId: string; taskNumber: string;
    requiresApproval: boolean; approved: boolean; imageVersion: number };
  blank?: { blankId: string; teamId: string; taskNumber: string; modifier?: { kind: string; value: number } };
  validationError?: string;
}
export interface CaptureDrafts {
  loadDrafts(actorId: string, gameId: string): Promise<CaptureDraft[]>;
  saveDraft(actorId: string, gameId: string, draft: CaptureDraft, expectedKey?: string, expectedVersion?: number): Promise<boolean>;
  clearDraft(actorId: string, gameId: string, key: string): Promise<boolean>;
}
