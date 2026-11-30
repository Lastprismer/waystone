#!/usr/bin/env node
import {fileURLToPath as sliceFileURL} from 'node:url';
import slicePath from 'node:path';
const sliceEntry=slicePath.resolve(slicePath.dirname(sliceFileURL(import.meta.url)),'../bin/session-view');
const SLICE_COMMAND="'"+sliceEntry.replaceAll("'","'\\''")+"'";
/** Read-only local session browser. Cursors pin immutable cache snapshots. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {implementationInfo} from './session_version.mjs';
import {FORMATS,renderText,renderError} from './session_render.mjs';
import {ViewError,fail} from './session_stream.mjs';
import {cachedHeader,cachedSnapshot,verifySnapshot,peekSnapshot} from './session_cache.mjs';
import {TRANSCRIPT_VIEWS,VIEWS,canonicalId} from './session_events.mjs';
export {ViewError} from './session_stream.mjs';
import {CursorError,resolveScope,cursorStore} from './session_cursors.mjs';
import {agyRelationships,isAgyTranscript} from './session_agy.mjs';
// The deployed entry supplies target-specific homes; do not guess another machine's paths.
export const homes={};
function rootsFor(h,kind) {
 if(!h[kind])return [];
 if(kind==='codex')return [path.join(h.codex,'sessions'),path.join(h.codex,'archived_sessions')];
 if(kind==='agy')return [path.join(h.agy,'antigravity-cli','brain'),path.join(h.agy,'antigravity','brain'),path.join(h.agy,'brain')];
 return [path.join(h[kind],'sessions')];
}
function roots(h) {return ['codex','dsh','kimi','agy'].flatMap(kind=>rootsFor(h,kind));}
function fileKind(file){const name=path.basename(file);return /^rollout-.*\.jsonl(?:\.zst)?$/.test(name)?'codex':/^session\.v[34]\.jsonl\.zstd$/.test(name)?'dsh':name==='wire.jsonl'&&path.basename(path.dirname(path.dirname(file)))==='agents'?'kimi':isAgyTranscript(file)?'agy':null;}
const kimiSessionDir=file=>path.dirname(path.dirname(path.dirname(file)));
function approved(file,h,allowedRoots=roots(h)) {
 const real=fs.realpathSync(file);
 if(!allowedRoots.some(root=>{const actualRoot=fs.existsSync(root)?fs.realpathSync(root):root;const rel=path.relative(actualRoot,real);return rel && !rel.startsWith('..') && !path.isAbsolute(rel);})) fail('OUTSIDE_ROOT','File must be under a local session root.');
 return real;
}
function files(dir) {
 if(!fs.existsSync(dir))return [];
 return fs.readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(path.join(dir,e.name)):e.isFile()?[path.join(dir,e.name)]:[]);
}
function jsonRows(buf) {
 const text=new TextDecoder('utf-8',{fatal:true}).decode(buf);
 if(!text.endsWith('\n'))fail('INCOMPLETE_SNAPSHOT','Incomplete final JSONL record; retry after the writer finishes.');
 return text.trimEnd().split('\n').map(line=>JSON.parse(line));
}
async function snapshot(file,view,h,pin,operation) {
 try {file=approved(file,h);}
 catch(e){
  if(e.code!=='ENOENT'||!pin||fileKind(file)!=='codex'||!file.endsWith('.jsonl')||fs.lstatSync(file,{throwIfNoEntry:false}))throw e;
  // The original path is the cache key. A sibling archive permits replay only.
  const archive=approved(file+'.zst',h,rootsFor(h,'codex'));
  if(archive!==file+'.zst'||!fs.statSync(archive).isFile())fail('NOT_A_FILE','Expected a regular compressed rollout at the original path plus .zst.');
  if(operation==='verify'||operation==='updates')fail('SNAPSHOT_CHANGED','The original rollout is gone. Reopen the compressed file to verify it or check for updates.',{reopen_path:archive});
 }
 const refresh=operation==='verify'&&!pin?'verify':operation==='updates';
 const s=await cachedSnapshot(file,view,h,pin,refresh);
 if(s.harness==='kimi'&&!pin)Object.assign(s,await cachedHeader(file,h));
 if(s.harness==='codex')s.rollout=rolloutMeta(file,s.header);
 return s;
}
// Describe declared lineage only; do not select an active branch or assemble history.
function rolloutMeta(file,meta) {
 const uuid='[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
 const match=path.basename(file).match(new RegExp(`(${uuid})(?:_(${uuid}))?\\.jsonl(?:\\.zst)?$`,'i'));
 return {rollout_id:match?(match[2]??match[1]):null,filename_thread_id:match?.[1]??null,history_base:meta.history_base??null};
}
export function describeLineage(candidates,truncated=false) {
 const groups=[];
 for(const session of new Set(candidates.filter(c=>c.harness==='codex').map(c=>c.session))) {
  const nodes=candidates.filter(c=>c.harness==='codex'&&c.session===session);
  if(nodes.length===1&&!nodes[0].history_base)continue;
  const warnings=[],edges=[],parents=new Map(),referenced=new Set();let invalid=false,incomplete=truncated;
  const byId=new Map();
  for(const n of nodes){
   if(!n.rollout_id){incomplete=true;warnings.push({code:'UNKNOWN_ROLLOUT_ID',path:n.path});continue;}
   if(n.filename_thread_id!==n.session){invalid=true;warnings.push({code:'FILENAME_THREAD_MISMATCH',path:n.path});}
   const same=byId.get(n.rollout_id)??[];same.push(n);byId.set(n.rollout_id,same);
  }
  for(const [id,ns] of byId)if(ns.length>1){incomplete=true;warnings.push({code:'DUPLICATE_ROLLOUT_ID',rollout_id:id,paths:ns.map(n=>n.path)});}
  for(const n of nodes){
   const b=n.history_base;if(b===null)continue;
   if(typeof b!=='object'||typeof b.thread_id!=='string'||!Number.isSafeInteger(b.end_ordinal_exclusive)||b.end_ordinal_exclusive<0||!Number.isSafeInteger(b.end_byte_offset)||b.end_byte_offset<0){
    invalid=true;warnings.push({code:'INVALID_HISTORY_BASE',path:n.path});continue;
   }
   const matches=byId.get(b.thread_id)??[];
   const edge={child_path:n.path,parent_rollout_id:b.thread_id,parent_paths:matches.map(n=>n.path),end_ordinal_exclusive:b.end_ordinal_exclusive,end_byte_offset:b.end_byte_offset,boundary_validation:'not_performed',status:matches.length===1?'resolved':matches.length?'ambiguous_parent':'parent_outside_candidates'};
   edges.push(edge);
   if(matches.length===1){parents.set(n.path,matches[0].path);referenced.add(matches[0].path);}else incomplete=true;
  }
  for(const n of nodes){const seen=new Set();let p=n.path;while(p!==undefined){if(seen.has(p)){invalid=true;warnings.push({code:'CYCLE',path:n.path});break;}seen.add(p);p=parents.get(p);}}
  const heads=nodes.filter(n=>!referenced.has(n.path)).map(n=>n.path);
  const status=invalid?'invalid':incomplete?'incomplete':edges.length===nodes.length-1&&heads.length===1?'linear':edges.length?'branched':'unlinked';
  groups.push({session,status,candidate_heads:heads,active_head_verified:false,edges,warnings});
 }
 return {scope:'returned_candidates_only',candidate_list_complete:!truncated,groups};
}
function searchResult(candidates,truncated) {
 const lineage=describeLineage(candidates,truncated);
 return {candidates,truncated,...(lineage.groups.length?{lineage}: {})};
}
function identity(s) {return {session:s.session,harness:s.harness,path:s.file,snapshot:{bytes:s.size,sha256:s.source_sha256,fingerprint:s.hash,fingerprint_algorithm:'sha256-chunks-v1',generation:s.generation},validation:s.validation,view:s.view};}
function normalizeDir(dir,cache) {
 if(cache?.has(dir))return cache.get(dir);
 const resolved=path.resolve(dir);
 let norm=resolved;
 try{norm=fs.realpathSync(resolved);}catch{}
 cache?.set(dir,norm);
 return norm;
}
function withinDir(candidate,root,cache) {
 if(typeof candidate!=='string'||!path.isAbsolute(candidate))return false;
 const rel=path.relative(root,normalizeDir(candidate,cache));
 return rel===''||(!rel.startsWith('..')&&!path.isAbsolute(rel));
}
const UUID=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID_PREFIX=/^[0-9a-f-]{8,36}$/i;
const NATIVE_ID=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/;
const FIND_LIMIT=50;
function relationFields(s,agy) {
 const rel=s.harness==='agy'?agy?.get(s.session):s.relations;
 return {is_subagent:rel?.is_subagent??null,parent_session:rel?.parent_session??null};
}
function describeCandidate(s,agy,extra={}) {
 return {session:s.session,harness:s.harness,path:s.file,cwd:s.cwd,title:s.title,...relationFields(s,agy),...extra};
}
export async function find(query='',h=homes,opt={},forSnapshot=false) {
 const hasCwd=opt?.cwd!==undefined;
 if(hasCwd&&(typeof opt.cwd!=='string'||!opt.cwd.trim()||opt.cwd.includes('\0')))fail('ARGUMENT','--cwd requires a valid directory path.');
 const normCache=hasCwd?new Map():null;
 const cwdFilter=hasCwd?normalizeDir(opt.cwd.trim(),normCache):null;
 const rawQuery=typeof query==='string'?query:'';
 const possibleFile=rawQuery.includes(path.sep)||fileKind(rawQuery);
 if(possibleFile&&fs.existsSync(rawQuery)&&fs.statSync(rawQuery,{throwIfNoEntry:false})?.isFile()){
  const s=await cachedHeader(approved(rawQuery,h),h,undefined,true);
  if(hasCwd&&!withinDir(s.cwd,cwdFilter,normCache))return searchResult([],false);
  const extra=s.harness==='codex'?rolloutMeta(s.file,s.header):s.harness==='agy'?{surface:s.header.surface}:s.harness==='kimi'?{agent_id:s.header.agent_id}:{};
  const agy=s.harness==='agy'?agyRelationships(h.agy,opt.agySummaries):null;
  return searchResult([describeCandidate(s,agy,extra)],false);
 }
 let harness;
 query=rawQuery;
 if(query.startsWith('codex://threads/')){
  harness='codex';
  try {query=decodeURIComponent(new URL(query).pathname).replace(/^\//,'');}
  catch {fail('INVALID_LINK','Invalid Codex thread link.');}
 }
 else if(query.startsWith('conversation://')){
  harness='agy';
  query=query.slice('conversation://'.length).split(/[?#]/,1)[0].replace(/^\/+/,'');
 }
 else if(query.startsWith('codex:')){harness='codex';query=query.slice(6);}
 else if(query.startsWith('dsh:')){harness='dsh';query=query.slice(4);}
 else if(query.startsWith('kimi:')){harness='kimi';query=query.slice(5);}
 else if(query.startsWith('agy:')){harness='agy';query=query.slice(4);}
 else if(query.startsWith('dsh-session-')){harness='dsh';query=query.slice(12);}
 query=query.replace(/^session-/,'').replace(/\/$/,'').trim();
 if(!query&&!hasCwd)fail('EMPTY_QUERY','Provide an ID, prefix or title.');
 if(rawQuery.trim()&&!query)fail('EMPTY_QUERY','Provide an ID, prefix or title.');
 const hasQuery=Boolean(query);
 const isId=ID_PREFIX.test(query);
 const exactId=UUID.test(query);
 const lowerQuery=query.toLowerCase();
 // Qualified native IDs outside the UUID format coexist with qualified title searches.
 const opaqueId=!isId&&harness&&harness!=='kimi'&&NATIVE_ID.test(query)?query:null;
 const candidates=[],exactCandidates=[];
 const mtimes=new Map();
 function add(candidate,exact=false) {
  if(!exact&&!opt.includeSubagents&&!forSnapshot&&candidate.is_subagent===true)return false;
  const pool=opaqueId&&exact?exactCandidates:candidates;
  if(hasCwd||pool.length<=FIND_LIMIT)pool.push(candidate);
  return !hasCwd&&pool.length>FIND_LIMIT&&(!opaqueId||exact);
 }
 const finish=pool=>{
  if(hasCwd)pool.sort((a,b)=>mtimes.get(b.path)-mtimes.get(a.path));
  return searchResult(pool.slice(0,FIND_LIMIT),pool.length>FIND_LIMIT);
 };
 async function candidateHeader(p) {
  if(!hasCwd)return cachedHeader(approved(p,h),h,undefined,forSnapshot);
  try {
   const file=approved(p,h),stat=fs.statSync(file,{bigint:true});
   const s=await cachedHeader(file,h,stat);
   mtimes.set(file,Number(stat.mtimeMs)+Number(stat.mtimeNs%1_000_000n)/1e6);
   return s;
  }catch{return null;}
 }
 for(const kind of harness?[harness]:['codex','dsh','kimi','agy']) {
  if(!h[kind])continue;
  if(kind==='agy'){
   if(hasCwd)continue;
   const seenDirs=new Set();
   let relationships;
   for(const root of rootsFor(h,'agy')) {
    if(!fs.existsSync(root))continue;
    let entries;try{entries=fs.readdirSync(root,{withFileTypes:true});}catch{continue;}
    for(const entry of entries) {
     if(!entry.isDirectory())continue;
     const convDir=path.join(root,entry.name);
     let realDir;try{realDir=fs.realpathSync(convDir);}catch{continue;}
     if(seenDirs.has(realDir))continue;seenDirs.add(realDir);
     const logsDir=path.join(convDir,'.system_generated','logs');
     const fullFile=path.join(logsDir,'transcript_full.jsonl');
     const compactFile=path.join(logsDir,'transcript.jsonl');
     const p=fs.existsSync(fullFile)?fullFile:fs.existsSync(compactFile)?compactFile:null;
     if(!p)continue;
     const entryId=entry.name.toLowerCase();
     const exact=(exactId&&entryId===lowerQuery)||opaqueId===entry.name;
     if(isId&&!(exactId?exact:entryId.startsWith(lowerQuery)))continue;
     const s=await candidateHeader(p);
     if(!isId&&!exact&&!(s.title??'').toLowerCase().includes(lowerQuery))continue;
     relationships??=agyRelationships(h.agy,!forSnapshot&&opt.agySummaries!==false);
     if(add(describeCandidate(s,relationships,{surface:s.header.surface}),exact))return finish(exactCandidates.length?exactCandidates:candidates);
    }
   }
   continue;
  }
  if(kind==='kimi'){
   const match=query.match(/^(?:session_)?([0-9a-f-]{8,36})(?:\/([-A-Za-z0-9_]+))?$/i)
    ??query.match(/^session_([-A-Za-z0-9_]+)(?:\/([-A-Za-z0-9_]+))?$/);
   const fullSession=match&&(UUID.test(match[1])||!ID_PREFIX.test(match[1]));
   const pool=files(path.join(h.kimi,'sessions')).filter(p=>fileKind(p)==='kimi');
   for(const p of pool) {
    const agent=path.basename(path.dirname(p)),session=path.basename(kimiSessionDir(p));
    if(match){
     const wanted='session_'+match[1].toLowerCase();
     if(fullSession?session.toLowerCase()!==wanted:!session.toLowerCase().startsWith(wanted))continue;
     const wantedAgent=match[2]??(fullSession?'main':null);
     if(wantedAgent&&agent!==wantedAgent)continue;
    }
    if(agent!=='main'&&!opt.includeSubagents&&!(match?.[2]&&(fullSession||forSnapshot)))continue;
    const s=await candidateHeader(p);
    if(!s||(hasCwd&&!withinDir(s.cwd,cwdFilter,normCache)))continue;
    if(hasQuery&&!match&&!(s.title??'').toLowerCase().includes(lowerQuery))continue;
    if(add(describeCandidate(s,null,{agent_id:s.header.agent_id}),fullSession))return finish(candidates);
   }
   continue;
  }
  const ids=isId?[lowerQuery]:[];const titles=new Map();const projCwds=new Map();
  if(kind==='codex'&&(!isId||hasCwd)) {
   const p=path.join(h.codex,'session_index.jsonl');
   if(fs.existsSync(p)){
    try{
     for(const r of jsonRows(fs.readFileSync(p))){
      if(typeof r.thread_name==='string')titles.set(r.id,r.thread_name);
      if(hasQuery&&!isId&&typeof r.id==='string'&&String(r.thread_name??'').toLowerCase().includes(lowerQuery))ids.push(r.id.toLowerCase());
     }
    }catch(e){if(!hasCwd)throw e;}
   }
  }
  if(kind==='dsh'&&(!isId||hasCwd)) {
   for(const p of files(path.join(h.dsh,'storages/session_projcache/sessions')).filter(p=>p.endsWith('.json'))) {
    let r;
    if(hasCwd){try{r=JSON.parse(fs.readFileSync(p,'utf8')).record;}catch{continue;}}
    else r=JSON.parse(fs.readFileSync(p,'utf8')).record;
    const id=path.basename(p,'.json');
    const bare=id.replace(/^session-/,'');
    const title=r?.rows?.title?.val;
    if(typeof title==='string'){titles.set(id,title);titles.set(bare,title);}
    const recCwd=r?.identity?.cwd;
    if(typeof recCwd==='string'){projCwds.set(id,recCwd);projCwds.set(bare,recCwd);}
    if(hasQuery&&!isId&&typeof title==='string'&&title.toLowerCase().includes(lowerQuery))ids.push(bare.toLowerCase());
   }
  }
  const pool=rootsFor(h,kind).flatMap(files).filter(p=>fileKind(p)===kind);
  for(const p of pool) {
   if(hasQuery){
    const name=(kind==='codex'?path.basename(p):path.basename(path.dirname(p))).toLowerCase();
    if(!ids.some(id=>name.includes(id))&&!(opaqueId&&name.includes(lowerQuery)))continue;
   }
   if(hasCwd&&kind==='dsh'){
    const dirId=path.basename(path.dirname(p));
    const knownCwd=projCwds.get(dirId)??projCwds.get(dirId.replace(/^session-/,''));
    if(typeof knownCwd==='string'&&!withinDir(knownCwd,cwdFilter,normCache))continue;
   }
   const s=await candidateHeader(p);
   if(!s||(hasCwd&&!withinDir(s.cwd,cwdFilter,normCache)))continue;
   const native=kind==='dsh'?canonicalId(s.session):s.session;
   const lowerId=native.toLowerCase();
   const exact=(exactId&&lowerId===lowerQuery)||opaqueId===native;
   if(hasQuery&&!exact&&(exactId||!ids.some(id=>lowerId.startsWith(canonicalId(id)))))continue;
   const title=titles.get(s.session)??titles.get(native)??s.title;
   const rollout=kind==='codex'?rolloutMeta(p,s.header):{};
   if(add(describeCandidate(s,null,{title,...rollout}),exact))return finish(exactCandidates.length?exactCandidates:candidates);
  }
 }
 return finish(exactCandidates.length?exactCandidates:candidates);
}
async function open(target,view,h,verify=false) {
 if(!target)fail('MISSING_TARGET','Provide a session or --cursor.');
 if(fs.existsSync(target))return snapshot(target,view,h,null,verify?'verify':false);
 const result=await find(target,h,{},true);
 if(!result.candidates.length)fail('NOT_FOUND','No matching session. Try an ID or exact path.',result);
 if(result.candidates.length!==1 || result.truncated)fail('AMBIGUOUS_SESSION','Select an exact file path; candidate heads describe stored references, not the verified active branch. No history is stitched.',result);
 return snapshot(result.candidates[0].path,view,h,null,verify?'verify':false);
}
const quote=s=>"'"+String(s).replaceAll("'","'\\''")+"'";
async function family(s,h,withSnapshots=false) {
 const byId=new Map(),diagnostics=[],nodes=[],snapshots=[s];
 const key=id=>canonicalId(id);
 const searchRoots=s.harness==='kimi'?[kimiSessionDir(s.file)]:s.harness==='agy'?[path.dirname(s.file)]:rootsFor(h,s.harness);
 for(const file of searchRoots.flatMap(files)){
  if(fileKind(file)!==s.harness||(s.harness==='kimi'&&kimiSessionDir(file)!==kimiSessionDir(s.file)))continue;
  try {const n=await cachedHeader(approved(file,h),h,undefined,true);if(n.harness!==s.harness)continue;const group=byId.get(key(n.session))??[];group.push(n);byId.set(key(n.session),group);}catch(e){diagnostics.push({kind:'warning',code:e.code??'UNREADABLE_HEADER',path:file});}
 }
 const pending=[{session:s.session,parent:null,root:true}],seen=new Set();
 while(pending.length){
  const request=pending.shift(),id=key(request.session);
  if(seen.has(id)){diagnostics.push({kind:'warning',code:'REPEATED_RELATION',session:request.session});continue;}seen.add(id);
  const choices=request.root?[s]:(byId.get(id)??[]);
  if(choices.length!==1){diagnostics.push({kind:'warning',code:choices.length?'AMBIGUOUS_CHILD':'CHILD_NOT_FOUND',session:request.session,parent:request.parent});continue;}
  const n=choices[0];
  if(n.relations.parent_conflict){diagnostics.push({kind:'warning',code:'PARENT_CONFLICT',session:n.session});if(!request.root)continue;}
  if(!request.root&&n.relations.parent&&key(n.relations.parent)!==key(request.parent)){diagnostics.push({kind:'warning',code:'PARENT_CONFLICT',session:n.session});continue;}
  const activity=request.activity??s.analytics.activity[id]??{};
  nodes.push({kind:'agent',session:n.session,parent:n.relations.parent??request.parent,agent_path:n.relations.agent_path??activity.agent_path??null,name:n.relations.name??activity.name??null,model:activity.model??null,last_observed_activity:activity.last_observed_activity??null,path:n.file,read_command:`${SLICE_COMMAND} info ${quote(n.file)}`});
  let current=request.root?s:peekSnapshot(n.file,h);
  if(!withSnapshots&&!request.root&&(!current||!current.cache_current))diagnostics.push({kind:'warning',code:current?'CHILD_CATALOG_STALE':'CHILD_CATALOG_NOT_INDEXED',session:n.session});
  if(withSnapshots&&!request.root){try{current=await snapshot(n.file,'text',h);snapshots.push(current);}catch(e){diagnostics.push({kind:'warning',code:e.code??'READ_FAILED',session:n.session});}}
  const children=new Map();
  for(const [child,choices]of byId)if(choices.some(x=>x.relations.parent&&key(x.relations.parent)===id))children.set(child,choices[0].session);
  for(const child of n.relations.declared_children??[])children.set(key(child),child);
  for(const c of Object.values(current?.analytics.children??{}))children.set(key(c.session),c.session);
  for(const session of children.values())pending.push({session,parent:n.session,activity:current?.analytics.activity?.[key(session)]});
 }
 return {nodes,snapshots,diagnostics};
}
async function inspectSession(action,s,opt,h,budget) {
 const f=action==='agents'||opt.includeChildren?await family(s,h,!!opt.includeChildren):{nodes:[],snapshots:[s],diagnostics:[]};
 const diagnostics=[...f.diagnostics],base={...identity(s),coverage:{scope:opt.includeChildren?'selected_files_in_subtree':'selected_file',sessions:f.snapshots.length,complete:true,full_history:false}};
 let items;
 if(action==='agents'){
  base.coverage.scope='local_headers_and_available_cached_catalogs';base.coverage.sessions=f.nodes.length;items=f.nodes;
 }else{
  const totals={calls:0,results:0,paired:0,unpaired:0,ambiguous:0,orphan_results:0},tools=new Map(),operations=new Map(),media={images:0,media_bytes:0,opaque_blocks:0};
  function merge(map,entry){const old=map.get(entry.name);if(!old){map.set(entry.name,{...entry});return;}for(const [k,v]of Object.entries(entry))if(typeof v==='number')old[k]+=v;}
  for(const x of f.snapshots){
   const summary=x.summary;for(const k of Object.keys(totals))totals[k]+=summary[k];for(const k of Object.keys(media))media[k]+=summary.media[k];
   for(const entry of summary.tools)merge(tools,entry);for(const entry of summary.operations)merge(operations,entry);
   if(x.header.history_base||x.relations.seeded)diagnostics.push({kind:'warning',code:'HISTORY_NOT_ASSEMBLED',session:x.session});
   for(const [type,count]of Object.entries(summary.unmapped_response_types))diagnostics.push({kind:'warning',code:'UNMAPPED_RECORD_TYPE',session:x.session,type,count});
  }
  base.totals=totals;base.media=media;base.counting='Model calls and recorded operations are separate; never add the two totals. Unpaired is not failed. Durations cover only recorded execution time.';
  items=[...Array.from(tools.values()).sort((a,b)=>b.calls-a.calls).map(t=>{let owner,call;for(const x of f.snapshots){call=x.analytics.calls.find(c=>c.name===t.name);if(call){owner=x;break;}}return {kind:'tool',...t,...(call?.id?{example_command:`${SLICE_COMMAND} read ${quote(owner.file)} --view tools --call-id ${quote(call.id)}`}:{})};}),...Array.from(operations.values()).sort((a,b)=>b.count-a.count).map(o=>({kind:'operation',...o}))];
 }
 base.coverage.diagnostics=diagnostics.length;base.coverage.complete=diagnostics.length===0;
 return {report_base:base,report_items:[...items,...diagnostics]};
}
function reportPage(action,report,s,opt,scope,store,budget,start=0) {
 const items=[];let used=0,pos=start;
 while(pos<report.report_items.length&&items.length<30){const row=report.report_items[pos],size=JSON.stringify(row).length;
  if(used+size>budget){if(!items.length)fail('BUDGET_TOO_SMALL','One summary row exceeds the budget; retry with a larger --budget-chars.',{minimum_chars:size});break;}items.push(row);used+=size;pos++;}
 const save=p=>store.put({file:s.file,size:s.size,hash:s.hash,generation:s.generation,view:s.view,op:action,pos:p,offset:0,end:report.report_items.length,report});
 const command=token=>`${SLICE_COMMAND} ${action} --scope ${scope} --cursor ${token} --budget-chars ${budget}${opt.format?' --format '+opt.format:''}`;
 const replay=save(start),next=pos<report.report_items.length?save(pos):null;
 return {...report.report_base,items,summary_chars:used,scope,has_more:!!next,replay_cursor:replay,replay_command:command(replay),next_cursor:next,next_command:next?command(next):null};
}
export async function execute(action,target,opt={},h=homes) {
 if(opt.format!==undefined&&!FORMATS.includes(opt.format))fail('ARGUMENT',`format must be ${FORMATS.join(', ')}.`);
 if(opt.last!==undefined) {
  if(action!=='read' || !Number.isSafeInteger(opt.last) || opt.last<1)fail('INVALID_POSITION','--last requires read and a positive integer.');
  if(opt.cursor || ['seq','line','index'].some(k=>opt[k]!==undefined))fail('CURSOR_CONFLICT','--last cannot be combined with a cursor or another position selector.');
 }
 const selectors=['seq','line','index'].filter(k=>opt[k]!==undefined);
 if(selectors.length && !['read','around'].includes(action))fail('INVALID_POSITION','Position selectors are supported only by read and around.');
 if(selectors.length>1 || selectors.some(k=>!Number.isSafeInteger(opt[k]) || opt[k]<(k==='line'?1:0)))fail('INVALID_POSITION','Choose one nonnegative integer selector; source lines start at 1.');
 if((selectors.length || opt.before!==undefined || opt.after!==undefined) && opt.cursor)fail('CURSOR_CONFLICT','Cursor already fixes the position and window.');
 if(action!=='around' && (opt.before!==undefined || opt.after!==undefined))fail('INVALID_RANGE','before/after are supported only by around.');
 if(opt.cwd!==undefined&&action!=='find')fail('ARGUMENT','--cwd is only supported by find.');
 if(opt.includeSubagents&&action!=='find')fail('ARGUMENT','--include-subagents is only supported by find.');
 if(action==='find'){if(!target&&opt.cwd===undefined)fail('MISSING_TARGET','Provide an ID, title query, or --cwd.');return find(target??'',h,opt);}
 const budget=opt.budget??5000;
 if(!Number.isSafeInteger(budget)||budget<256||budget>64000)fail('INVALID_BUDGET','budget-chars must be 256..64000 (text characters, excluding JSON metadata).');
 const scope=resolveScope(opt.scope,opt.env??process.env);
 if(!h.state)fail('INVALID_CONFIG','Configure a local state directory.');
 const store=cursorStore(scope,h.state);
 const cursor=(s,op,pos=0,offset=0,end=s.messages.length,query,window=false)=>store.put({file:s.file,size:s.size,hash:s.hash,generation:s.generation,view:s.view,op,pos,offset,end,query,window,call_id:s.call_id});
 const command=(op,token)=>token?`${SLICE_COMMAND} ${op} --scope ${scope} --cursor ${token} --budget-chars ${budget}${opt.format?' --format '+opt.format:''}`:null;
 const continuation=(op,token)=>({scope,next_cursor:token,next_command:command(op,token)});
 const c=opt.cursor?store.get(opt.cursor):null;
 if(c && target)fail('CURSOR_CONFLICT','Use either a target or a cursor, not both.');
 if(c && opt.view && c.view!==opt.view)fail('CURSOR_CONFLICT','Cursor fixes the view.');
 if(c&&['stats','agents'].includes(c.op)){
  if(action!==c.op||opt.includeChildren||opt.callId)fail('CURSOR_CONFLICT','Use the returned summary continuation command.');
  return reportPage(action,c.report,{file:c.file,size:c.size,hash:c.hash,generation:c.generation,view:c.view},opt,scope,store,budget,c.pos);
 }
 if(c&&['stats','agents'].includes(action))fail('CURSOR_CONFLICT','A reading cursor cannot continue a summary.');
 if(action==='updates' && (!c || c.op!=='updates'))fail('CURSOR_CONFLICT','updates requires an update_cursor returned after reaching the snapshot end.');
 if(c?.op==='updates' && !['updates','verify'].includes(action))fail('CURSOR_CONFLICT','Use updates for an update bookmark.');
 if(opt.includeChildren && action!=='stats')fail('ARGUMENT','--include-children is only supported by stats.');
 if(opt.callId && (action!=='read'||opt.cursor||opt.last!==undefined||selectors.length||opt.view&&opt.view!=='tools'))fail('ARGUMENT','--call-id requires read SESSION --view tools without another selector.');
 const s=c?await snapshot(c.file,c.view,h,c,action):await open(target,opt.callId?'tools':opt.view??'text',h,action==='verify');
 const callId=c?.call_id??opt.callId;
 if(callId){s.call_id=callId;s.messages=s.messages.filter(m=>m.call_id===callId);if(!s.messages.length)fail('NOT_IN_VIEW','No tool records with this call ID.');}
 if(action==='verify')return {...identity(s),...verifySnapshot(s)};
 if(action==='stats'||action==='agents')return reportPage(action,await inspectSession(action,s,opt,h,budget),s,opt,scope,store,budget);
 const m=s.messages;
 let pos=c?.pos??0,offset=c?.offset??0,end=action==='updates'?m.length:(c?.end??m.length);
 if(opt.last!==undefined)pos=Math.max(0,m.length-opt.last);
 const window=action==='around'||c?.window===true;
 if(pos>end || end>m.length || (pos<end && offset>m[pos].textLength))fail('INVALID_CURSOR','Cursor position is outside this snapshot.');
 if(action==='info') {
  // Old reading generations remain valid. Read a current header only to supply its new projection.
  if(!c&&s.harness!=='agy'&&!Object.hasOwn(s.relations??{},'is_subagent'))
   s.relations=(await cachedHeader(s.file,h,undefined,true)).relations;
  const agy=s.harness==='agy'?agyRelationships(h.agy,opt.agySummaries):null;
  let title=s.title??null;const warnings=[];
  if(title===null && s.harness==='codex') {
   try {const index=path.join(h.codex,'session_index.jsonl');if(fs.existsSync(index))title=jsonRows(fs.readFileSync(index)).filter(r=>r.id===s.session).at(-1)?.thread_name??null;}
   catch {warnings.push('Title index unreadable; transcript snapshot is valid.');}
  }
  const start=cursor(s,'read');
  return {...identity(s),...relationFields(s,agy),implementation:implementationInfo(),scope,title,warnings,...(s.rollout?{...s.rollout,history_read_scope:'selected_file_only'}:{}),...(s.harness==='kimi'?{root_session:s.header.root_session,agent_id:s.header.agent_id,history_read_scope:'selected_agent_file_only'}:{}),cwd:s.cwd,first_time:s.first_time??null,last_time:s.last_time??null,events:s.events,messages:m.length,
  view_last_line:m.at(-1)?.line??null,view_last_time:m.at(-1)?.timestamp??null,
  view_counts:Object.fromEntries(TRANSCRIPT_VIEWS.map(view=>[view,s.views[view].length])),
  supported_views:VIEWS,start_cursor:start,start_command:command('read',start)};
 }
 let at;
 if(selectors.length) {
  at=m.findIndex(x=>x[selectors[0]]===opt[selectors[0]]);
  if(at<0)fail('NOT_IN_VIEW','No message at this source position in the selected view.');
  if(action==='read')pos=at;
 }
 if(action==='around') {
  if(c)fail('CURSOR_CONFLICT','Use read to continue an around page.');
  if(selectors.length!==1)fail('INVALID_POSITION','Choose exactly one of --seq, --line, --index.');
  const before=opt.before??2,after=opt.after??3;
  if(![before,after].every(x=>Number.isSafeInteger(x)&&x>=0&&x<=100))fail('INVALID_RANGE','before/after must be 0..100.');
  pos=Math.max(0,at-before);end=Math.min(m.length,at+after+1);
 }
 if(action==='search') {
  if(c && c.op!=='search')fail('CURSOR_CONFLICT','This is not a search cursor.');
  const query=c?.query??opt.query;
  if(typeof query!=='string'||!query.trim()||query.length>1000)fail('INVALID_QUERY','Provide a nonempty query up to 1000 characters.');
  if(c && opt.query && opt.query!==query)fail('CURSOR_CONFLICT','Search cursor fixes query.');
  const replay=cursor(s,'search',pos,0,end,query);
  const matches=[];let used=0;
  for(;pos<end && matches.length<30;pos++) {
   const content=m[pos].text,at=content.toLowerCase().indexOf(query.toLowerCase());if(at<0)continue;
   const start=Math.max(0,at-80),excerpt=content.slice(start,start+Math.min(320,budget-used));
   if(!excerpt.length)break;
   const entry=Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(m[pos])).filter(([k,d])=>k!=='text'&&d.enumerable).map(([k,d])=>[k,d.value]));matches.push({...entry,text:excerpt,match_offset:at,excerpt_offset:start});used+=excerpt.length;
   if(used>=budget){pos++;break;}
  }
  return {...identity(s),replay_cursor:replay,replay_command:command('search',replay),query,matches,has_more:pos<end,...continuation('search',pos<end?cursor(s,'search',pos,0,end,query):null)};
 }
 if(!['read','around','updates'].includes(action))fail('INVALID_ACTION','Unknown action.');
 if(c && !['read','updates'].includes(c.op))fail('CURSOR_CONFLICT','Use search to continue this cursor.');
 const replay=cursor(s,'read',pos,offset,end,undefined,window);
 const messages=[];let used=0;
 while(pos<end && used<budget && (s.view==='outline'||messages.length<50)) {
  const item=m[pos],remaining=budget-used;
  if(s.view==='outline'&&item.textLength>remaining)break;
  let cut=Math.min(item.textLength,offset+remaining),part=item.sliceText(offset,cut);
  // Never split UTF-16 surrogate pairs across JSON pages.
  if(cut<item.textLength && /[\uD800-\uDBFF]/.test(part.at(-1))){cut--;part=part.slice(0,-1);}
  if(cut===offset)break;
  const entry=Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(item)).filter(([k,d])=>k!=='text'&&d.enumerable).map(([k,d])=>[k,d.value]));messages.push({...entry,text:part,offset,continued:offset>0,has_more_in_message:cut<item.textLength});
  used+=cut-offset;offset=cut;
  if(offset===item.textLength){pos++;offset=0;}
 }
 const update=!window && pos===m.length?cursor(s,'updates',pos,0,pos):null;
 return {...identity(s),replay_cursor:replay,replay_command:command('read',replay),messages,text_chars:used,has_more:pos<end,...continuation('read',pos<end?cursor(s,'read',pos,offset,end,undefined,window):null),update_cursor:update,update_command:command('updates',update),...(action==='updates'?{appended_events:s.appended_events}:{})};
}
export function formatResult(result,format='compact') {
 if(!['compact','full','json'].includes(format))fail('ARGUMENT','JSON format must be json, compact or full.');
 if(format!=='compact' || !(Array.isArray(result.messages)||Array.isArray(result.matches)))return result;
 const {path:sourcePath,snapshot:pin,...out}=result;
 // Full provenance stays available with --format full; message positions remain in both formats.
 for(const key of ['messages','matches'])if(Array.isArray(out[key]))out[key]=out[key].map(item=>{
  const {attribution,kind,continued,has_more_in_message,...entry}=item;
  if(attribution)out.user_role_note=attribution;
  if(kind!=='message')entry.kind=kind;
  if(continued)entry.continued=true;
  if(has_more_in_message)entry.has_more_in_message=true;
  return entry;
 });
 return out;
}
export function errorFormat(argv) {
 const format=argv.lastIndexOf('--format'),json=argv.lastIndexOf('--json');
 return json>format?'json':format<0?'text':argv[format+1];
}
export async function cli(argv,h=homes,env=process.env) {
 argv=[...argv];
 const action=argv.shift();
 const commands=['find','info','read','search','around','updates','stats','agents','verify'];
 if(action==='--version'){if(argv.length)fail('ARGUMENT','--version takes no arguments.');return JSON.stringify(implementationInfo());}
 if(action==='--help'||action==='-h'||(commands.includes(action)&&argv.length===1&&['--help','-h'].includes(argv[0])))return 'session-view --version | find [QUERY] [--cwd DIR] [--include-subagents] | info SESSION | stats SESSION [--include-children] | agents SESSION | verify SESSION (or --cursor TOKEN) | read SESSION [--call-id ID] [--last N] [--budget-chars 5000] | read --cursor TOKEN | search SESSION QUERY | search --cursor TOKEN | updates --cursor UPDATE_TOKEN | around SESSION --seq N [--before 2 --after 3]\nTargets: codex:ID, dsh:ID, kimi:ID, kimi:session_ID/agent-ID, agy:ID, conversation://ID, title or exact file. Discovery hides confirmed subagents; full IDs and exact files remain accessible. read/around: choose --index N (view index), --line N (source line), or --seq N (DSH); --view '+VIEWS.join('|')+'; --scope codex:ID|dsh:ID|kimi:ID|agy:ID|manual:NAME (Codex/DSH/AGY IDs auto-detected; otherwise manual:terminal).\nUse read SESSION --view outline for message previews and Codex compaction locations.\n--format text|json|compact|full: text is the default reading format; json is complete machine-readable JSON; compact/full retain legacy JSON. --json is short for --format json. --version always returns JSON. Replay is at the top; Next/Updates follow the complete page. Text budgets exclude headers and commands.';
 const opt={};const args=[];
 const names={'--call-id':'callId','--last':'last','--format':'format','--scope':'scope','--cursor':'cursor','--view':'view','--budget-chars':'budget','--seq':'seq','--line':'line','--index':'index','--before':'before','--after':'after','--cwd':'cwd'};
 while(argv.length){const a=argv.shift();if(a==='--json'){opt.format='json';}else if(a==='--include-children'){opt.includeChildren=true;}else if(a==='--include-subagents'){opt.includeSubagents=true;}else if(a in names){if(!argv.length)fail('ARGUMENT','Missing option value.');const k=names[a];opt[k]=['cursor','view','scope','format','callId','cwd'].includes(k)?argv.shift():Number(argv.shift());}else if(a.startsWith('--'))fail('ARGUMENT','Unknown option.');else args.push(a);}
 if(action==='search'){if(opt.cursor){if(args.length)fail('ARGUMENT','Search cursor already includes the query.');}else opt.query=args.pop();}
 if(args.length>1)fail('ARGUMENT','Too many targets.');
 if(!commands.includes(action))fail('USAGE','session-view find|info|read|search|around|stats|agents|verify SESSION; read/search --cursor TOKEN; --view '+VIEWS.join('|')+' --budget-chars 5000');
 if(opt.format!==undefined&&!FORMATS.includes(opt.format))fail('ARGUMENT',`format must be ${FORMATS.join(', ')}.`);
 opt.format??='text';opt.env=env;opt.agySummaries=env.SESSION_VIEW_AGY_SUMMARIES!=='0';
 if(opt.scope===undefined&&!env.CODEX_THREAD_ID&&!env.DSH_SESSION_ID&&!env.ANTIGRAVITY_CONVERSATION_ID)opt.scope='manual:terminal';
 const result=await execute(action,args[0],opt,h);
 return opt.format==='text'?renderText(result,action,opt):JSON.stringify(formatResult(result,opt.format),null,opt.format==='full'?2:undefined);
}
if(process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
 try{console.log(await cli(process.argv.slice(2)));}catch(e){const format=errorFormat(process.argv.slice(2));console.error(renderError(e instanceof ViewError || e instanceof CursorError?{error:e.code,message:e.message,...e.details}:{error:'READ_FAILED',message:'Unreadable file, invalid index or unsupported record structure; no partial page emitted.'},format));process.exitCode=1;}
}
