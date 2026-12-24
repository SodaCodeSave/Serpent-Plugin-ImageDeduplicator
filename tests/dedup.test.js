'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { createHash } = require('node:crypto');
const { setup, dispose } = require('../entry/main');
const { groupDuplicates, hammingDistance, compareClarity } = require('../entry/grouping');

function bmp(seed, marker = 0, w = 64, h = 64) {
  const stride = Math.ceil(w * 3 / 4) * 4, buffer = Buffer.alloc(54 + stride * h);
  buffer.write('BM'); buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt16LE(marker, 6); buffer.writeUInt32LE(54, 10);
  buffer.writeUInt32LE(40, 14); buffer.writeInt32LE(w, 18); buffer.writeInt32LE(h, 22);
  buffer.writeUInt16LE(1, 26); buffer.writeUInt16LE(24, 28);
  buffer.writeUInt32LE(stride * h, 34);
  for (let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const base=54+y*stride+x*3, v=(x*seed+y*(seed+1)+(x*y)%97)&255;
    buffer[base]=v; buffer[base+1]=(v*3)&255; buffer[base+2]=(v*5)&255;
  }
  return buffer;
}
function asset(id, bytes, revision='r1', kind='managed') {
  return { id, name: id+'.bmp', mediaType:'image', byteSize: bytes.length,
    currentRevisionId:revision, locationKind:kind, bytes };
}

async function harness(t, initial) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dedup-fixture-'));
  t.after(async()=>{ await dispose(); await fs.rm(dir,{recursive:true,force:true}); });
  const data = new Map(initial.map(a=>[a.id,a]));
  const calls = { reads:[], trash:[], preview:null, notices:[], reports:[], jobs:[] };
  const handlers={}, commands={};
  let dialogResult = () => ({confirmed:false});
  let beforeRead = () => {};
  const api = {
    assets:{
      list: async({assetIds,offset=0,limit=200}={})=>{
        const list = [...data.values()].filter(a=>!assetIds||assetIds.includes(a.id));
        return { items:list.slice(offset,offset+limit).map(({bytes,...a})=>({...a})), hasMore:offset+limit<list.length };
      },
      readContent: async id=>{
        calls.reads.push(id); await beforeRead(id);
        const a=data.get(id);
        if(!a) throw Error('missing asset');
        return {assetId:id,byteSize:a.bytes.length,revisionId:a.currentRevisionId,dataBase64:a.bytes.toString('base64'),truncated:false};
      },
      moveToTrash: async ids=>{calls.trash.push(...ids);},
    },
    ui:{openDialog:async({payload})=>{calls.preview=payload; return dialogResult(payload);}},
    jobs:{reportProgress:async report=>{calls.reports.push(report);},enqueue:async job=>{calls.jobs.push(job);}},
  };
  const serpent={
    data:{getDirectory:async ()=>({scope:'user',path:dir})},
    storage:{get:async()=>null}, media:{getBinaryPaths:async()=>({ffprobePath:process.env.FFPROBE||'/usr/bin/ffprobe',ffmpegPath:process.env.FFMPEG||'/usr/bin/ffmpeg'})},
    forLibrary:()=>api, ui:{notify:async n=>calls.notices.push(n)},
    commands:{register:(id,h)=>commands[id]=h}, jobs:{registerHandler:(id,h)=>handlers[id]=h},
  };
  await setup({serpent});
  async function scan({libraryId='library-a',options={},mode='library',assets,signal=new AbortController().signal}={}) {
    calls.reads.length=0; calls.trash.length=0; calls.preview=null; calls.reports.length=0;
    const start=performance.now();
    await handlers.dedup({libraryId,mode,options,assets},{jobId:'job'},signal);
    return {duration:performance.now()-start,summary:calls.preview?.summary,groups:calls.preview?.groups,reads:[...calls.reads],trash:[...calls.trash]};
  }
  return {dir,data,calls,commands,serpent,scan,setDialog:fn=>dialogResult=fn,setBeforeRead:fn=>beforeRead=fn};
}

test('real FFmpeg cold / warm / incremental scan, SHA reuse and forced refresh', async t=>{
  const a=bmp(4), b=bmp(19), c=bmp(4,1);
  const h=await harness(t,[asset('a',a),asset('a-copy',a),asset('a-visually-identical',c),asset('b',b),asset('b-copy',b)]);
  const cold=await h.scan({options:{'similarity-threshold':0}});
  assert.equal(cold.summary.analyzed,5); assert.equal(cold.summary.decoded,3);
  assert.equal(cold.summary.exactReuses,2); assert.equal(cold.summary.cacheHits,0); assert.equal(cold.reads.length,5);
  assert.equal(cold.summary.groups,2);
  const warm=await h.scan({options:{'similarity-threshold':0}});
  assert.equal(warm.summary.cacheHits,5); assert.equal(warm.summary.decoded,0); assert.deepEqual(warm.reads,[]);
  assert.deepEqual(warm.groups,cold.groups);
  assert.equal(warm.summary.cacheSaved,true);
  h.data.set('b-copy',asset('b-copy',a,'r2')); h.data.set('new',asset('new',b));
  const delta=await h.scan({options:{'exact-only':true}});
  assert.equal(delta.summary.cacheHits,4); assert.equal(delta.summary.exactReuses,2); assert.equal(delta.summary.decoded,0);
  assert.deepEqual(delta.reads.sort(),['b-copy','new']);
  assert.equal(delta.summary.groups,2);
  assert.ok(delta.groups.every(g=>g.items.every(i=>i.exact)));
  const forced=await h.scan({options:{'force-rescan':true,'exact-only':true}});
  assert.equal(forced.summary.cacheHits,0); assert.equal(forced.summary.decoded,3); assert.equal(forced.reads.length,6);
  const after=await h.scan({options:{'exact-only':true,'min-pixels':100000}});
  assert.equal(after.summary,undefined); assert.deepEqual(after.reads,[]);
  const files=await fs.readdir(h.dir);
  assert.equal(files.length,1);
  const saved=JSON.parse(await fs.readFile(path.join(h.dir,files[0]),'utf8'));
  assert.equal(saved.entries.length,6);
  assert.ok(saved.entries.every(e=>!('name' in e)&&!('dataBase64' in e)&&!('relativeFilePath' in e)));
  console.log('BENCH_REAL',JSON.stringify({cold_ms:Math.round(cold.duration),warm_ms:Math.round(warm.duration),cold_decodes:cold.summary.decoded,warm_decodes:warm.summary.decoded}));
});

test('cache is isolated across libraries, invalidated on same-size revision change; linked and revision-less read again',async t=>{
  const a=bmp(7), b=bmp(18);
  const h=await harness(t,[asset('a',a),asset('b',a),asset('linked',a,'r1','linked'),asset('legacy',a, null)]);
  const opts={'include-linked':true,'exact-only':true};
  await h.scan({options:opts});
  const warm=await h.scan({options:opts}); assert.equal(warm.summary.cacheHits,2);
  assert.deepEqual(warm.reads.sort(),['legacy','linked']); assert.equal(warm.summary.decoded,0);
  h.data.set('b',asset('b',b,'r2')); // same byte size, new revision
  const changed=await h.scan({options:opts}); assert.ok(changed.reads.includes('b')); assert.equal(changed.summary.decoded,1);
  const other=await h.scan({libraryId:'library-b',options:opts}); assert.equal(other.summary.cacheHits,0);
  assert.equal(other.reads.length,4);
  for (const f of await fs.readdir(h.dir)) await fs.writeFile(path.join(h.dir,f),'broken json');
  const corrupt=await h.scan({options:opts}); assert.equal(corrupt.summary.cacheHits,0); assert.equal(corrupt.reads.length,4);
  const disabled=await h.scan({options:{...opts,'use-cache':false}}); assert.equal(disabled.summary.cacheAvailable,false); assert.equal(disabled.reads.length,4);
  h.serpent.data.getDirectory=async()=>{throw Error('permission denied');};
  const missing=await h.scan({options:opts}); assert.equal(missing.summary.cacheAvailable,false); assert.equal(missing.reads.length,4);
});

test('selection snapshots keep IDs, refresh revision; preview only moves selected, unchanged assets',async t=>{
  const a=bmp(4);
  const h=await harness(t,[asset('a',a),asset('b',a),asset('c',a)]);
  await h.scan({options:{'exact-only':true}});
  await h.commands['dedup-selection']({invocation:{libraryId:'library-a',selection:{assets:[h.data.get('a'),h.data.get('b')]}}});
  assert.equal(h.calls.jobs.length,1); assert.equal(h.calls.jobs[0].payload.assets[0].currentRevisionId,'r1');
  h.data.set('b',asset('b',a,'r2'));
  const selection=await h.scan({mode:'selection',assets:h.calls.jobs[0].payload.assets,options:{'exact-only':true}});
  assert.equal(selection.summary.analyzed,2); assert.deepEqual(selection.reads,['b']);
  h.setDialog(payload=>({confirmed:true,selectedIds:payload.groups[0].items.slice(0,2).map(i=>i.id)}));
  const confirmed=await h.scan({options:{'exact-only':true}});
  assert.equal(confirmed.trash.length,1); assert.equal(confirmed.trash[0],confirmed.groups[0].items[1].id);
  h.setDialog(payload=>{
    const keep=payload.groups[0].items[0].id;
    h.data.set(keep,asset(keep,bmp(8),'r3'));
    return {confirmed:true,selectedIds:payload.groups[0].items.map(i=>i.id)};
  });
  const stale=await h.scan({options:{'exact-only':true}});
  assert.deepEqual(stale.trash,[]);
  assert.ok(h.calls.notices.some(n=>n.message.includes('发生变化')));
});

test('no hidden preview candidates or malformed confirmation can be trashed',async t=>{
  const bytes=bmp(4);
  const h=await harness(t,Array.from({length:12},(_,i)=>asset('img'+i,bytes)));
  h.setDialog(()=>({confirmed:true})); const malformed=await h.scan({options:{'exact-only':true}});
  assert.equal(malformed.groups[0].items.length,8); assert.deepEqual(malformed.trash,[]);
  h.setDialog(p=>({confirmed:true,selectedIds:[p.groups[0].items[0].id,'img11']}));
  const hidden=await h.scan({options:{'exact-only':true}}); assert.deepEqual(hidden.trash,[]);
  h.setDialog(p=>({confirmed:true,selectedIds:[p.groups[0].items[1].id]}));
  const unselectedKeeper=await h.scan({options:{'exact-only':true}}); assert.deepEqual(unselectedKeeper.trash,[]);
});

test('linked asset changed without revision is not trashed',async t=>{
  const bytes=bmp(4);
  const h=await harness(t,[asset('a',bytes),asset('b',bytes,'r1','linked')]);
  h.setDialog(p=>{ h.data.get('b').bytes=bmp(9); return {confirmed:true,selectedIds:p.groups[0].items.map(i=>i.id)}; });
  const result=await h.scan({options:{'include-linked':true,'exact-only':true}});
  assert.deepEqual(result.trash,[]);
});

test('abort cancels scan and does not display preview or trash',async t=>{
  const h=await harness(t,[asset('a',bmp(4)),asset('b',bmp(4))]);
  const c=new AbortController(); h.setBeforeRead(()=>c.abort());
  await assert.rejects(h.scan({signal:c.signal}),/cancelled/);
  assert.equal(h.calls.preview,null); assert.deepEqual(h.calls.trash,[]);
});

// Reference algorithm from v1.0.0, checked for parity on deterministic 2200 hashes.
function oldDistance(a,b) {
  let bits=BigInt('0x'+a)^BigInt('0x'+b), count=0;
  for(;bits;bits&=bits-1n)count++;return count;
}
function oldGroup(items,threshold) {
  const groups=[];
  for(const item of [...items].sort(compareClarity)) {
    const target=groups.find(g=>oldDistance(g[0].hash,item.hash)<=threshold);
    if(target)target.push(item);else groups.push([item]);
  }
  return groups.filter(g=>g.length>1);
}
test('32-bit grouping parity on 2200 features, exact-only isolates visually identical different bytes',()=>{
  let items=Array.from({length:2200},(_,i)=>{
    const digest=createHash('sha256').update(String(i)).digest('hex');
    return {id:String(i),digest,hash:digest.slice(0,16),pixels:1+i%6,sharpness:1+i%19,byteSize:i+1};
  });
  items=items.map((x,i)=>i%11===0&&i>0?{...x,hash:items[i-1].hash}:x);
  let start=performance.now();const expected=oldGroup(items,8),oldMs=performance.now()-start;
  start=performance.now();const actual=groupDuplicates(items,8),newMs=performance.now()-start;
  assert.deepEqual(actual,expected);assert.equal(hammingDistance('0000000000000000','ffffffffffffffff'),64);
  assert.equal(hammingDistance('ffffffff00000000','ffffffff00000001'),1);
  assert.deepEqual(groupDuplicates(items,8,true),[]);
  console.log('BENCH_GROUP',JSON.stringify({items:2200,old_ms:Math.round(oldMs),new_ms:Math.round(newMs),groups:actual.length}));
});

test('2200-asset paginated library uses real decoders once per unique file and zero on repeat',async t=>{
  const originals=Array.from({length:22},(_,i)=>bmp(i+2));
  const h=await harness(t,Array.from({length:2200},(_,i)=>asset('asset-'+i,originals[i%22])));
  const options={'exact-only':true,workers:3};
  const cold=await h.scan({options});
  assert.equal(cold.summary.analyzed,2200);
  assert.equal(cold.summary.decoded,22);
  assert.equal(cold.summary.exactReuses,2178);
  assert.equal(cold.summary.groups,22);
  const warm=await h.scan({options});
  assert.equal(warm.summary.cacheHits,2200);
  assert.equal(warm.summary.decoded,0);
  assert.equal(warm.reads.length,0);
  assert.deepEqual(warm.groups,cold.groups);
  assert.deepEqual(warm.trash,[]);
  console.log('BENCH_2200',JSON.stringify({cold_ms:Math.round(cold.duration),warm_ms:Math.round(warm.duration),cold_decodes:cold.summary.decoded,warm_decodes:warm.summary.decoded,reads:warm.reads.length}));
});
