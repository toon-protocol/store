/**
 * A kind:5094 job may carry at most 100 MiB of data. Tested at the `POST
 * /store` seam: the real backend and job handler, Arweave faked by the
 * recording adapter.
 *
 * These jobs are the real size, because the cap is a constant. What keeps
 * them cheap is that nothing is hashed: each event takes its shape from
 * `buildBlobStorageRequest` on a one-byte blob and then has its data swapped
 * for a zero-filled block that is encoded once, and the backend runs with
 * signature checks off. Signing and checking 100 MiB in JavaScript is seconds
 * of work that says nothing about the cap. The signed path is covered by
 * kind-5094-encrypted-artifact.test.ts, through the same handler.
 */

import { describe, it, expect } from 'vitest';
import { generateSecretKey } from 'nostr-tools/pure';
import { buildBlobStorageRequest } from '@toon-protocol/core';
import { createRecordingAdapter, withRealBackend } from './store-backend.harness.js';

const MIB = 1024 * 1024;
/** The cap, written out: the tests must not read it from the code they check. */
const CAP_BYTES = 104_857_600;

const secretKey = generateSecretKey();
const base64Zeros = new Map<number, string>();

/** A job request carrying `size` zero bytes; its id and signature are stale. */
function jobEvent(size: number, params: { key: string; value: string }[] = []): unknown {
  const event = buildBlobStorageRequest({ blobData: Buffer.alloc(1), bid: '1', params }, secretKey);
  let data = base64Zeros.get(size);
  if (data === undefined) {
    data = Buffer.alloc(size).toString('base64');
    base64Zeros.set(size, data);
  }
  return { ...event, tags: event.tags.map((t) => (t[0] === 'i' ? [t[0], data, ...t.slice(2)] : t)) };
}

interface StoreAnswer {
  status: number;
  accept: boolean;
  txId?: string;
  message?: string;
}

async function postJob(url: string, event: unknown): Promise<StoreAnswer> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event }),
  });
  return { status: res.status, ...((await res.json()) as Omit<StoreAnswer, 'status'>) };
}

/** Sends the chunks of one job in order and returns every answer. */
async function postChunks(
  url: string,
  chunkSizes: number[],
  totalChunks = chunkSizes.length
): Promise<StoreAnswer[]> {
  const uploadId = crypto.randomUUID();
  const answers: StoreAnswer[] = [];
  for (const [i, size] of chunkSizes.entries()) {
    answers.push(
      await postJob(
        url,
        jobEvent(size, [
          { key: 'uploadId', value: uploadId },
          { key: 'chunkIndex', value: String(i) },
          { key: 'totalChunks', value: String(totalChunks) },
        ])
      )
    );
  }
  return answers;
}

function expectRefusedOverCap(answer: StoreAnswer | undefined): void {
  expect(answer?.status).toBe(422);
  expect(answer?.accept).toBe(false);
  expect(answer?.message).toMatch(/100 MiB/);
  expect(answer?.message).toContain('104857600');
}

describe('kind:5094 job data cap', () => {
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

  it('uploads a chunked job of exactly 100 MiB', async () => {
    const adapter = createRecordingAdapter();

    await withRealBackend(
      adapter,
      async (url) => {
        const answers = await postChunks(url, Array<number>(100).fill(MIB));
        for (const answer of answers) {
          expect(answer.status).toBe(200);
        }
        expect(answers[99]?.txId).toBe(adapter.uploads[0]?.txId);
      },
      { verifySignatures: false }
    );

    expect(adapter.uploads).toHaveLength(1);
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
