/**
 * What a chunked kind:5094 job may rely on: how long the store holds its
 * chunks, what a re-sent chunk gets, how many jobs the store holds at once,
 * and what it answers when the upload cannot be paid for. Tested at the `POST
 * /store` seam: the real backend and job handler, Arweave faked.
 *
 * Every chunk has already been paid for at the connector when the store sees
 * it, so each case here is a way an honest caller could otherwise lose money.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  chunkEvent,
  createRecordingAdapter,
  jobEvent,
  postJob,
  withRealBackend,
} from './store-backend.harness.js';
import { resolveMaxActiveUploads } from './arweave-job-handler.js';
import {
  createOnDemandUploadAdapter,
  UploadRefusedError,
  type TurboOnDemandClient,
} from './turbo-funding.js';

const SECOND = 1000;

/** Fakes the clock the store reads, and leaves the HTTP round trips real. */
function useFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('how long the store holds a chunked job', () => {
  it('keeps a job whose chunks keep arriving, however long the whole takes', async () => {
    useFakeClock();
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        // 8 chunks, 100 s apart: 700 s from first to last.
        for (let i = 0; i < 7; i++) {
          expect((await postJob(url, chunkEvent(uploadId, i, 8))).txId).toBe(`ack:${i}`);
          vi.advanceTimersByTime(100 * SECOND);
        }
        const last = await postJob(url, chunkEvent(uploadId, 7, 8));
        expect(last.status).toBe(200);
        expect(last.txId).toBe(adapter.uploads[0]?.txId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads[0]?.data.length).toBe(8);
  });

  it('expires a job 120 s after its last chunk, and says so to the next chunk', async () => {
    useFakeClock();
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 3));
        vi.advanceTimersByTime(119 * SECOND);
        expect((await postJob(url, chunkEvent(uploadId, 1, 3))).txId).toBe('ack:1');

        vi.advanceTimersByTime(120 * SECOND);
        const late = await postJob(url, chunkEvent(uploadId, 2, 3));
        expect(late.status).toBe(422);
        expect(late.accept).toBe(false);
        expect(late.message).toMatch(/expired/);
        expect(late.message).toMatch(/new uploadId/);
        expect(late.message).toContain(uploadId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(0);
  });

  it('expires a job one hour after its first chunk, even while chunks arrive', async () => {
    useFakeClock();
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        // A chunk every 100 s: chunk 36 is sent at exactly one hour.
        for (let i = 0; i < 36; i++) {
          expect((await postJob(url, chunkEvent(uploadId, i, 40))).txId).toBe(`ack:${i}`);
          vi.advanceTimersByTime(100 * SECOND);
        }
        const late = await postJob(url, chunkEvent(uploadId, 36, 40));
        expect(late.status).toBe(422);
        expect(late.message).toMatch(/expired/);
        expect(late.message).toMatch(/new uploadId/);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(0);
  });
});

describe('how many chunked jobs the store holds at once', () => {
  it('holds 8 by default, tells a ninth it is busy, and takes it once one has finished', async () => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        const held = Array.from({ length: 8 }, () => crypto.randomUUID());
        for (const uploadId of held) {
          expect((await postJob(url, chunkEvent(uploadId, 0, 2))).txId).toBe('ack:0');
        }

        const ninth = crypto.randomUUID();
        const busy = await postJob(url, chunkEvent(ninth, 0, 2));
        expect(busy.status).toBe(422);
        expect(busy.message).toMatch(/Server busy/);
        expect(busy.message).toMatch(/\b8\b/);

        // A held job is not disturbed, and finishing it frees its place.
        expect((await postJob(url, chunkEvent(held[0] as string, 1, 2))).status).toBe(200);
        expect((await postJob(url, chunkEvent(ninth, 0, 2))).txId).toBe('ack:0');
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(1);
  });

  it.each([
    ['a chunkIndex past the end', { chunkIndex: '3', totalChunks: '3' }, /chunkIndex/],
    ['a chunkIndex that is not a number', { chunkIndex: 'one', totalChunks: '3' }, /chunkIndex/],
    ['no totalChunks', { chunkIndex: '0' }, /totalChunks/],
    ['a totalChunks of zero', { chunkIndex: '0', totalChunks: '0' }, /totalChunks/],
  ])('refuses a chunk with %s, and it takes no place', async (_name, bad, names) => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        const params = Object.entries({ uploadId: crypto.randomUUID(), ...bad }).map(
          ([key, value]) => ({ key, value })
        );
        const answer = await postJob(url, jobEvent(1, params));
        expect(answer.status).toBe(422);
        expect(answer.message).toMatch(names);

        // The store holds one job at most here, and still has room for it.
        expect((await postJob(url, chunkEvent(crypto.randomUUID(), 0, 2))).txId).toBe('ack:0');
      },
      { verifySignatures: false, handler: { maxActiveUploads: 1 } }
    );

    // A chunk the sdk cannot read as one must not be uploaded as a file of its own.
    expect(adapter.uploads).toHaveLength(0);
  });

  it('refuses a chunk whose uploadId is not a UUID, instead of uploading it as a file', async () => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        const answer = await postJob(url, chunkEvent('release-1', 0, 2));
        expect(answer.status).toBe(422);
        expect(answer.message).toMatch(/uploadId/);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(0);
  });

  it('refuses a chunk that disagrees with its job about totalChunks, and keeps the job', async () => {
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 2));
        const answer = await postJob(url, chunkEvent(uploadId, 1, 3));
        expect(answer.status).toBe(422);
        expect(answer.message).toMatch(/totalChunks/);

        expect((await postJob(url, chunkEvent(uploadId, 1, 2))).txId).toBe(adapter.uploads[0]?.txId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(1);
  });
});

describe('STORE_MAX_ACTIVE_UPLOADS', () => {
  it('defaults to 8', () => {
    expect(resolveMaxActiveUploads({})).toBe(8);
    expect(resolveMaxActiveUploads({ STORE_MAX_ACTIVE_UPLOADS: ' ' })).toBe(8);
  });

  it('takes a whole number of jobs', () => {
    expect(resolveMaxActiveUploads({ STORE_MAX_ACTIVE_UPLOADS: '3' })).toBe(3);
  });

  it.each(['0', '-1', '2.5', 'many', '1e2'])('refuses %s by name', (value) => {
    expect(() => resolveMaxActiveUploads({ STORE_MAX_ACTIVE_UPLOADS: value })).toThrow(
      /STORE_MAX_ACTIVE_UPLOADS/
    );
  });
});

describe('a chunk that is sent again', () => {
  it('is refused when its bytes differ, and the job goes on with the first ones', async () => {
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 2, 4, 0xaa));
        const other = await postJob(url, chunkEvent(uploadId, 0, 2, 4, 0xbb));
        expect(other.status).toBe(422);
        expect(other.message).toMatch(/[Cc]hunk 0/);
        expect(other.message).toMatch(/different/);
        expect(other.message).toMatch(/still open/);

        expect((await postJob(url, chunkEvent(uploadId, 1, 2, 4, 0xcc))).status).toBe(200);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(1);
    expect(adapter.uploads[0]?.data.toString('hex')).toBe('aaaaaaaacccccccc');
  });

  it('gets the transaction id again when it is the chunk that finished the job', async () => {
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 2));
        const done = await postJob(url, chunkEvent(uploadId, 1, 2));
        const again = await postJob(url, chunkEvent(uploadId, 1, 2));
        expect(again.status).toBe(200);
        expect(again.txId).toBe(done.txId);

        // Any other chunk of a finished job is told the job is finished.
        const stray = await postJob(url, chunkEvent(uploadId, 0, 2));
        expect(stray.status).toBe(422);
        expect(stray.message).toMatch(/already uploaded/);
        expect(stray.message).toContain(done.txId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(1);
  });
});

/**
 * The store's own adapter with no spend ceiling, over a Turbo client that
 * records what reaches it. This is the adapter a default deploy runs.
 */
function freeTierAdapter(): { adapter: ReturnType<typeof createOnDemandUploadAdapter>; sent: number[] } {
  const sent: number[] = [];
  const client = {
    upload: async ({ data }: { data: Buffer }) => {
      sent.push(data.length);
      return { id: `turbo-${sent.length}` };
    },
  } as unknown as TurboOnDemandClient;
  return { adapter: createOnDemandUploadAdapter({ client, signerKind: 'solana-ed25519' }), sent };
}

const FREE_TIER_ONLY = { freeTierOnly: { signerKind: 'solana-ed25519' } } as const;

/**
 * The free tier is 107,520 bytes of signed data item. A Solana-signed item
 * with the one tag every upload carries (Content-Type:
 * application/octet-stream) has 116 bytes of envelope and 43 of tags, which
 * leaves 107,361 bytes for the file.
 */
const FREE_TIER_FILE_BYTES = 107_361;

function expectPaidUploadsOff(answer: { status: number; message?: string }): void {
  expect(answer.status).toBe(422);
  expect(answer.message).toMatch(/[Pp]aid uploads are off on this store/);
  expect(answer.message).toContain('107520');
}

describe('a store with paid uploads off', () => {
  it('uploads a chunked job that fits the free tier exactly', async () => {
    const { adapter, sent } = freeTierAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 2, 100_000));
        const last = await postJob(url, chunkEvent(uploadId, 1, 2, FREE_TIER_FILE_BYTES - 100_000));
        expect(last.status).toBe(200);
        expect(last.txId).toBe('turbo-1');
      },
      { verifySignatures: false, handler: FREE_TIER_ONLY }
    );

    expect(sent).toEqual([FREE_TIER_FILE_BYTES]);
  });

  it('refuses a chunked job at the chunk that takes it over the free tier, not at the last', async () => {
    const { adapter, sent } = freeTierAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        expect((await postJob(url, chunkEvent(uploadId, 0, 50, 100_000))).txId).toBe('ack:0');
        // One byte over, with 48 chunks still to come.
        const over = await postJob(
          url,
          chunkEvent(uploadId, 1, 50, FREE_TIER_FILE_BYTES - 100_000 + 1)
        );
        expectPaidUploadsOff(over);

        const next = await postJob(url, chunkEvent(uploadId, 2, 50, 100_000));
        expect(next.status).toBe(422);
        expect(next.message).toMatch(/new uploadId/);
      },
      { verifySignatures: false, handler: FREE_TIER_ONLY }
    );

    expect(sent).toHaveLength(0);
  });

  it('refuses a single-packet job over the free tier with the same error', async () => {
    const { adapter, sent } = freeTierAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        expectPaidUploadsOff(await postJob(url, jobEvent(FREE_TIER_FILE_BYTES + 1)));
        expect((await postJob(url, jobEvent(FREE_TIER_FILE_BYTES))).status).toBe(200);
      },
      { verifySignatures: false, handler: FREE_TIER_ONLY }
    );

    expect(sent).toEqual([FREE_TIER_FILE_BYTES]);
  });
});

describe('an upload the store could not make', () => {
  const overCeiling = 'top-up of 7000000000 $ARIO base units is over the ceiling of 6000 $ARIO per upload';

  it('answers the last chunk with T00 and the reason, when the reason is the store\'s own', async () => {
    const uploadId = crypto.randomUUID();
    const adapter = {
      upload: async () => {
        throw new UploadRefusedError(overCeiling);
      },
    };

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 2));
        const last = await postJob(url, chunkEvent(uploadId, 1, 2));
        expect(last.status).toBe(502);
        expect(last.code).toBe('T00');
        expect(last.message).toMatch(/^Arweave upload failed/);
        expect(last.message).toContain(overCeiling);
        expect(last.message).toMatch(/new uploadId/);
      },
      { verifySignatures: false }
    );
  });

  it('answers a single packet with T00 and the same reason', async () => {
    const adapter = {
      upload: async () => {
        throw new UploadRefusedError(overCeiling);
      },
    };

    await withRealBackend(
      adapter,
      async (url) => {
        const answer = await postJob(url, jobEvent(1));
        expect(answer.status).toBe(502);
        expect(answer.code).toBe('T00');
        expect(answer.message).toMatch(/^Arweave upload failed/);
        expect(answer.message).toContain(overCeiling);
      },
      { verifySignatures: false }
    );
  });

  it('answers T00 without the reason when the error came from somewhere else', async () => {
    const uploadId = crypto.randomUUID();
    const adapter = {
      upload: async () => {
        throw new Error('fetch failed: https://rpc.example/?api-key=SECRET');
      },
    };

    await withRealBackend(
      adapter,
      async (url) => {
        await postJob(url, chunkEvent(uploadId, 0, 2));
        const last = await postJob(url, chunkEvent(uploadId, 1, 2));
        expect(last.status).toBe(502);
        expect(last.code).toBe('T00');
        expect(last.message).toMatch(/^Arweave upload failed/);
        expect(last.message).not.toMatch(/SECRET|rpc\.example/);
        expect(last.message).toMatch(/new uploadId/);
      },
      { verifySignatures: false }
    );
  });
});
