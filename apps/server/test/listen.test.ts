import { createServer, type AddressInfo } from 'node:net';
import { fastify } from 'fastify';
import { describe, expect, it } from 'vitest';
import { bindFailureMessage } from '../src/listen.js';

async function bindError(host: string, port: number): Promise<unknown> {
  const app = fastify();
  try {
    await app.listen({ host, port });
  } catch (error) {
    return error;
  } finally {
    await app.close();
  }
  throw new Error('expected the bind to fail');
}

describe('bindFailureMessage', () => {
  it('points at vLLM and the cutover steps when the port is taken', async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const { port } = holder.address() as AddressInfo;
    try {
      const message = bindFailureMessage(
        'proxy',
        '127.0.0.1',
        port,
        await bindError('127.0.0.1', port),
      );
      expect(message).toContain(`The proxy cannot listen on 127.0.0.1:${port}`);
      expect(message).toContain('vLLM');
      expect(message).toContain('docs/cutover.md');
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it('says so when the address is not on this machine', async () => {
    const message = bindFailureMessage('proxy', '192.0.2.1', 8000, await bindError('192.0.2.1', 0));
    expect(message).toContain('not on this machine');
  });

  it('copes with an error that has no code', () => {
    expect(bindFailureMessage('dashboard', '127.0.0.1', 1, new Error('x'))).toContain('unknown');
  });
});
