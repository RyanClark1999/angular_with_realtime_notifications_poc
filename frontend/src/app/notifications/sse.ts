/**
 * A Server-Sent Events reader for `fetch`.
 *
 * The browser's EventSource can't send an Authorization header, so we read the
 * stream ourselves. The format is small: `field: value` lines, with a blank
 * line ending each event, and lines starting with `:` being comments.
 */

export interface SseMessage {
  /** `heartbeat` for comment lines, else the `event:` field (default `message`). */
  readonly event: string;
  readonly data: string;
  readonly id?: string;
}

export class SseIdleError extends Error {
  constructor(idleMs: number) {
    super(`No data for ${idleMs / 1000}s, assuming the connection is dead`);
  }
}

/**
 * Yields each message in the stream. Throws SseIdleError if nothing at all,
 * not even a heartbeat, arrives for `idleMs`: a dead network can leave a
 * connection looking open forever.
 */
export async function* readSse(
  body: ReadableStream<Uint8Array>,
  idleMs: number,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  // stream: true keeps a multi-byte character split across chunks intact.
  const decoder = new TextDecoder();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let id: string | undefined;

  try {
    while (true) {
      const { value, done } = await readWithTimeout(reader, idleMs);
      if (done) return;
      buffer += decoder.decode(value, { stream: true });

      // Process complete lines only. The last piece may be half a line.
      const lines = buffer.split(/\r\n|\r|\n/);
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        if (line === '') {
          if (data.length > 0) {
            yield { event: event || 'message', data: data.join('\n'), id };
          }
          event = '';
          data = [];
          id = undefined;
        } else if (line.startsWith(':')) {
          yield { event: 'heartbeat', data: line.slice(1).trim() };
        } else {
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          const fieldValue = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = fieldValue;
          else if (field === 'data') data.push(fieldValue);
          else if (field === 'id') id = fieldValue;
        }
      }
    }
  } finally {
    // Runs on errors and when the caller stops early: closes the connection.
    reader.cancel().catch(() => undefined);
  }
}

function readWithTimeout<T>(
  reader: ReadableStreamDefaultReader<T>,
  ms: number,
): Promise<ReadableStreamReadResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SseIdleError(ms)), ms);
  });
  return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
}
