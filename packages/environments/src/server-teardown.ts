import type { Server } from "node:http";

/**
 * Retryable, idempotent HTTP server teardown (EVL-10). Closing drops live
 * keep-alive connections instead of hanging on cancellation/timeout paths,
 * failures stay visible (thrown, and recorded in `failures`), and a failed
 * teardown can be retried by calling `teardown()` again.
 */
export class ServerTeardown {
  private closed = false;
  readonly failures: string[] = [];

  constructor(private readonly server: Server) {}

  get released(): boolean {
    return this.closed;
  }

  async teardown(): Promise<void> {
    if (this.closed) return;
    this.server.closeAllConnections?.();
    try {
      await new Promise<void>((resolve, reject) => {
        this.server.close((error) => (error ? reject(error) : resolve()));
      });
      this.closed = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.failures.push(message);
      throw error;
    }
  }
}

/** Close the server when the prepare signal aborts (cancellation cleanup). */
export function closeOnAbort(signal: AbortSignal | undefined, teardown: ServerTeardown): void {
  if (!signal) return;
  if (signal.aborted) {
    void teardown.teardown().catch(() => undefined);
    return;
  }
  signal.addEventListener("abort", () => void teardown.teardown().catch(() => undefined), { once: true });
}
