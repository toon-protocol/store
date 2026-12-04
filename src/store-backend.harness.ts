/**
 * Test harness for the `POST /store` seam: the real backend and the real
 * kind:5094 job handler, with only the Arweave network call faked.
 */

import type { ArweaveUploadAdapter } from '@toon-protocol/sdk';
import { generateSecretKey } from 'nostr-tools/pure';
import { buildBlobStorageRequest } from '@toon-protocol/core';
import { createArweaveJobHandler, type ArweaveJobHandlerConfig } from './arweave-job-handler.js';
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
  options: {
    verifySignatures?: boolean;
    /** Settings of the job handler other than its adapter. */
    handler?: Omit<ArweaveJobHandlerConfig, 'turboAdapter'>;
  } = {}
): Promise<void> {
  const { handle, close } = createArweaveJobHandler({ ...options.handler, turboAdapter: adapter });
  const backend = startStoreBackend({
    handle,
    handlerPort: 0,
    devMode: options.verifySignatures === false,
  });
  const address = (backend as unknown as { address(): { port: number } }).address();
  try {
    await run(`http://127.0.0.1:${address.port}/store`);
  } finally {
    close();
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
}

const secretKey = generateSecretKey();
const base64Zeros = new Map<number, string>();

/**
 * A job request carrying `size` bytes, all equal to `fill`. Its id and
 * signature are stale, so post it with `verifySignatures: false`. Nothing is
 * hashed and each block is encoded once, which keeps a 100 MiB job cheap.
 */
export function jobEvent(
  size: number,
  params: { key: string; value: string }[] = [],
  fill = 0
): unknown {
  const event = buildBlobStorageRequest({ blobData: Buffer.alloc(1), bid: '1', params }, secretKey);
  const key = size * 256 + fill;
  let data = base64Zeros.get(key);
  if (data === undefined) {
    data = Buffer.alloc(size, fill).toString('base64');
    base64Zeros.set(key, data);
  }
  return { ...event, tags: event.tags.map((t) => (t[0] === 'i' ? [t[0], data, ...t.slice(2)] : t)) };
}

/** One chunk of a chunked job. */
export function chunkEvent(
  uploadId: string,
  chunkIndex: number,
  totalChunks: number,
  size = 1,
  fill = 0
): unknown {
  return jobEvent(
    size,
    [
      { key: 'uploadId', value: uploadId },
      { key: 'chunkIndex', value: String(chunkIndex) },
      { key: 'totalChunks', value: String(totalChunks) },
    ],
    fill
  );
}

export interface StoreAnswer {
  status: number;
  accept: boolean;
  txId?: string;
  code?: string;
  message?: string;
}

export async function postJob(url: string, event: unknown): Promise<StoreAnswer> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event }),
  });
  return { status: res.status, ...((await res.json()) as Omit<StoreAnswer, 'status'>) };
}
