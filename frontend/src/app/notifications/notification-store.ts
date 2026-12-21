import { HttpClient } from '@angular/common/http';
import { computed, DestroyRef, inject, Service, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { readSse, SseMessage } from './sse';

export interface AppNotification {
  readonly id: string;
  readonly text: string;
  readonly createdAt: string;
  readonly readAt: string | null;
}

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface LogEntry {
  readonly id: number;
  readonly at: Date;
  readonly text: string;
}

export interface Connection {
  /** Where the backend is, e.g. `/w1` (proxied to worker 1). */
  readonly baseUrl: string;
  readonly userId: string;
}

/** The server sends a heartbeat every 15s, so this much silence means trouble. */
const IDLE_TIMEOUT_MS = 40_000;
const TOAST_MS = 5_000;
const MAX_LOG = 40;

/**
 * One SSE connection and the notifications it has received.
 *
 * Normally you'd have one per app. Here each panel provides its own, so one
 * page can pretend to be several browsers.
 */
@Service({ autoProvided: false })
export class NotificationStore {
  private readonly http = inject(HttpClient);

  private readonly _status = signal<ConnectionStatus>('disconnected');
  private readonly _notifications = signal<readonly AppNotification[]>([]);
  private readonly _toasts = signal<readonly AppNotification[]>([]);
  private readonly _log = signal<readonly LogEntry[]>([]);
  private readonly _worker = signal<string | undefined>(undefined);

  readonly status = this._status.asReadonly();
  /** Newest first. */
  readonly notifications = this._notifications.asReadonly();
  readonly toasts = this._toasts.asReadonly();
  readonly log = this._log.asReadonly();
  /** The worker process that holds our connection, from the `hello` event. */
  readonly worker = this._worker.asReadonly();
  readonly unreadCount = computed(
    () => this._notifications().filter((n) => n.readAt === null).length,
  );

  private connection?: Connection;
  private abort?: AbortController;
  private token?: { value: string; expiresAt: number };
  private nextLogId = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.disconnect());
  }

  connect(connection: Connection): void {
    this.disconnect();
    this.connection = connection;
    this.abort = new AbortController();
    void this.run(connection, this.abort.signal);
  }

  disconnect(): void {
    if (!this.abort) return;
    this.abort.abort();
    this.abort = undefined;
    this._status.set('disconnected');
    this._worker.set(undefined);
    this.addLog('disconnected');
  }

  async markRead(id: string): Promise<void> {
    const connection = this.requireConnection();
    const headers = { Authorization: `Bearer ${await this.getToken(connection)}` };
    await firstValueFrom(
      this.http.post(`${connection.baseUrl}/notifications/${id}/read`, null, { headers }),
    );
    // The `read` event will say the same, but this keeps the UI snappy and
    // works while disconnected.
    this.setRead(id);
  }

  dismissToast(id: string): void {
    this._toasts.update((toasts) => toasts.filter((t) => t.id !== id));
  }

  /** Connect, read until the stream ends, wait, repeat. Stops when aborted. */
  private async run(connection: Connection, abort: AbortSignal): Promise<void> {
    let failures = 0;
    while (!abort.aborted) {
      this._status.set(failures === 0 ? 'connecting' : 'reconnecting');
      try {
        const response = await fetch(`${connection.baseUrl}/notifications/stream`, {
          headers: {
            Authorization: `Bearer ${await this.getToken(connection)}`,
            Accept: 'text/event-stream',
          },
          signal: abort,
        });
        if (response.status === 401) this.token = undefined;
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

        for await (const message of readSse(response.body, IDLE_TIMEOUT_MS)) {
          failures = 0;
          this.handle(message);
        }
        // Normal when the token expires. We reconnect with a new one.
        this.addLog('stream closed by server');
      } catch (error) {
        if (abort.aborted) return;
        failures++;
        this.addLog(`connection failed: ${error instanceof Error ? error.message : error}`);
      }
      if (abort.aborted) return;
      this._status.set('reconnecting');
      this._worker.set(undefined);
      // Exponential backoff with jitter, so a restarted server isn't hit by
      // every client at the same instant.
      const delay = Math.min(30_000, 500 * 2 ** failures) * (0.5 + Math.random() / 2);
      await sleep(delay, abort);
    }
  }

  private handle(message: SseMessage): void {
    if (message.event === 'heartbeat') {
      this.addLog(': heartbeat');
      return;
    }
    this.addLog(`${message.event}: ${message.data}`);
    const data: unknown = JSON.parse(message.data);

    switch (message.event) {
      case 'hello':
        this._worker.set((data as { worker: string }).worker);
        this._status.set('connected');
        break;
      case 'snapshot':
        this.applySnapshot(data as AppNotification[]);
        break;
      case 'notification': {
        const notification = data as AppNotification;
        // Already have it? Expected after a reconnect: see notification_events().
        if (this._notifications().some((n) => n.id === notification.id)) return;
        this._notifications.update((list) => [notification, ...list]);
        this.showToast(notification);
        break;
      }
      case 'read':
        this.setRead((data as { id: string }).id);
        break;
    }
  }

  /**
   * The snapshot is everything unread. Anything we have that isn't in it was
   * read somewhere else while we were disconnected.
   */
  private applySnapshot(unread: readonly AppNotification[]): void {
    const unreadIds = new Set(unread.map((n) => n.id));
    const now = new Date().toISOString();
    const readElsewhere = this._notifications()
      .filter((n) => !unreadIds.has(n.id))
      .map((n) => (n.readAt ? n : { ...n, readAt: now }));
    this._notifications.set(
      [...unread, ...readElsewhere].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    );
  }

  private setRead(id: string): void {
    const now = new Date().toISOString();
    this._notifications.update((list) =>
      list.map((n) => (n.id === id && !n.readAt ? { ...n, readAt: now } : n)),
    );
    this.dismissToast(id);
  }

  private showToast(notification: AppNotification): void {
    this._toasts.update((toasts) => [...toasts, notification]);
    setTimeout(() => this.dismissToast(notification.id), TOAST_MS);
  }

  /** Stands in for your auth library: reuses the token until it's nearly expired. */
  private async getToken(connection: Connection): Promise<string> {
    if (this.token && this.token.expiresAt - Date.now() > 10_000) return this.token.value;
    const { token } = await firstValueFrom(
      this.http.post<{ token: string }>(`${connection.baseUrl}/dev/token`, {
        user_id: connection.userId,
        // Short on purpose, so you can watch the stream close and reconnect.
        lifetime_seconds: 120,
      }),
    );
    this.token = { value: token, expiresAt: jwtExpiry(token) };
    return token;
  }

  private requireConnection(): Connection {
    if (!this.connection) throw new Error('Not connected');
    return this.connection;
  }

  private addLog(text: string): void {
    const entry = { id: this.nextLogId++, at: new Date(), text };
    this._log.update((log) => [entry, ...log].slice(0, MAX_LOG));
  }
}

/** Reads `exp` without verifying the signature: only the server can verify. */
function jwtExpiry(token: string): number {
  const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return (JSON.parse(atob(payload)) as { exp: number }).exp * 1000;
}

function sleep(ms: number, abort: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    abort.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}
