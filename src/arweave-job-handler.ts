/**
 * The kind:5094 job handler the store serves: the sdk's Arweave handler and
 * `ChunkManager`, behind the store's own limit on how much data one job may
 * carry.
 */

import {
  createArweaveDvmHandler,
  ChunkManager,
  type ArweaveUploadAdapter,
} from '@toon-protocol/sdk';
import type { StoreHandler } from './store-backend.js';

/**
 * The most data one kind:5094 job may carry: 100 MiB. A constant, not a
 * setting. It bounds what one job can cost the operator, and a release (a git
 * bundle plus its assets) is capped at the same figure.
 *
 * "Data" is the decoded blob: the bytes that go to Arweave. The base64 text in
 * the event's `i` tag is a third longer, and the HTTP body longer again.
 */
export const MAX_JOB_DATA_BYTES = 100 * 1024 * 1024;

/**
 * How long a chunked job may take from its first chunk before the sdk drops
 * what it holds. The sdk's own default, named here because the running totals
 * below must expire with it.
 */
const CHUNKED_JOB_TIMEOUT_MS = 300_000;

export interface ArweaveJobHandlerConfig {
  turboAdapter: ArweaveUploadAdapter;
  arweaveTags?: Record<string, string>;
}

export interface ArweaveJobHandler {
  handle: StoreHandler;
  /** Holds the chunks of unfinished jobs; `destroyAll()` it on shutdown. */
  chunkManager: ChunkManager;
}

function overCap(detail: string): { accept: false; code: string; message: string } {
  return {
    accept: false,
    code: 'F00',
    message:
      `Job data is over the 100 MiB cap (${MAX_JOB_DATA_BYTES} bytes): ${detail}. ` +
      'Nothing was uploaded.',
  };
}

export function createArweaveJobHandler(config: ArweaveJobHandlerConfig): ArweaveJobHandler {
  // The sdk stops a chunked job at 50 MiB unless told otherwise. Set to the
  // cap, it is also the backstop if the totals below ever undercount.
  const chunkManager = new ChunkManager({
    timeoutMs: CHUNKED_JOB_TIMEOUT_MS,
    maxBytesPerUpload: MAX_JOB_DATA_BYTES,
  });
  const upload = createArweaveDvmHandler({
    turboAdapter: config.turboAdapter,
    chunkManager,
    ...(config.arweaveTags ? { arweaveTags: config.arweaveTags } : {}),
  }) as unknown as StoreHandler;

  // Bytes acknowledged so far for each unfinished chunked job. A chunked job
  // never declares its size, only its chunk count, so the total is known only
  // as chunks arrive. Nothing is uploaded before the last chunk, so refusing
  // the chunk that crosses the cap always comes before any upload.
  const received = new Map<string, { bytes: number; expiresAt: number }>();

  const handle: StoreHandler = async (ctx) => {
    const event = ctx.decode();
    const blob = event.tags.find((t) => t[0] === 'i')?.[1];
    // No readable data: the sdk's handler answers a malformed request.
    if (typeof blob !== 'string') return upload(ctx);
    // The decoded size, read off the base64 text without decoding it.
    const bytes = Buffer.byteLength(blob, 'base64');
    if (bytes > MAX_JOB_DATA_BYTES) {
      return overCap(`this job carries ${bytes} bytes`);
    }

    const uploadId = event.tags.find((t) => t[0] === 'param' && t[1] === 'uploadId')?.[2];
    if (typeof uploadId !== 'string') return upload(ctx);

    const now = Date.now();
    for (const [id, job] of received) {
      if (job.expiresAt <= now) received.delete(id);
    }
    const job = received.get(uploadId) ?? { bytes: 0, expiresAt: now + CHUNKED_JOB_TIMEOUT_MS };
    if (job.bytes + bytes > MAX_JOB_DATA_BYTES) {
      received.delete(uploadId);
      chunkManager.cleanup(uploadId);
      return overCap(
        `chunked job ${uploadId} had ${job.bytes} bytes and this chunk adds ${bytes}`
      );
    }

    const res = await upload(ctx);
    const acked =
      res.accept &&
      res.data !== undefined &&
      Buffer.from(res.data, 'base64').toString('utf8').startsWith('ack:');
    if (acked) {
      received.set(uploadId, { bytes: job.bytes + bytes, expiresAt: job.expiresAt });
    } else {
      // The job finished or the sdk refused the chunk. Either way stop
      // counting: an undercount falls back to the sdk's own limit, while a
      // stale count would refuse a job that is under the cap.
      received.delete(uploadId);
    }
    return res;
  };

  return { handle, chunkManager };
}
