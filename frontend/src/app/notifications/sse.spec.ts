import { readSse, SseIdleError, SseMessage } from './sse';

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      chunks.forEach((chunk) => controller.enqueue(encoder.encode(chunk)));
      controller.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<SseMessage[]> {
  const messages: SseMessage[] = [];
  for await (const message of readSse(stream, 1000)) messages.push(message);
  return messages;
}

describe('readSse', () => {
  it('parses events, heartbeats and multi-line data', async () => {
    const messages = await collect(
      streamOf('event: hello\ndata: {"a":1}\n\n', ': heartbeat\n\n', 'data: line 1\ndata: line 2\n\n'),
    );
    expect(messages).toEqual([
      { event: 'hello', data: '{"a":1}', id: undefined },
      { event: 'heartbeat', data: 'heartbeat' },
      { event: 'message', data: 'line 1\nline 2', id: undefined },
    ]);
  });

  it('handles events split across network chunks and CRLF line endings', async () => {
    const messages = await collect(streamOf('event: notif', 'ication\r\nid: 7\r\nda', 'ta: x\r\n\r\n'));
    expect(messages).toEqual([{ event: 'notification', data: 'x', id: '7' }]);
  });

  it('throws when the connection goes silent', async () => {
    const silent = new ReadableStream<Uint8Array>();
    const read = async () => {
      for await (const _ of readSse(silent, 20));
    };
    await expect(read()).rejects.toBeInstanceOf(SseIdleError);
  });
});
