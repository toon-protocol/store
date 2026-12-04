/**
 * The kind:5094 job handler the store serves: the sdk's Arweave handler and
 * `ChunkManager`, behind the store's own rules for a job.
 *
 * The sdk holds the chunks and uploads the assembled file. This wrapper keeps
 * its own record of every unfinished chunked job (which chunks have arrived,
 * how many bytes, when) and decides from it, before the sdk sees a chunk,
 * whether the chunk is taken. Each chunk was paid for at the connector before
 * it got here, so a job must never fail late or silently where it could have
 * been refused early and by name.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import {
  createArweaveDvmHandler,
  ChunkManager,
  type ArweaveUploadAdapter,
} from '@toon-protocol/sdk';
import type { StoreHandler } from './store-backend.js';
import {
  estimateDataItemBytes,
  TURBO_FREE_TIER_MAX_BYTES,
  UploadRefusedError,
  type DataItemSignerKind,
} from './turbo-funding.js';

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
 * A chunked job is dropped when no chunk has arrived for this long. It is
 * what frees the memory of a job whose caller went away.
 */
export const CHUNKED_JOB_IDLE_MS = 120_000;

/**
 * A chunked job is dropped this long after its first chunk, however steadily
 * its chunks arrive. 100 MiB in an hour is 0.25 Mbit/s.
 */
export const CHUNKED_JOB_MAX_MS = 3_600_000;

/**
 * How long, and for how many jobs, the store remembers an uploadId it has
 * closed, so that a late chunk gets an answer that says what happened instead
 * of quietly starting a new job that can never finish.
 */
const CLOSED_JOB_MEMORY_MS = 3_600_000;
const CLOSED_JOB_MEMORY_MAX = 10_000;

/**
 * How many unfinished chunked jobs the store holds at once, unless
 * `STORE_MAX_ACTIVE_UPLOADS` says otherwise. Every one of them may hold up to
 * 100 MiB in memory, so this is what bounds the store's memory.
 */
export const DEFAULT_MAX_ACTIVE_UPLOADS = 8;

/** Reads `STORE_MAX_ACTIVE_UPLOADS`; a value that is not a count stops the boot. */
export function resolveMaxActiveUploads(env: NodeJS.ProcessEnv): number {
  const raw = env['STORE_MAX_ACTIVE_UPLOADS']?.trim();
  if (!raw) return DEFAULT_MAX_ACTIVE_UPLOADS;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(
      `STORE_MAX_ACTIVE_UPLOADS must be a whole number of at least 1, got ${JSON.stringify(raw)}`
    );
  }
  return Number(raw);
}

export interface ArweaveJobHandlerConfig {
  turboAdapter: ArweaveUploadAdapter;
  arweaveTags?: Record<string, string>;
  /** Unfinished chunked jobs held at once. Default {@link DEFAULT_MAX_ACTIVE_UPLOADS}. */
  maxActiveUploads?: number;
  /**
   * Set when the store has no spend ceiling, so the adapter will refuse any
   * upload over Turbo's free tier. The handler then refuses such a job itself,
   * at the chunk that takes it over, instead of taking every chunk and failing
   * at the last. `signerKind` sets the size of the signed envelope.
   */
  freeTierOnly?: { signerKind: DataItemSignerKind };
}

export interface ArweaveJobHandler {
  handle: StoreHandler;
  /** Drops every unfinished job and its timers. Call it on shutdown. */
  close(): void;
}

interface Refusal {
  accept: false;
  code: string;
  message: string;
}

function refuse(message: string): Refusal {
  return { accept: false, code: 'F00', message };
}

function overCap(detail: string): Refusal {
  return refuse(
    `Job data is over the 100 MiB cap (${MAX_JOB_DATA_BYTES} bytes): ${detail}. ` +
      'Nothing was uploaded.'
  );
}

function paidUploadsOff(detail: string): Refusal {
  return refuse(
    `Paid uploads are off on this store: it takes at most ${TURBO_FREE_TIER_MAX_BYTES} bytes ` +
      `per upload, counted on the signed data item (Turbo's free tier), and ${detail}. ` +
      'Nothing was uploaded. Use a store that serves paid uploads.'
  );
}

/** The sdk's own check on the `output` tag, repeated to size the tag it will send. */
const MIME_TYPE = /^[a-zA-Z0-9][a-zA-Z0-9!#$&\-^_.+]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&\-^_.+]*$/;

function contentTypeOf(tags: string[][]): string {
  const declared = tags.find((t) => t[0] === 'output')?.[1] ?? '';
  const base = (declared.split(';')[0] ?? '').trim();
  return base.length > 0 && base.length <= 255 && MIME_TYPE.test(base)
    ? base
    : 'application/octet-stream';
}

/** An unfinished chunked job. */
interface Job {
  totalChunks: number;
  /** Decoded size and SHA-256 of each chunk received, by chunkIndex. */
  chunks: Map<number, { bytes: number; digest: Buffer }>;
  bytes: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout>;
}

/** Why an uploadId takes no more chunks. */
type Closed = { at: number } & (
  | { why: 'expired' }
  | { why: 'refused' }
  | { why: 'failed' }
  // The chunk that finished the job is kept by index and digest, so that
  // sending it again (its answer was lost) gets the transaction id again.
  | { why: 'done'; txId: string; lastIndex: number; lastDigest: Buffer }
);

function ack(text: string): { accept: true; data: string } {
  return { accept: true, data: Buffer.from(text).toString('base64') };
}

/** What the sdk takes for an uploadId; anything else it uploads as a file of its own. */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WHOLE_NUMBER = /^\d{1,15}$/;

function malformedChunk(detail: string): Refusal {
  return refuse(
    `Malformed chunk: ${detail}. A chunk carries all three of uploadId, chunkIndex and ` +
      'totalChunks. This chunk was not taken.'
  );
}

/**
 * The chunk params of a job request, read the way the sdk reads them: of
 * several `param` tags with one name, the last counts.
 */
function readParams(tags: string[][]): Map<string, string> {
  const params = new Map<string, string>();
  for (const tag of tags) {
    if (tag[0] === 'param' && tag[1] !== undefined && tag[2] !== undefined) {
      params.set(tag[1], tag[2]);
    }
  }
  return params;
}

export function createArweaveJobHandler(config: ArweaveJobHandlerConfig): ArweaveJobHandler {
  // The sdk's own limits, set so they never fire before the wrapper's: its
  // timer is not reset by a chunk and drops a job without a word, and it stops
  // a job at 50 MiB unless told otherwise.
  const maxActiveUploads = config.maxActiveUploads ?? DEFAULT_MAX_ACTIVE_UPLOADS;
  const chunkManager = new ChunkManager({
    timeoutMs: CHUNKED_JOB_MAX_MS,
    maxBytesPerUpload: MAX_JOB_DATA_BYTES,
    maxActiveUploads,
  });

  // The sdk answers a failed upload without its cause, and a chunked one as
  // if the chunk were at fault. The adapter is wrapped so that the error it
  // threw is still to hand when the sdk's answer comes back.
  const uploadError = new AsyncLocalStorage<{ error?: unknown }>();
  const sdkHandler = createArweaveDvmHandler({
    turboAdapter: {
      upload: async (data, tags) => {
        try {
          return await config.turboAdapter.upload(data, tags);
        } catch (error) {
          const attempt = uploadError.getStore();
          if (attempt) attempt.error = error;
          throw error;
        }
      },
    },
    chunkManager,
    ...(config.arweaveTags ? { arweaveTags: config.arweaveTags } : {}),
  }) as unknown as StoreHandler;

  /**
   * Runs the sdk's handler. An upload that failed is answered T00, the
   * store's own failure, with the reason when the store wrote the reason
   * itself. `uploadId` is set for the chunk that completes a chunked job.
   */
  const upload = async (
    ctx: Parameters<StoreHandler>[0],
    uploadId?: string
  ): ReturnType<StoreHandler> => {
    const attempt: { error?: unknown } = {};
    const res = await uploadError.run(attempt, () => sdkHandler(ctx));
    if (res.accept || !('error' in attempt)) return res;
    const reason = attempt.error instanceof UploadRefusedError ? `: ${attempt.error.message}` : '';
    const dropped =
      uploadId === undefined
        ? ''
        : `. The chunks of upload ${uploadId} were dropped. Start again with a new uploadId.`;
    return { accept: false, code: 'T00', message: `Arweave upload failed${reason}${dropped}` };
  };

  /** Bytes the signed data item for a file of `bytes` will take, if that matters here. */
  const overFreeTier = (bytes: number, tags: string[][]): number | undefined => {
    if (!config.freeTierOnly) return undefined;
    const signed = estimateDataItemBytes(bytes, config.freeTierOnly.signerKind, {
      ...config.arweaveTags,
      'Content-Type': contentTypeOf(tags),
    });
    return signed > TURBO_FREE_TIER_MAX_BYTES ? signed : undefined;
  };

  const jobs = new Map<string, Job>();
  const closed = new Map<string, Closed>();

  /** Drops a job's chunks and remembers why its uploadId is finished with. */
  function closeJob(uploadId: string, why: Closed): void {
    const job = jobs.get(uploadId);
    if (job) clearTimeout(job.timer);
    jobs.delete(uploadId);
    chunkManager.cleanup(uploadId);

    for (const [id, entry] of closed) {
      // Insertion order is age order: stop at the first one still fresh.
      if (why.at - entry.at < CLOSED_JOB_MEMORY_MS && closed.size < CLOSED_JOB_MEMORY_MAX) break;
      closed.delete(id);
    }
    closed.delete(uploadId);
    closed.set(uploadId, why);
  }

  /** (Re)starts the timer that drops a job nobody is sending chunks for. */
  function keepAlive(uploadId: string, job: Job, now: number): void {
    clearTimeout(job.timer);
    const left = Math.min(CHUNKED_JOB_IDLE_MS, job.startedAt + CHUNKED_JOB_MAX_MS - now);
    job.timer = setTimeout(() => {
      closeJob(uploadId, { why: 'expired', at: Date.now() });
    }, left);
    // A held job must not keep a stopping process alive.
    job.timer.unref();
  }

  function closedAnswer(uploadId: string, why: Closed): Refusal {
    switch (why.why) {
      case 'expired':
        return refuse(
          `Upload ${uploadId} expired and its chunks were dropped: a chunked job must send ` +
            `a chunk at least every ${CHUNKED_JOB_IDLE_MS / 1000} seconds and finish within ` +
            `${CHUNKED_JOB_MAX_MS / 60_000} minutes of its first chunk. Nothing was uploaded. ` +
            'Start again with a new uploadId.'
        );
      case 'refused':
        return refuse(
          `Upload ${uploadId} was refused earlier and its chunks were dropped. ` +
            'Nothing was uploaded. Start again with a new uploadId.'
        );
      case 'failed':
        return refuse(
          `Upload ${uploadId} failed at its last chunk and its chunks were dropped. ` +
            'Nothing was uploaded. Start again with a new uploadId.'
        );
      case 'done':
        return refuse(
          `Upload ${uploadId} is already uploaded as ${why.txId}. This chunk was not taken.`
        );
    }
  }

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

    const params = readParams(event.tags);
    const uploadId = params.get('uploadId');
    const rawIndex = params.get('chunkIndex');
    const rawTotal = params.get('totalChunks');
    if (uploadId === undefined && rawIndex === undefined && rawTotal === undefined) {
      const signed = overFreeTier(bytes, event.tags);
      if (signed !== undefined) {
        return paidUploadsOff(`this job carries ${bytes} bytes (${signed} signed)`);
      }
      return upload(ctx);
    }

    // A chunk the sdk cannot read as one is refused here. The sdk would upload
    // it as a file of its own, or give it a job's place before finding fault.
    if (uploadId === undefined || !UUID_V4.test(uploadId)) {
      return malformedChunk('uploadId must be a version 4 UUID');
    }
    if (rawTotal === undefined || !WHOLE_NUMBER.test(rawTotal) || Number(rawTotal) < 1) {
      return malformedChunk('totalChunks must be a whole number of at least 1');
    }
    const totalChunks = Number(rawTotal);
    if (rawIndex === undefined || !WHOLE_NUMBER.test(rawIndex) || Number(rawIndex) >= totalChunks) {
      return malformedChunk(
        `chunkIndex must be a whole number from 0 to ${totalChunks - 1} (totalChunks minus 1)`
      );
    }
    const chunkIndex = Number(rawIndex);

    const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest();

    const now = Date.now();
    const gone = closed.get(uploadId);
    if (gone) {
      if (now - gone.at < CLOSED_JOB_MEMORY_MS) {
        if (gone.why === 'done' && gone.lastIndex === chunkIndex && gone.lastDigest.equals(digest)) {
          return ack(gone.txId);
        }
        return closedAnswer(uploadId, gone);
      }
      closed.delete(uploadId);
    }

    let job = jobs.get(uploadId);
    if (job && now - job.startedAt >= CHUNKED_JOB_MAX_MS) {
      // The timer is about to say the same; a chunk that beats it to it must
      // not be taken into a job that is over its time.
      const expired: Closed = { why: 'expired', at: now };
      closeJob(uploadId, expired);
      return closedAnswer(uploadId, expired);
    }
    if (job && job.totalChunks !== totalChunks) {
      return refuse(
        `Chunk ${chunkIndex} of upload ${uploadId} says totalChunks is ${totalChunks}, but the ` +
          `upload began with ${job.totalChunks}. This chunk was not taken and the upload is still open.`
      );
    }
    const held = job?.chunks.get(chunkIndex);
    if (job && held) {
      // The sdk refuses a chunkIndex it already holds. A caller that sends a
      // chunk again because the answer was lost must get the same answer.
      if (held.digest.equals(digest)) {
        keepAlive(uploadId, job, now);
        return ack(`ack:${chunkIndex}`);
      }
      return refuse(
        `Chunk ${chunkIndex} of upload ${uploadId} was already received with different bytes. ` +
          'This chunk was not taken and the upload is still open, holding the first one.'
      );
    }
    if (!job && jobs.size >= maxActiveUploads) {
      return refuse(
        `Server busy: this store holds at most ${maxActiveUploads} chunked uploads at once and ` +
          'all are in use. This chunk was not taken. Send it again later.'
      );
    }
    if (job && job.bytes + bytes > MAX_JOB_DATA_BYTES) {
      closeJob(uploadId, { why: 'refused', at: now });
      return overCap(
        `chunked job ${uploadId} had ${job.bytes} bytes and this chunk adds ${bytes}`
      );
    }
    const signed = overFreeTier((job?.bytes ?? 0) + bytes, event.tags);
    if (signed !== undefined) {
      closeJob(uploadId, { why: 'refused', at: now });
      return paidUploadsOff(
        `chunked job ${uploadId} had ${job?.bytes ?? 0} bytes and this chunk adds ${bytes} ` +
          `(${signed} signed)`
      );
    }

    if (!job) {
      job = {
        totalChunks,
        chunks: new Map(),
        bytes: 0,
        startedAt: now,
        timer: setTimeout(() => undefined, 0),
      };
      jobs.set(uploadId, job);
    }
    // Recorded before the sdk is called and without an await in between, so
    // two chunks of one job arriving together are still counted one by one.
    job.chunks.set(chunkIndex, { bytes, digest });
    job.bytes += bytes;
    keepAlive(uploadId, job, now);
    const last = job.chunks.size === job.totalChunks;

    const res = await upload(ctx, last ? uploadId : undefined);
    if (last) {
      // The sdk has assembled the file and let go of the chunks, whether or
      // not the upload then worked.
      closeJob(
        uploadId,
        res.accept && res.data !== undefined
          ? {
              why: 'done',
              at: Date.now(),
              txId: Buffer.from(res.data, 'base64').toString('utf8'),
              lastIndex: chunkIndex,
              lastDigest: digest,
            }
          : { why: 'failed', at: Date.now() }
      );
    } else if (!res.accept && jobs.get(uploadId) === job) {
      // The sdk did not take a chunk this wrapper let through. Forget it, so
      // the record stays what the sdk holds.
      job.chunks.delete(chunkIndex);
      job.bytes -= bytes;
    }
    return res;
  };

  function close(): void {
    for (const job of jobs.values()) clearTimeout(job.timer);
    jobs.clear();
    closed.clear();
    chunkManager.destroyAll();
  }

  return { handle, close };
}
