/** Antigravity (Desktop and CLI) transcripts live under brain/<id>/.system_generated/logs/. */
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {fail} from './session_stream.mjs';

const AGY_FILES=new Set(['transcript_full.jsonl','transcript.jsonl']);
const ID_RE=/^[A-Za-z0-9_-]{8,64}$/;
const UNKNOWN=Object.freeze({is_subagent:null,parent_session:null});
const ROOT=Object.freeze({is_subagent:false,parent_session:null});

function summaryStamp(file,realFile) {
 if(fs.realpathSync(file)!==realFile)return null;
 const stat=fs.statSync(realFile,{bigint:true});
 if(!stat.isFile())return null;
 const dirs=new Set([path.dirname(file),path.dirname(realFile)]);
 // Directory timestamps detect sidecars that appeared and disappeared during the read.
 const stats=[stat,...Array.from(dirs,dir=>fs.statSync(dir,{bigint:true}))];
 for(const name of new Set([file,realFile])){
  for(const suffix of ['-wal','-shm','-journal']){
   if(fs.lstatSync(name+suffix,{throwIfNoEntry:false}))return null;
  }
 }
 return stats.map(({dev,ino,size,mtimeNs,ctimeNs})=>[dev,ino,size,mtimeNs,ctimeNs].join(':')).join('/');
}

function summaryRows(file,home,DatabaseSync) {
 try{
  const realFile=fs.realpathSync(file);
  const relative=path.relative(home,realFile);
  if(!relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))return [];
  const before=summaryStamp(file,realFile);
  if(!before)return [];
  const uri=pathToFileURL(realFile);
  // Pass a URI string so SQLite receives the query. Immutable opening avoids
  // creating sidecars even if the writer starts after the filesystem check.
  uri.searchParams.set('immutable','1');
  const db=new DatabaseSync(uri.href,{readOnly:true});
  let rows;
  try{
   const query=db.prepare(`
    SELECT conversation_id, parent_conversation_id, nesting_depth
    FROM main.conversation_summaries
    WHERE EXISTS (
     SELECT 1 FROM pragma_table_list
     WHERE schema='main' AND name='conversation_summaries' AND type='table'
    )
   `);
   query.setReadBigInts(true);
   rows=query.all();
  }finally{db.close();}
  return summaryStamp(file,realFile)===before?rows:[];
 }catch{return [];}
}

function addSummary(summaries,row,source) {
 const {conversation_id:id,parent_conversation_id:rawParent,nesting_depth:depth}=row;
 if(typeof id!=='string'||!ID_RE.test(id))return;
 const parent=rawParent===''?null:rawParent;
 const valid=typeof depth==='bigint'&&depth>=0n
  &&(depth===0n?parent===null:typeof parent==='string'&&ID_RE.test(parent));
 const previous=summaries.get(id);
 if(!valid||previous===null||(previous&&(previous.parent!==parent||previous.depth!==depth))){
  summaries.set(id,null);
 }else if(previous){
  previous.sources.add(source);
 }else{
  summaries.set(id,{parent,depth,sources:new Set([source])});
 }
}

export function agyRelationships(home,enabled=true) {
 const relationships=new Map();
 if(!enabled||!home)return relationships;
 const DatabaseSync=process.getBuiltinModule?.('node:sqlite')?.DatabaseSync;
 if(!DatabaseSync)return relationships;
 let realHome;
 try{realHome=fs.realpathSync(home);}catch{return relationships;}
 const summaries=new Map();
 for(const subdir of ['antigravity-cli','antigravity','']){
  const file=path.join(home,subdir,'conversation_summaries.db');
  for(const row of summaryRows(file,realHome,DatabaseSync))addSummary(summaries,row,file);
 }
 for(const id of summaries.keys()){
  const children=[];
  let current=id;
  // An exact depth decrement bounds the walk and prevents cycles.
  while(!relationships.has(current)){
   const summary=summaries.get(current);
   if(!summary||summary.parent===null){
    relationships.set(current,summary?ROOT:UNKNOWN);
    break;
   }
   const parent=summaries.get(summary.parent);
   if(!parent||parent.depth!==summary.depth-1n
      ||!Array.from(summary.sources).every(source=>parent.sources.has(source))){
    relationships.set(current,UNKNOWN);
    break;
   }
   children.push(current);
   current=summary.parent;
  }
  const valid=relationships.get(current).is_subagent!==null;
  for(const child of children){
   const relation=valid?{is_subagent:true,parent_session:`agy:${summaries.get(child).parent}`}:UNKNOWN;
   relationships.set(child,relation);
  }
 }
 return relationships;
}

export function isAgyTranscript(file) {
 const name=path.basename(file);
 if(!AGY_FILES.has(name))return false;
 const logs=path.dirname(file),sys=path.dirname(logs),conv=path.dirname(sys);
 return path.basename(logs)==='logs'&&path.basename(sys)==='.system_generated'&&ID_RE.test(path.basename(conv));
}

export function agyConversationId(file) {
 return path.basename(path.dirname(path.dirname(path.dirname(file))));
}

export function agyTitleFromContent(content) {
 if(typeof content!=='string'||!content.trim())return null;
 const match=content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
 const body=(match?match[1]:content).trim();
 const firstLine=body.split(/[\r\n\u2028\u2029]/,1)[0]?.trim()??'';
 if(!firstLine)return null;
 return firstLine.length>96?firstLine.slice(0,96)+'…':firstLine;
}

export function agyHeader(file,first) {
 if(!isAgyTranscript(file))fail('INVALID_HEADER','Antigravity transcript must be under brain/<id>/.system_generated/logs/transcript_full.jsonl or transcript.jsonl.');
 if(!first||typeof first!=='object'||typeof first.type!=='string'||typeof first.step_index!=='number')
  fail('INVALID_SNAPSHOT','Unsupported Antigravity transcript record; expected type and numeric step_index.');
 const id=agyConversationId(file);
 const brainDir=path.dirname(path.dirname(path.dirname(path.dirname(file))));
 const parentName=path.basename(path.dirname(brainDir));
 const surface=parentName==='antigravity-cli'?'cli':parentName==='antigravity'?'desktop':'agy';
 const title=first.type==='USER_INPUT'?agyTitleFromContent(first.content):null;
 return {id,version:'transcript-jsonl-v1',cwd:null,createdAt:first.created_at??null,title,surface,transcript_file:path.basename(file)};
}
