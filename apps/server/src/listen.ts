import type { FastifyInstance } from 'fastify';

function hint(error: unknown, port: number): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'EADDRINUSE') {
    return `Something else already holds port ${port}. If that is vLLM, it has not been moved off this port yet: see docs/cutover.md.`;
  }
  if (code === 'EADDRNOTAVAIL') {
    return 'That address is not on this machine. Check the bind address setting.';
  }
  return `Error code: ${String(code ?? 'unknown')}.`;
}

export function bindFailureMessage(
  name: string,
  host: string,
  port: number,
  error: unknown,
): string {
  return `The ${name} cannot listen on ${host}:${port}. ${hint(error, port)}`;
}

// Fails instead of waiting for the port, so a clash is seen rather than quietly retried.
export async function listenOrExit(
  app: FastifyInstance,
  name: string,
  host: string,
  port: number,
): Promise<void> {
  try {
    await app.listen({ host, port });
  } catch (error) {
    console.error(bindFailureMessage(name, host, port, error));
    process.exit(1);
  }
  if (host === '0.0.0.0' || host === '::') {
    app.log.warn(`the ${name} is listening on every interface, on port ${port}`);
  }
}
