import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { demand } from '../protocol/events.js';
import type { Ledger, SampleEvidence } from '../state/ledger.js';
import { crc } from '../wire/checksum.js';
import type { Bytes } from '../wire/frames.js';
import { summarize } from './coverage.js';

export function editionFor(ledger: Ledger, id: string) {
  const found = ledger.editions.find(row => row.begin.batch === id);
  demand(found, 'batch', 0, '找不到已提交观测批次');
  return found;
}

export async function payloadEvidence(path: string, evidence: SampleEvidence) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    demand((await file.stat()).isFile(), 'file', 0, '需要普通观测文件');
    const position = evidence.payload.from;
    const length = evidence.payload.to - position;
    demand(length > 0 && length <= 65_536, 'length', position, '载荷范围无效');
    const bytes = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await file.read(bytes, offset, length - offset, position + offset);
      demand(bytesRead > 0, 'short-read', position + offset, '载荷已不完整');
      offset += bytesRead;
    }
    demand(crc(bytes) === evidence.checksum, 'checksum', position, '原始载荷与解析时不符');
    return { ...evidence, raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
      sha: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await file.close();
  }
}

export function timeline(ledger: Ledger, district: string) {
  const latest = ledger.current(district)[0];
  return ledger.editions.filter(row => row.begin.district === district)
    .sort((left, right) => left.begin.observed < right.begin.observed ? -1
      : Number(left.begin.observed > right.begin.observed))
    .map(row => ({ ...summarize(row), latest: row === latest, samples: row.samples.length }));
}

function within(range: Bytes, piece: Bytes): boolean {
  return piece.from < range.to && piece.to > range.from;
}

function overlap(range: Bytes, piece: Bytes): Bytes {
  return { from: Math.max(range.from, piece.from), to: Math.min(range.to, piece.to) };
}

function spanOf(ranges: Bytes[]): Bytes {
  return { from: Math.min(...ranges.map(row => row.from)), to: Math.max(...ranges.map(row => row.to)) };
}

export function sourceRange(ledger: Ledger, range: Bytes) {
  const receipts = ledger.receipts.flatMap(item => {
    const matched = item.ranges.filter(piece => within(range, piece))
      .map(piece => overlap(range, piece));
    return matched.length ? [{ ...item, byteRange: spanOf(matched), ranges: matched }] : [];
  });
  const samples = ledger.editions.flatMap(edition => edition.samples
    .filter(item => within(range, item.frame))
    .map(row => ({ batch: edition.begin.batch, strip: row.sample.strip, frame: row.frame, payload: row.payload })));
  return { receipts, samples };
}
