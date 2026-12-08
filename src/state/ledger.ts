import { createHash } from 'node:crypto';
import { demand, type Begin, type End, type Located, type Sample } from '../protocol/events.js';
import type { Bytes } from '../wire/frames.js';

export type SampleEvidence = { sample: Sample; frame: Bytes; payload: Bytes; checksum: string };

interface OpenBatch {
  opener: Begin;
  from: number;
  samples: SampleEvidence[];
  strips: Set<string>;
  ranges: Bytes[];
}

interface Refused {
  opener: Begin;
  next: number;
  strips: Set<string>;
}

export interface Edition {
  begin: Begin;
  samples: SampleEvidence[];
  byteRange: Bytes;
  ranges: Bytes[];
  digest: string;
}

export interface Receipt {
  batch: string;
  district: string;
  observed: string;
  outcome: 'published' | 'replay' | 'cancelled' | 'rejected';
  reason?: 'open-capacity';
  received: number;
  byteRange: Bytes;
  ranges: Bytes[];
  digest: string | null;
}

export const maxBatches = 6000;
export const maxOpen = 8;

function order(left: string, right: string): number {
  return left < right ? -1 : Number(left > right);
}

function span(ranges: Bytes[]): Bytes {
  return { from: Math.min(...ranges.map(row => row.from)), to: Math.max(...ranges.map(row => row.to)) };
}

function shape(open: OpenBatch) {
  return { begin: open.opener, samples: open.samples.map(item => item.sample) };
}

function identify(open: OpenBatch): string {
  return createHash('sha256').update(JSON.stringify(shape(open))).digest('hex');
}

export class Ledger {
  private active = new Map<string, OpenBatch>();
  private rejected = new Map<string, Refused>();
  private registered = new Map<string, Edition>();
  private latestByDistrict = new Map<string, Edition>();
  private terminalOffset = 0;
  private terminalCount = 0;
  private retainedSamples = 0;
  private chain = '0'.repeat(64);
  readonly receipts: Receipt[] = [];

  get offset(): number { return this.terminalOffset; }
  get sequence(): number { return this.terminalCount; }
  get fingerprint(): string { return this.chain; }

  get open(): string[] { return [...this.active.keys()].sort(order); }

  get refused(): string[] { return [...this.rejected.keys()].sort(order); }

  get pending(): number { return this.active.size; }

  get editions(): Edition[] {
    return [...this.registered.values()];
  }

  current(district?: string): Edition[] {
    if (district !== undefined) {
      const edition = this.latestByDistrict.get(district);
      return edition ? [edition] : [];
    }
    return [...this.latestByDistrict.values()].sort((a, b) => order(a.begin.district,b.begin.district));
  }

  private record(receipt: Receipt): void {
    this.terminalCount++;
    this.terminalOffset = receipt.byteRange.to;
    this.chain = createHash('sha256').update(this.chain).update(JSON.stringify(receipt)).digest('hex');
    this.receipts.push(receipt);
  }

  private begin(located: Located, event: Begin): void {
    const at = located.frame.from;
    demand(!this.active.has(event.batch), 'duplicate-begin', at, '该批次已经在接收中');
    demand(this.terminalCount < maxBatches, 'capacity', at, '已达到本次复核上限');
    const byteRange = { from: at, to: located.frame.to };
    // 新的登记尝试取代此前被拒的同一批次。
    this.rejected.delete(event.batch);
    if (this.active.size >= maxOpen) {
      // 拒绝只落在新登记上，已打开的批次继续接收，便于其余小组收齐后交付。
      this.rejected.set(event.batch, { opener: event, next: 1, strips: new Set() });
      this.record({ batch: event.batch, district: event.district, observed: event.observed,
        outcome: 'rejected', reason: 'open-capacity', received: 0, byteRange,
        ranges: [byteRange], digest: null });
      return;
    }
    this.active.set(event.batch, {
      opener: event, from: at, samples: [], strips: new Set(), ranges: [byteRange],
    });
  }

  private append(open: OpenBatch, located: Located, event: Sample): void {
    const at = located.frame.from;
    const seq = open.samples.length + 1;
    demand(event.seq === seq, 'sequence', at, '观测编号不连续');
    demand(seq <= open.opener.count, 'count', at, '超过登记的观测记录数');
    demand(!open.strips.has(event.strip), 'duplicate-strip', at, '一个批次不能重复登记条带');
    open.strips.add(event.strip);
    open.samples.push({ sample: event, frame: located.frame, payload: located.payload, checksum: located.checksum });
  }

  private commit(open: OpenBatch, ranges: Bytes[], bytes: Bytes): void {
    demand(open.samples.length === open.opener.count, 'count', bytes.to, '已收观测数量与登记不符');
    const digest = identify(open);
    const { batch, district, observed } = open.opener;
    const previous = this.registered.get(batch);
    if (previous) {
      demand(previous.digest === digest, 'identity-conflict', bytes.to, '批次编号已经绑定不同观测');
      this.record({ batch, district, observed, byteRange: bytes, ranges, outcome: 'replay',
        received: open.samples.length, digest });
      return;
    }
    const current = this.latestByDistrict.get(district);
    demand(!current || current.begin.observed !== observed, 'observation-order', bytes.to,
      '同一区域同一时刻不能登记两版观测');
    demand(this.retainedSamples + open.samples.length <= 80_000, 'capacity', bytes.to, '已达到本次观测留存上限');
    const edition = { begin: open.opener, samples: open.samples, byteRange: bytes, ranges, digest };
    this.retainedSamples += open.samples.length;
    this.registered.set(batch, edition);
    // 晚到的较早观测保留在历史中，最新视图只按观测时刻前移。
    if (!current || current.begin.observed < observed) this.latestByDistrict.set(district, edition);
    this.record({ batch, district, observed, byteRange: bytes, ranges, outcome: 'published',
      received: open.samples.length, digest });
  }

  private discard(refused: Refused, located: Located, event: Sample | End): void {
    const at = located.frame.from;
    if (event.kind === 'sample') {
      demand(event.seq === refused.next, 'sequence', at, '观测编号不连续');
      demand(refused.next <= refused.opener.count, 'count', at, '超过登记的观测记录数');
      demand(!refused.strips.has(event.strip), 'duplicate-strip', at, '一个批次不能重复登记条带');
      refused.strips.add(event.strip);
      refused.next++;
      return;
    }
    demand(event.count === refused.next - 1, 'count', at, '收尾记录数与暂存记录不一致');
    // 拒绝在登记时已经明确返回；后续收尾不再产生收据。
    this.rejected.delete(event.batch);
  }

  apply(located: Located): void {
    const { event, frame } = located;
    if (event.kind === 'begin') { this.begin(located, event); return; }
    const refused = this.rejected.get(event.batch);
    if (refused) { this.discard(refused, located, event); return; }
    const open = this.active.get(event.batch);
    demand(open, 'batch', frame.from, '事件批次没有打开');
    open.ranges.push({ from: frame.from, to: frame.to });
    if (event.kind === 'sample') { this.append(open, located, event); return; }
    demand(event.count === open.samples.length, 'count', frame.from, '收尾记录数与暂存记录不一致');
    const ranges = [...open.ranges];
    const byteRange = span(ranges);
    if (event.kind === 'commit') {
      this.commit(open, ranges, byteRange);
    } else {
      this.record({ batch: open.opener.batch, district: open.opener.district, observed: open.opener.observed,
        byteRange, ranges, received: open.samples.length, outcome: 'cancelled', digest: null });
    }
    this.active.delete(event.batch);
  }

  finish(at: number): void {
    demand(this.active.size === 0, 'open-batch', at,
      '观测流结束时仍有未提交批次' + (this.active.size ? ': ' + this.open.join(',') : ''));
  }
}
