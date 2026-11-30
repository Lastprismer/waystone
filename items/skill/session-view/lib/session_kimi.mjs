/** Kimi Code 2.5.x wire files are agent-local; identity and parent links live in state.json. */
import fs from 'node:fs';
import path from 'node:path';
import {fail} from './session_stream.mjs';

export function kimiStateFile(file) {
 const agent=path.dirname(file),agents=path.dirname(agent),session=path.dirname(agents);
 if(path.basename(file)!=='wire.jsonl'||path.basename(agents)!=='agents'||!/^session_[A-Za-z0-9_-]+$/.test(path.basename(session))||!/^[-A-Za-z0-9_]+$/.test(path.basename(agent)))
  fail('INVALID_HEADER','Kimi wire file must be under session_<id>/agents/<agent-id>/wire.jsonl.');
 return path.join(session,'state.json');
}
export function kimiStateStamp(file) {
 const state=kimiStateFile(file);let s;
 try{s=fs.lstatSync(state,{bigint:true});}catch(e){if(e.code==='ENOENT')fail('INVALID_HEADER','Kimi session state.json is missing.',{state_file:state});throw e;}
 if(!s.isFile()||s.isSymbolicLink())fail('INVALID_HEADER','Kimi state.json must be a regular file.');
 if(s.size>BigInt(8*1024*1024))fail('INVALID_HEADER','Kimi state.json exceeds 8 MiB.');
 return {dev:String(s.dev),ino:String(s.ino),size:Number(s.size),mtime:String(s.mtimeNs),ctime:String(s.ctimeNs)};
}
const scoped=(session,id)=>id==='main'?session:`${session}/${id}`;
export function kimiHeader(file,first) {
 if(first?.type!=='metadata'||first.protocol_version!=='1.5')fail('INVALID_SNAPSHOT','Unsupported Kimi Code wire protocol; expected metadata protocol_version 1.5.');
 const stateFile=kimiStateFile(file),before=kimiStateStamp(file);let state;
 try{state=JSON.parse(fs.readFileSync(stateFile,'utf8'));}catch{fail('INVALID_HEADER','Kimi state.json is not valid JSON.',{state_file:stateFile});}
 if(JSON.stringify(before)!==JSON.stringify(kimiStateStamp(file)))fail('SOURCE_BUSY','Kimi state.json changed while reading; retry.');
 const session=path.basename(path.dirname(stateFile)),agent=path.basename(path.dirname(file)),record=state.agents?.[agent];
 if(state.version!==2||state.id!==session||!record||!['main','sub'].includes(record.type))fail('INVALID_HEADER','Kimi state.json version, session ID or agent entry is invalid.',{state_file:stateFile,agent_id:agent});
 const parent=record.type==='sub'&&typeof record.parentAgentId==='string'?scoped(session,record.parentAgentId):null;
 const parentSession=parent&&record.parentAgentId!==agent&&Object.hasOwn(state.agents,record.parentAgentId)
  &&/^[-A-Za-z0-9_]+$/.test(record.parentAgentId)?`kimi:${session}/${record.parentAgentId}`:null;
 const children=Object.entries(state.agents).filter(([,v])=>v?.type==='sub'&&v.parentAgentId===agent).map(([id])=>scoped(session,id));
 return {id:scoped(session,agent),version:first.protocol_version,cwd:state.cwd??null,createdAt:state.createdAt??first.created_at??null,
  title:typeof state.title==='string'?state.title:null,root_session:session,agent_id:agent,agent_type:record.type,parent,parent_session:parentSession,children,
  name:record.labels?.profileName??null,state_stamp:before};
}
export const kimiScopedId=scoped;
