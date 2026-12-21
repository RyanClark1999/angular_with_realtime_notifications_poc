import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { NotificationStore } from './notification-store';

/** A fake SSE response whose events the test pushes in. */
function fakeStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  return {
    response: new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
    send: (event: string, data: unknown) =>
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
  };
}

const note = (id: string, createdAt: string, readAt: string | null = null) => ({
  id,
  text: `note ${id}`,
  createdAt,
  readAt,
});

/** A JWT with an expiry an hour away. The signature isn't checked client side. */
const token = `x.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 3600 }))}.x`;

describe('NotificationStore', () => {
  let store: NotificationStore;
  let stream: ReturnType<typeof fakeStream>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting(), NotificationStore],
    });
    store = TestBed.inject(NotificationStore);
    stream = fakeStream();
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(stream.response);

    store.connect({ baseUrl: '/w1', userId: 'userA' });
    TestBed.inject(HttpTestingController).expectOne('/w1/dev/token').flush({ token });
    await settle();
  });

  afterEach(() => {
    store.disconnect();
    fetchSpy.mockRestore();
  });

  it('sends the JWT in the Authorization header', () => {
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/w1/notifications/stream');
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${token}`);
  });

  it('shows the snapshot without toasts, then toasts live notifications', async () => {
    stream.send('hello', { worker: 'worker-1', userId: 'userA' });
    stream.send('snapshot', [note('1', '2026-01-01T00:00:00Z')]);
    stream.send('notification', note('2', '2026-01-02T00:00:00Z'));
    await settle();

    expect(store.status()).toBe('connected');
    expect(store.worker()).toBe('worker-1');
    expect(store.notifications().map((n) => n.id)).toEqual(['2', '1']);
    expect(store.toasts().map((n) => n.id)).toEqual(['2']);
    expect(store.unreadCount()).toBe(2);
  });

  it('ignores a live notification it already has from the snapshot', async () => {
    stream.send('snapshot', [note('1', '2026-01-01T00:00:00Z')]);
    stream.send('notification', note('1', '2026-01-01T00:00:00Z'));
    await settle();

    expect(store.notifications()).toHaveLength(1);
    expect(store.toasts()).toEqual([]);
  });

  it('applies read events from the user\'s other tabs and devices', async () => {
    stream.send('snapshot', [note('1', '2026-01-01T00:00:00Z')]);
    stream.send('read', { id: '1' });
    await settle();

    expect(store.unreadCount()).toBe(0);
  });

  it('treats anything missing from a new snapshot as read elsewhere', async () => {
    stream.send('snapshot', [note('1', '2026-01-01T00:00:00Z'), note('2', '2026-01-02T00:00:00Z')]);
    stream.send('snapshot', [note('2', '2026-01-02T00:00:00Z')]);
    await settle();

    expect(store.notifications().map((n) => [n.id, n.readAt !== null])).toEqual([
      ['2', false],
      ['1', true],
    ]);
  });
});
