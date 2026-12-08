import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../src/run/scan.js';
import { maxOpen } from '../src/state/ledger.js';
import { sourceRange, timeline } from '../src/view/audit.js';
import { listReceipts } from '../src/view/receipts.js';
import { atEvery, batch, begin, day, end, sample, wire } from './fixtures.js';

test('多批交替接收，先收齐的一批可交付且不受其他批后续收尾影响', async () => {
  const events = [
    begin('a',2,day(9)),
    sample('a',1,{from:0,to:5}),
    begin('b',1,day(10)),
    sample('b',1,{from:5,to:9,state:'drift'}),
    end('b',1),
    sample('a',2,{from:9,to:14}),
  ];
  const partial = await scan(atEvery(wire(events),4),true);
  assert.equal(partial.failure?.issue,'open-batch');
  assert.deepEqual(partial.ledger.open,['a']);
  assert.deepEqual(partial.ledger.receipts.map(row=>[row.batch,row.outcome,row.received]),[
    ['b','published',1],
  ]);

  for (const finish of [end('a',2),end('a',2,'cancel')]) {
    const {ledger,failure} = await scan(atEvery(wire([...events,finish]),3));
    assert.equal(failure,null);
    assert.deepEqual(ledger.receipts[0],partial.ledger.receipts[0]);
    assert.equal(ledger.receipts[0].outcome,'published');
    assert.equal(ledger.offset,wire([...events,finish]).length);
  }
});

test('撤销只作用于自己的批次，同批序号在交替流中仍须连续', async () => {
  const events = [
    begin('a',2,day(9)),
    sample('a',1),
    begin('b',1,day(10)),
    sample('b',1,{strip:'other'}),
    end('a',1,'cancel'),
    end('b',1),
  ];
  const {ledger,failure} = await scan(atEvery(wire(events),2));
  assert.equal(failure,null);
  assert.deepEqual(ledger.receipts.map(row=>[row.batch,row.outcome,row.received]),[
    ['a','cancelled',1],['b','published',1],
  ]);
  assert.deepEqual(ledger.current().map(row=>row.begin.batch),['b']);
  assert.equal(ledger.editions.length,1);

  const gap = [
    begin('a',3,day(11)), sample('a',1),
    begin('b',1,day(12)), sample('b',1,{strip:'other'}), sample('a',3),
  ];
  const broken = await scan(atEvery(wire(gap),3),true);
  assert.equal(broken.failure?.issue,'sequence');
  assert.deepEqual(broken.ledger.open,['a','b']);
});

test('晚到的较早观测进入历史，最新视图仍按观测时刻判断', async () => {
  const newer = batch('newer',day(9));
  const earlier = batch('earlier',day(7));
  const middle = batch('middle',day(8));
  const {ledger,failure} = await scan([wire([...newer,...middle,...earlier])]);
  assert.equal(failure,null);
  assert.deepEqual(ledger.current('north').map(row=>row.begin.batch),['newer']);
  assert.deepEqual(timeline(ledger,'north').map(row=>[row.batch,row.latest]),[
    ['earlier',false],['middle',false],['newer',true],
  ]);
  assert.equal(ledger.editions.length,3);
  const later = batch('later',day(10));
  const next = await scan([wire([...newer,...middle,...earlier,...later])]);
  assert.deepEqual(next.ledger.current('north').map(row=>row.begin.batch),['later']);
});

test('同区域晚到的较早批次不会覆盖已登记的较新视图，即使中间穿插别批', async () => {
  const newer = begin('newer',1,day(10));
  const earlier = begin('earlier',1,day(7));
  const events = [
    ...batch('newer',day(10)),begin('early',1,day(7)),
    begin('hold',1,day(11),'south'),sample('hold',1,{strip:'other',sector:'west'}),
    sample('early',1,{strip:'earlystrip'}),end('early',1),end('hold',1),
  ];
  const {ledger,failure} = await scan(atEvery(wire(events),2));
  assert.equal(failure,null);
  assert.deepEqual(ledger.current('north').map(row=>row.begin.batch),['newer']);
  assert.deepEqual(timeline(ledger,'north').map(row=>[row.batch,row.latest]),[
    ['early',false],['newer',true],
  ]);
  assert.equal(ledger.editions.length,3);
  assert.deepEqual(ledger.receipts.map(row=>row.batch).sort(),['early','hold','newer']);
  const twin = [begin('twin',1,day(10)),sample('twin',1,{strip:'twin'})];
  const sameTime = [...batch('newer',day(10)),...twin,end('twin',1)];
  assert.equal((await scan(atEvery(wire(sameTime),4),true)).failure?.issue,'observation-order');
  assert.equal(newer.observed,day(10));
  assert.equal(earlier.observed,day(7));
});

test('用原始位置复核时只认本批区间，夹在中间的别批记录不算证据', async () => {
  const events = [
    begin('a',2,day(9)),
    sample('a',1),
    begin('b',1,day(10)),
    sample('b',1),
    sample('a',2),
    end('a',2),
    end('b',1),
  ];
  const bytes = wire(events);
  const {ledger} = await scan([bytes]);
  const edition = ledger.editions.find(row=>row.begin.batch==='a')!;
  const b = ledger.editions.find(row=>row.begin.batch==='b')!;
  const middle = b.samples[0];
  const inside = sourceRange(ledger,{from:edition.samples[0].frame.from,to:edition.samples[1].frame.from});
  assert.deepEqual(inside.samples.map(row=>row.batch),['a','b']);
  const attributed = inside.receipts.find(row=>row.batch==='a')!;
  assert.deepEqual(attributed.ranges.map(piece=>[piece.from,piece.to]),
    [[edition.samples[0].frame.from,edition.samples[0].frame.to]]);
  assert.ok(inside.receipts.every(row=>row.batch==='a'||row.batch==='b'));
  assert.ok(!attributed.ranges.some(piece=>piece.from>=middle.frame.from && piece.to<=middle.frame.to));
  assert.ok(sourceRange(ledger,{from:middle.frame.from,to:middle.frame.to}).samples
    .every(row=>row.batch==='b'));
  const intake = ledger.receipts.find(row=>row.batch==='a')!;
  assert.equal(intake.ranges.length,edition.samples.length+2);
  assert.ok(b.samples.every(item=>!intake.ranges.some(piece=>
    piece.from<=item.frame.from && piece.to>=item.frame.to)));
  const wide = sourceRange(ledger,{from:0,to:bytes.length});
  assert.deepEqual(wide.samples.map(row=>row.batch).sort(),['a','a','b']);
});

test('同时未收齐的批次超过上限时只拒绝新的登记，其余仍能交付', async () => {
  const opens = Array.from({length:maxOpen},(_,i)=>begin('b'+i,0,day(9),'d'+i));
  const overflow = begin('overflow',0,day(9),'z');
  const closedEight = [...opens,overflow,begin('again',0,day(9),'y'),end('again',0)];
  const rejected = await scan([wire(closedEight)],true);
  assert.equal(rejected.failure?.issue,'open-batch');
  assert.equal(rejected.ledger.open.length,maxOpen);
  assert.deepEqual(rejected.ledger.refused,['overflow']);
  const last = rejected.ledger.receipts.at(-1)!;
  assert.equal(last.batch,'again');
  assert.equal(last.outcome,'rejected');
  assert.equal(last.reason,'open-capacity');
  assert.equal(last.received,0);

  const delivered = [...opens,overflow,end('overflow',0),begin('again',0,day(9),'y'),end('again',0),
    ...Array.from({length:maxOpen},(_,i)=>end('b'+i,0)),
    begin('fresh',0,day(9),'w'),end('fresh',0)];
  const after = await scan([wire(delivered)]);
  assert.deepEqual(after.ledger.receipts.filter(row=>row.outcome==='rejected').map(row=>row.batch),
    ['overflow','again']);
  assert.deepEqual(after.ledger.receipts.filter(row=>row.outcome==='published').map(row=>row.batch)
    .sort(),['b0','b1','b2','b3','b4','b5','b6','b7','fresh'].sort());
  assert.equal(after.ledger.editions.length,9);
  const page = listReceipts(after.ledger,{after:0,limit:250,outcome:'rejected'});
  assert.equal(page.receipts.length,2);
  assert.equal(page.next,null);
});
