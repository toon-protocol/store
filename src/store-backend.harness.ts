/**
 * Test harness for the `POST /store` seam: the real backend and the real
 * kind:5094 job handler, with only the Arweave network call faked.
 */

import type { ArweaveUploadAdapter } from '@toon-protocol/sdk';
import { createArweaveJobHandler } from './arweave-job-handler.js';
import { startStoreBackend } from './store-backend.js';

export interface RecordedUpload {
  data: Buffer;
  tags?: Record<string, string>;
  txId: string;
}

/** Records every upload it receives instead of touching the network. */
export function createRecordingAdapter(): ArweaveUploadAdapter & { uploads: RecordedUpload[] } {
  const uploads: RecordedUpload[] = [];
  return {
    uploads,
    async upload(data, tags) {
      const txId = `stub-tx-${uploads.length + 1}-${data.length}`;
      uploads.push({ data, tags, txId });
      return { txId };
    },
  };
}

/**
 * Runs `run` against a real store backend on a free port, then closes it.
 * `verifySignatures: false` is the backend's own `devMode`, for a test whose
 * events are too large to be worth hashing.
 */
export async function withRealBackend(
  adapter: ArweaveUploadAdapter,
  run: (url: string) => Promise<void>,
  options: { verifySignatures?: boolean } = {}
): Promise<void> {
  const { handle, chunkManager } = createArweaveJobHandler({ turboAdapter: adapter });
  const backend = startStoreBackend({
    handle,
    handlerPort: 0,
    devMode: options.verifySignatures === false,
  });
  const address = (backend as unknown as { address(): { port: number } }).address();
  try {
    await run(`http://127.0.0.1:${address.port}/store`);
  } finally {
    chunkManager.destroyAll();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
}
