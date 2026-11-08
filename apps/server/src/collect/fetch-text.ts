import { request } from 'undici';

export type FetchTextResult = { ok: true; text: string } | { ok: false; reason: string };

export type FetchText = (
  url: string,
  options: { timeoutMs: number; maxBytes: number },
) => Promise<FetchTextResult>;

function reasonOf(error: unknown): string {
  const name = (error as { name?: string }).name;
  return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable';
}

// Reasons are short codes. They reach logs and the UI, so they never carry URLs or response text.
export const fetchText: FetchText = async (url, { timeoutMs, maxBytes }) => {
  try {
    const response = await request(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (response.statusCode !== 200) {
      await response.body.dump();
      return { ok: false, reason: `http_${response.statusCode}` };
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response.body as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) {
        response.body.destroy();
        return { ok: false, reason: 'body_too_large' };
      }
      chunks.push(chunk);
    }
    return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
  } catch (error) {
    return { ok: false, reason: reasonOf(error) };
  }
};
