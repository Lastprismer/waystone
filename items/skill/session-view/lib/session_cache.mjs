/** Disposable local cache. Immutable generations; only latest.json is replaced. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {sourceRows,header,fullHeader,headerFromRow,headerWithinLimits,readRange,fail,ViewError} from './session_stream.mjs';
import {adapt,emptyEvents,legacyHeaderRelations,relations,TRANSCRIPT_VIEWS,VIEWS,summarize} from './session_events.mjs';
import {kimiStateStamp} from './session_kimi.mjs';
import {isAgyTranscript,agyTitleFromContent} from './session_agy.mjs';

export const CACHE_VERSION=3;
const VERSION=CACHE_VERSION,WINDOW=64*1024;
// Header projections can evolve independently of the generations pinned by reading cursors.
const HEADER_PROJECTION=2;
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const digest=o=>sha(JSON.stringify(o));
// Add a projection to new generations while preserving the location and schema of old ones.
// An older launcher may append to this index without maintaining the outline.
const generationId=(file,hash,stat)=>digest({version:VERSION,file,hash,stat,outline:1});
const hasOutline=index=>Array.isArray(index?.views?.outline)&&index.generation===generationId(index.file,index.hash,index.stat);
function stamp(file,s=fs.statSync(file,{bigint:true})){if(!s.isFile())fail('NOT_A_FILE','Provide an exact session file, not a directory.');return {dev:String(s.dev),ino:String(s.ino),size:Number(s.size),mtime:String(s.mtimeNs),ctime:String(s.ctimeNs)};}
const same=(a,b)=>a&&b&&Object.keys(a).every(k=>a[k]===b[k]);
const sameFile=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
function root(h){if(h.cache)return h.cache;if(h.state)return path.join(h.state,'cache');fail('INVALID_CONFIG','Configure a local cache directory.');}
// Kimi/AGY adapter revisions invalidate only their own derived caches; existing Codex/DSH cursors stay usable.
function location(file,h){return path.join(root(h),digest(file.endsWith('/wire.jsonl')?{version:VERSION,file,adapter:'kimi-wire-1.5-v2'}:isAgyTranscript(file)?{version:VERSION,file,adapter:'agy-transcript-v2'}:{version:VERSION,file}));}
function readJson(file){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}}
function atomic(file,data){const tmp=file+'.'+crypto.randomBytes(8).toString('hex');try{fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx'});fs.renameSync(tmp,file);}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}}
function load(dir,generation){
 if(!/^[a-f0-9]{64}$/.test(generation??''))return null;
 const indexFile=path.join(dir,generation,'index.json');let index;
 try{const raw=fs.readFileSync(indexFile);if(sha(raw)!==fs.readFileSync(indexFile+'.sha256','utf8'))return null;index=JSON.parse(raw);}catch{return null;}
 if(!index||index.version!==VERSION||index.generation!==generation)return null;
 if(!TRANSCRIPT_VIEWS.every(v=>Array.isArray(index.views?.[v]))||!Array.isArray(index.chunks))return null;
 const blobs=new Map();
 const views=hasOutline(index)?VIEWS:TRANSCRIPT_VIEWS;
 for(const m of views.flatMap(v=>index.views[v]))blobs.set(m.blob,Math.max(blobs.get(m.blob)??0,m.text_start+m.text_bytes));
 for(const [blob,end]of blobs){if(!/^[a-f0-9]{64}$/.test(blob??'')||!index.blobs?.[blob]?.hashes)return null;try{if(fs.statSync(path.join(dir,blob,'text.bin')).size<end)return null;}catch{return null;}}
 return index;
}
function boundaries(file,size){const fd=fs.openSync(file,'r');try{return {head:sha(readRange(fd,0,Math.min(size,WINDOW))),tail:sha(readRange(fd,Math.max(0,size-WINDOW),Math.min(size,WINDOW)))};}finally{fs.closeSync(fd);}}
function appendCheck(file,old,now){
 if(!sameFile(old.stat,now)||now.size<old.size)fail('SNAPSHOT_CHANGED','Source replaced or shortened; reopen it as a new snapshot.');
 if(same(old.stat,now))return;
 const b=boundaries(file,old.size);
 if(b.head!==old.boundaries.head||b.tail!==old.boundaries.tail||now.size===old.size)fail('SNAPSHOT_CHANGED','Source changed instead of appending; reopen it as a new snapshot.');
}
function projectHeader(file,harness,meta){return {file,harness,session:meta.id,cwd:meta.cwd,first_time:meta.timestamp??meta.createdAt??null,...(harness==='kimi'?{title:meta.title,state_stamp:meta.state_stamp}:harness==='agy'?{title:meta.title}:{}),header:{id:meta.id,version:meta.version,history_base:meta.history_base??null,...(harness==='kimi'?{root_session:meta.root_session,agent_id:meta.agent_id,agent_type:meta.agent_type}:harness==='agy'?{surface:meta.surface,transcript_file:meta.transcript_file}:{})},relations:relations(meta,harness)};}
export async function cachedHeader(file,h,stat=fs.statSync(file,{bigint:true}),forSnapshot=false) {
 const dir=location(file,h),now=stamp(file,stat),cached=readJson(path.join(dir,'header.json'));
 const state=file.endsWith('/wire.jsonl')?kimiStateStamp(file):null;
 if(cached?.version===VERSION&&same(cached.stat,now)&&(!state||same(cached.value?.state_stamp,state))){
  const value=cached.value;
  if(cached.projection===HEADER_PROJECTION&&Object.hasOwn(value?.relations??{},'is_subagent'))return value;
  // Proven legacy fields can supply the projection without reopening a compressed rollout.
  const migrated=cached.projection===undefined&&legacyHeaderRelations(value?.harness,value?.relations);
  if(migrated)return {...value,relations:migrated};
 }
 let parsed;
 try {parsed=await header(file,stat);}
 catch(e){
  if(!forSnapshot||e.code!=='RECORD_TOO_LARGE')throw e;
  // ID/title resolution for a full read follows the full reader's limits.
  const {harness,meta}=fullHeader(file,now.size);
  return projectHeader(file,harness,meta);
 }
 const value=projectHeader(file,parsed.harness,parsed.meta);
 fs.mkdirSync(dir,{recursive:true,mode:0o700});atomic(path.join(dir,'header.json'),{version:VERSION,projection:HEADER_PROJECTION,stat:now,value});return value;
}
export function peekSnapshot(file,h) {const dir=location(file,h),latest=readJson(path.join(dir,'latest.json')),s=load(dir,latest?.generation);return s?{...s,cache_current:same(s.stat,stamp(file))}:null;}
function outlineRow(entry,text) {
 const position='line='+entry.line+(Number.isSafeInteger(entry.seq)?' seq='+entry.seq:'');
 const time=entry.timestamp===undefined?'':' '+new Date(entry.timestamp).toISOString();
 if(entry.kind==='compaction')return `${position}${time} [compaction]`;
 const prefix=text.slice(0,96).split(/[\r\n\u2028\u2029]/,1)[0];
 const preview=prefix.replace(/[\uD800-\uDBFF]$/u,'').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim();
 const suffix=text.length>prefix.length?'…':'';
 return `${position}${time} ${entry.role} chars=${text.length} | ${preview}${suffix}`;
}
async function build(file,h,old,now) {
 const dir=location(file,h);fs.mkdirSync(dir,{recursive:true,mode:0o700});
 const index=old?structuredClone(old):{version:VERSION,views:Object.fromEntries(VIEWS.map(v=>[v,[]])),events:0,frames:0,decoded:0,chunks:[],blobs:{},analytics:emptyEvents()};
 if(old?.harness==='kimi')Object.assign(index,await cachedHeader(file,h));
 const tmp=fs.mkdtempSync(path.join(dir,'.build-'));fs.chmodSync(tmp,0o700);
 const textFile=path.join(tmp,'text.bin'),fd=fs.openSync(textFile,'wx+',0o600);let textOffset=0;
 const fullHash=old?null:crypto.createHash('sha256');
 try {
  // UTF-16LE gives exact random access using the CLI's existing UTF-16 budget/offset unit.
  function write(view,entry,text) {
   const bytes=Buffer.from(text,'utf16le');let written=0;
   while(written<bytes.length)written+=fs.writeSync(fd,bytes,written,bytes.length-written);
   index.views[view].push({...entry,index:index.views[view].length,text_start:textOffset,text_bytes:bytes.length,text_chars:text.length,blob:null});
   textOffset+=bytes.length;
  }
  function emit(view,entry,text) {
   if(view!=='outline')write(view,entry,text);
   if(view==='text')write('outline',{...entry,message_chars:text.length},outlineRow(entry,text));
   if(view==='outline')write('outline',entry,outlineRow(entry,text));
  }
  for(const x of sourceRows(file,{start:old?.size??0,end:now.size,line:old?.events??0,frames:old?.frames??0,decoded:old?.decoded??0,onProgress:p=>{index.frames=p.frames;index.decoded=p.decoded;},onBytes:(bytes,offset)=>{index.chunks.push({offset,size:bytes.length,sha256:sha(bytes)});fullHash?.update(bytes);}})){
   if(index.events===0){
    const {harness,meta}=headerFromRow(file,x.row);
    const value=projectHeader(file,harness,meta);
    Object.assign(index,value);
    // Prime discovery with metadata obtained within its cold-read budgets.
    const chunk=index.chunks.at(-1);
    if(headerWithinLimits(file,x.decoded_end,chunk.offset+chunk.size))
     atomic(path.join(dir,'header.json'),{version:VERSION,projection:HEADER_PROJECTION,stat:now,value});
   }
   adapt(x.row,x,index.harness,index.analytics,emit,index.header);index.events=x.line;index.frames=x.frames;index.decoded=x.decoded_end;
   index.last_time=x.row.timestamp??x.row.created_at??x.row.time??null;
   if(['session/title','session/title-updated'].includes(x.row.type)&&typeof x.row.data?.title==='string')index.title=x.row.data.title;
   if(index.harness==='agy'&&!index.title&&x.row.type==='USER_INPUT')index.title=agyTitleFromContent(x.row.content);
  }
  if(!index.events)headerFromRow(file,undefined);
  const after=stamp(file);if(!same(now,after)||(index.harness==='kimi'&&!same(index.state_stamp,kimiStateStamp(file))))fail('SOURCE_BUSY','Source or Kimi session metadata changed during indexing; retry after the current write.');
  index.size=now.size;index.stat=now;index.boundaries=boundaries(file,now.size);
  index.source_sha256=fullHash?.digest('hex')??null;
  index.hash=digest({algorithm:'sha256-chunks-v1',chunks:index.chunks});
  index.generation=generationId(file,index.hash,now);
  const textHashes=[];for(let p=0;p<textOffset;p+=WINDOW)textHashes.push(sha(readRange(fd,p,Math.min(WINDOW,textOffset-p))));
  index.blobs[index.generation]={size:textOffset,hashes:textHashes};
  for(const view of VIEWS)for(const m of index.views[view])if(m.blob===null)m.blob=index.generation;
  index.summary=summarize(index.analytics);
  const encoded=JSON.stringify(index);
  fs.writeFileSync(path.join(tmp,'index.json'),encoded,{mode:0o600});
  fs.writeFileSync(path.join(tmp,'index.json.sha256'),sha(encoded),{mode:0o600});fs.closeSync(fd);
  const dest=path.join(dir,index.generation);
  try{fs.renameSync(tmp,dest);}catch(e){if(!['EEXIST','ENOTEMPTY'].includes(e.code))throw e;if(!load(dir,index.generation)){fs.rmSync(dest,{recursive:true,force:true});fs.renameSync(tmp,dest);}}
  const latest=readJson(path.join(dir,'latest.json')),other=load(dir,latest?.generation);
  if(!other||!sameFile(other.stat,now)||other.size<=now.size)atomic(path.join(dir,'latest.json'),{generation:index.generation});
  return index;
 }finally{
  try{fs.closeSync(fd);}catch{}
  fs.rmSync(tmp,{recursive:true,force:true});
 }
}
function hydrate(index,dir,view) {
 const messages=(index.views[view]??[]).map(({blob,text_start,text_bytes,text_chars,...entry})=>{
  const slice=(start=0,end=text_chars)=>{
   const fd=fs.openSync(path.join(dir,blob,'text.bin'),'r'),from=text_start+start*2,to=text_start+Math.min(end,text_chars)*2,parts=[];
   try{for(let p=Math.floor(from/WINDOW)*WINDOW;p<to;p+=WINDOW){const b=readRange(fd,p,Math.min(WINDOW,index.blobs[blob].size-p));if(sha(b)!==index.blobs[blob].hashes[p/WINDOW])throw new Error();parts.push(b.subarray(Math.max(0,from-p),Math.min(b.length,to-p)));}return Buffer.concat(parts).toString('utf16le');}
   catch{fail('CACHE_CORRUPT','Cached text checksum failed; clear this file cache and reopen the source.',{cache_directory:dir});}finally{fs.closeSync(fd);}
  };
  return Object.defineProperties(entry,{text:{enumerable:true,get:()=>slice()},sliceText:{value:slice},textLength:{value:text_chars}});
 });
 return {...index,view,messages,cache_generation:index.generation,validation:'cached_snapshot; append checks use identity, stat and 64KiB boundaries; verify for full source check'};
}
export async function cachedSnapshot(file,view,h,pin,refresh=false) {
 if(!VIEWS.includes(view))fail('INVALID_VIEW',`Expected ${VIEWS.join(', ')}.`);
 const dir=location(file,h);
 let pinned=null;
 if(pin){if(!pin.generation)fail('INVALID_CURSOR','Pre-cache cursor; reopen the session to create a new snapshot.');pinned=load(dir,pin.generation);if(!pinned||pinned.hash!==pin.hash||pinned.size!==pin.size)fail('CACHE_MISSING','Cached snapshot was removed or damaged; reopen the session.');if(!refresh)return hydrate(pinned,dir,view);}
 if(refresh==='verify'){const latest=readJson(path.join(dir,'latest.json')),saved=load(dir,latest?.generation);if(saved)return hydrate(saved,dir,view);}
 const now=stamp(file);
 if(pinned)appendCheck(file,pinned,now);
 const latest=readJson(path.join(dir,'latest.json'));let old=load(dir,latest?.generation);
 if(old){try{appendCheck(file,old,now);}catch(e){if(!(e instanceof ViewError))throw e;old=null;}}
 const observed=index=>({...hydrate(index,dir,view),...(pinned?{appended_events:index.events-pinned.events}:{})});
 if(old&&same(old.stat,now)&&(view!=='outline'||hasOutline(old)))return observed(old);
 if(pinned&&old&&old.size<pinned.size)old=pinned;
 return observed(await build(file,h,hasOutline(old)?old:null,now));
}
export function verifySnapshot(s) {
 const before=stamp(s.file);if(!sameFile(before,s.stat)||before.size<s.size)fail('SNAPSHOT_CHANGED','Source replaced or shortened; pinned prefix cannot be verified.');
 const fd=fs.openSync(s.file,'r'),full=crypto.createHash('sha256');let bytes=0;
 try {for(const c of s.chunks){const b=readRange(fd,c.offset,c.size);if(sha(b)!==c.sha256)fail('SNAPSHOT_CHANGED','Source prefix differs from the cached snapshot.',{byte_offset:c.offset});full.update(b);bytes+=b.length;}}finally{fs.closeSync(fd);}
 if(!same(before,stamp(s.file)))fail('SOURCE_BUSY','Source changed during verification; retry.');
 return {verified:true,verified_bytes:bytes,sha256:full.digest('hex'),scope:'pinned_source_prefix',source_has_appended_bytes:before.size>s.size};
}
