/**
 * A kind:5094 job may carry at most 100 MiB of data. Tested at the `POST
 * /store` seam: the real backend and job handler, Arweave faked by the
 * recording adapter.
 *
 * These jobs are the real size, because the cap is a constant. What keeps
 * them cheap is that nothing is hashed: the harness's `jobEvent` swaps in a
 * zero-filled block that is encoded once, and the backend runs with signature
 * checks off. Signing and checking 100 MiB in JavaScript is seconds
 * of work that says nothing about the cap. The signed path is covered by
 * kind-5094-encrypted-artifact.test.ts, through the same handler.
 */

import { describe, it, expect } from 'vitest';
import {
  chunkEvent,
  createRecordingAdapter,
  jobEvent,
  postJob,
  withRealBackend,
  type StoreAnswer,
} from './store-backend.harness.js';

const MIB = 1024 * 1024;
/** The cap, written out: the tests must not read it from the code they check. */
const CAP_BYTES = 104_857_600;

/** Sends the chunks of one job in order and returns every answer. */
async function postChunks(
  url: string,
  chunkSizes: number[],
  totalChunks: number
): Promise<StoreAnswer[]> {
  const uploadId = crypto.randomUUID();
  const answers: StoreAnswer[] = [];
  for (const [i, size] of chunkSizes.entries()) {
    answers.push(await postJob(url, chunkEvent(uploadId, i, totalChunks, size)));
  }
  return answers;
}

function expectRefusedOverCap(answer: StoreAnswer | undefined): void {
  expect(answer?.status).toBe(422);
  expect(answer?.accept).toBe(false);
  expect(answer?.message).toMatch(/100 MiB/);
  expect(answer?.message).toContain('104857600');
}

// Each case moves 100 MiB through a real HTTP server: a second or two alone,
// and several times that when the whole suite runs beside it.
describe('kind:5094 job data cap', { timeout: 30_000 }, () => {
  it('refuses a chunked job at the chunk that takes it over 100 MiB, and uploads nothing', async () => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        // 100 chunks of 1 MiB reach the cap exactly and the next byte is over
        // it. The job says another chunk is still to come, so the refusal
        // does not wait for the last one.
        const answers = await postChunks(url, [...Array<number>(100).fill(MIB), 1], 102);
        for (const answer of answers.slice(0, 100)) {
          expect(answer.status).toBe(200);
        }
        expectRefusedOverCap(answers[100]);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(0);
  });

  it('uploads a chunked job of exactly 100 MiB, counting a re-sent chunk once', async () => {
    const adapter = createRecordingAdapter();
    const uploadId = crypto.randomUUID();

    await withRealBackend(
      adapter,
      async (url) => {
        for (let i = 0; i < 99; i++) {
          expect((await postJob(url, chunkEvent(uploadId, i, 100, MIB))).status).toBe(200);
        }
        // The job is 1 MiB short of the cap. A chunk sent again (its answer
        // was lost, say) is acknowledged again and adds nothing.
        const again = await postJob(url, chunkEvent(uploadId, 3, 100, MIB));
        expect(again.status).toBe(200);
        expect(again.txId).toBe('ack:3');

        const last = await postJob(url, chunkEvent(uploadId, 99, 100, MIB));
        expect(last.status).toBe(200);
        expect(last.txId).toBe(adapter.uploads[0]?.txId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(1);
    expect(adapter.uploads[0]?.data.length).toBe(CAP_BYTES);
  });

  it('uploads a single-packet job of exactly 100 MiB', async () => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        const answer = await postJob(url, jobEvent(CAP_BYTES));
        expect(answer.status).toBe(200);
        expect(answer.txId).toBe(adapter.uploads[0]?.txId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads[0]?.data.length).toBe(CAP_BYTES);
  });

  it('refuses a single-packet job over 100 MiB, and uploads nothing', async () => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        expectRefusedOverCap(await postJob(url, jobEvent(CAP_BYTES + 1)));
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(0);
  });
});
