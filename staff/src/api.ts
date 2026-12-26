import type { Actor, Directory, Service } from './types';
import { ServerClock } from './server-clock';

export type HttpMethod = 'POST' | 'PUT';
export interface Command {
  service: Service;
  path: string;
  method?: HttpMethod;
  body?: object;
  token?: string;
  key?: string;
  gameId?: string;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export async function json<T>(response: Response): Promise<T> {
  if (response.status === 204) return undefined as T;
  if (!response.ok) {
    const value = await response.json().catch(() => undefined);
    throw new ApiError(response.status, typeof value?.code === 'string' ? value.code :
      (response.status === 404 ? 'NOT_FOUND' : 'REQUEST_FAILED'));
  }
  return await response.json() as T;
}

export function pendingOperation(response: Response) {
  const location = response.headers.get('Operation-Location');
  const status = response.headers.get('Operation-Status');
  const pending = response.status === 202 || ['Accepted', 'Running', 'AwaitingCheckpoint', 'Compensating'].includes(status ?? '');
  if (!pending) {
    // Never mistake a successful-looking HTTP response for completion of a failed operation.
    if (response.ok && status === 'Failed') throw new ApiError(503, 'INVALID_OPERATION');
    return null;
  }
  if (!location || !/^\/operations\/[a-zA-Z0-9_-]+$/.test(location)) throw new ApiError(503, 'INVALID_OPERATION');
  return location;
}

export type Requester = typeof fetch;

function boundedSignal(milliseconds: number, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function sessionHeaders(actorId?: string): HeadersInit | undefined {
  return actorId === undefined ? undefined : { 'X-Staff-Actor': actorId };
}
export class StaffApi {
  constructor(readonly actorId: string, private readonly send: Requester = (input, options) => fetch(input, options),
    private readonly gameId?: string, private readonly onSessionExpired?: () => void,
    private readonly session = { expired: false }, private readonly clock = new ServerClock()) {}

  serverNow() { return this.clock.now(); }

  get sessionExpired() { return this.session.expired; }

  invalidateSession() {
    if (!this.session.expired) {
      this.session.expired = true;
      this.onSessionExpired?.();
    }
  }

  forGame(gameId: string) { return new StaffApi(this.actorId, this.send, gameId, this.onSessionExpired, this.session, this.clock); }

  read<T>(service: Service, path: string, signal?: AbortSignal, gameId?: string) {
    return this.request(service, path, { signal: boundedSignal(12_000, signal) }, gameId).then(json<T>);
  }

  async command<T>(spec: Command): Promise<T> {
    const command = { ...spec, key: spec.key ?? crypto.randomUUID() };
    const deadline = AbortSignal.timeout(12_000);
    try {
      while (!deadline.aborted) {
        const response = await this.submit(command, deadline);
        if (!pendingOperation(response)) return await json<T>(response);
        await response.body?.cancel();
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    } catch (error) {
      // This command owns its deadline. Do not convert a server refusal or a caller cancellation.
      if (error instanceof ApiError || !deadline.aborted) throw error;
    }
    throw new ApiError(503, 'SERVICE_UNAVAILABLE');
  }

  submit(command: Command, signal?: AbortSignal) {
    const headers: Record<string, string> = { 'Idempotency-Key': command.key ?? '' };
    if (command.token) headers['Assignment-Token'] = command.token;
    if (command.body !== undefined) headers['Content-Type'] = 'application/json';
    return this.request(command.service, command.path, {
      method: command.method ?? 'POST',
      body: command.body === undefined ? undefined : JSON.stringify(command.body),
      headers,
      signal,
    }, command.gameId);
  }

  async artifact(service: Service, path: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.request(service, path, { signal: boundedSignal(30_000, signal) });
    if (!response.ok) await json(response);
    return response.blob();
  }

  private async request(service: Service, path: string, init: RequestInit, gameId = this.gameId) {
    if (this.session.expired) throw new ApiError(401, "SESSION_CHANGED");
    const headers = new Headers(init.headers);
    headers.set('X-Staff-Actor', this.actorId);
    if (gameId) headers.set('X-Staff-Game', gameId);
    const response = await this.send('/api/' + service + path, { ...init, headers });
    if (response.ok && service === 'review') this.clock.observe(response.headers.get('Date'));
    if (response.status === 401 || (response.status === 409 &&
        (await response.clone().json().catch(() => undefined))?.code === 'SESSION_CHANGED')) this.invalidateSession();
    return response;
  }
}

export const getSession = (actorId?: string) =>
  fetch('/api/session', { signal: AbortSignal.timeout(8_000), headers: sessionHeaders(actorId) }).then(json<Actor>);
export const getDirectory = (actorId: string) =>
  fetch('/api/context', { signal: AbortSignal.timeout(8_000), headers: sessionHeaders(actorId) }).then(json<Directory>);
