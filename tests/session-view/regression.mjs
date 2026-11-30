// Adapted from the existing session-view suite: use this repository's lib and
// the absolute continuation commands emitted by the currently deployed slice.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import {fileURLToPath as pathFromUrl} from 'node:url';
import {constants as zlibConstants,ZstdDecompress,zstdCompressSync} from 'node:zlib';
import {compressedFirstRow,header} from '../../items/skill/session-view/lib/session_stream.mjs';
import {execute as run,find,cli} from '../../items/skill/session-view/lib/session_view.mjs';
import {renderText,renderError} from '../../items/skill/session-view/lib/session_render.mjs';
const execute=(action,target,opt={},h)=>run(action,target,{env:{CODEX_THREAD_ID:'test-caller'},...opt},h);
const launcherPath=pathFromUrl(new URL('../../items/skill/session-view/bin/session-view',import.meta.url));
const launcher="'"+launcherPath.replaceAll("'","'\\''")+"'";
const id='01a0cd32-1442-73c3-a285-7b5d2d9fbf27';
const msg=(text,role='assistant')=>({type:'response_item',payload:{type:'message',role,content:[{type:'output_text',text},{type:'image',image_url:'NEVER_PRINT_IMAGE'}]}});
function fixture(t,body=[msg('hello')]) {
 const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'session-view-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const h={state:path.join(dir,'state'),codex:path.join(dir,'codex'),dsh:path.join(dir,'dsh')};const file=path.join(h.codex,'sessions',`rollout-date-${id}.jsonl`);
 fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,[{type:'session_meta',payload:{id,base_instructions:{text:'hidden instructions'}}},...body].map(x=>JSON.stringify(x)+'\n').join(''));
 return {h,file,dir};
}
function dsh(f,body=[],version=3) {
 const file=path.join(f.h.dsh,'sessions','workspace','session-'+id,`session.v${version}.jsonl.zstd`);fs.mkdirSync(path.dirname(file),{recursive:true});
 const rows=[{type:'session',version,id:'session-'+id},...body];fs.writeFileSync(file,Buffer.concat(rows.map(x=>zstdCompressSync(Buffer.from(JSON.stringify(x)+'\n')))));return file;
}
function kimi(f,body=[],agents={},session='session_11111111-2222-4333-8444-555555555555') {
 f.h.kimi??=path.join(f.dir,'kimi');
 const root=path.join(f.h.kimi,'sessions','wd_test',session),stateFile=path.join(root,'state.json');
 const state={id:session,version:2,cwd:'/work',title:'Kimi fixture',createdAt:100,agents:{main:{type:'main'},...Object.fromEntries(Object.entries(agents).map(([name,a])=>[name,{type:'sub',parentAgentId:a.parent??'main',labels:{profileName:'explore'}}]))}};
 const make=(agent,rows)=>{const file=path.join(root,'agents',agent,'wire.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,[{type:'metadata',protocol_version:'1.5',created_at:100},...rows].map(x=>JSON.stringify(x)+'\n').join(''));return file;};
 const file=make('main',body);for(const [name,a]of Object.entries(agents))if(a.rows)make(name,a.rows);
 fs.writeFileSync(stateFile,JSON.stringify(state));return {file,stateFile,state,root,session};
}
const kwire=(type,fields={})=>({type:'context.append_loop_event',agentId:'main',event:{type,...fields},time:200});
const kuser=(text,origin='user')=>({type:'agent.message.appended',message:{message:{role:'user',content:[{type:'text',text}]},meta:{origin:{kind:origin}}},time:150});
test('long message pagination is lossless including emoji',async t=>{
 const original='你好😀'.repeat(300);const f=fixture(t,[msg(original)]);let page=await execute('read',f.file,{budget:257},f.h),all='';let count=0;
 while(true){all+=page.messages.map(x=>x.text).join('');assert.ok(page.text_chars<=257);assert.equal(page.messages[0].line,2);if(!page.has_more)break;assert.ok(++count<20);page=await execute('read',undefined,{cursor:page.next_cursor,budget:257},f.h);}
 assert.equal(all,original);
});
test('cached snapshot ignores append and overwrite; explicit verify detects overwrite',async t=>{
 const f=fixture(t,[msg('a'.repeat(600))]);const p=await execute('read',f.file,{budget:256},f.h);fs.appendFileSync(f.file,JSON.stringify(msg('new'))+'\n');
 const p2=await execute('read',undefined,{cursor:p.next_cursor,budget:64000},f.h);assert.equal(p2.messages.map(x=>x.text).join(''),'a'.repeat(344));assert.equal(p2.has_more,false);
 fs.writeFileSync(f.file,fs.readFileSync(f.file,'utf8').replace('aaaa','bbbb'));
 assert.equal((await execute('read',undefined,{cursor:p.next_cursor,budget:64000},f.h)).messages[0].text,'a'.repeat(344));
 await assert.rejects(()=>execute('verify',undefined,{cursor:p.next_cursor},f.h),e=>e.code==='SNAPSHOT_CHANGED');
});
test('truncated snapshot and malformed cursor fail',async t=>{
 const f=fixture(t);fs.appendFileSync(f.file,'{"bad":');await assert.rejects(()=>execute('read',f.file,{},f.h),e=>e.code==='INCOMPLETE_SNAPSHOT');
 await assert.rejects(()=>execute('read',undefined,{cursor:'no'},f.h),e=>e.code==='INVALID_CURSOR');
});
test('multi-frame DSH filters injected content and preserves seq',async t=>{
 const f=fixture(t);const file=dsh(f,[{type:'user/message',seq:1,data:{source:{kind:'plugin'},content:[{type:'text',text:'HIDDEN'}]}},{type:'user/message',seq:2,data:{source:{kind:'user'},content:[{type:'text',text:'question'}]}},{type:'assistant/message',seq:3,data:{message:{content:[{type:'text',text:'answer'}]}}}]);
 const p=await execute('read',file,{},f.h);assert.deepEqual(p.messages.map(x=>x.text),['question','answer']);assert.deepEqual(p.messages.map(x=>x.seq),[2,3]);
 assert.deepEqual((await execute('read',file,{view:'tools'},f.h)).messages,[]);
});
test('DSH truncated frame fails without partial page',async t=>{
 const f=fixture(t);const file=dsh(f);const buf=fs.readFileSync(file);fs.writeFileSync(file,buf.subarray(0,-2));await assert.rejects(()=>execute('info',file,{},f.h),e=>e.code==='INVALID_SNAPSHOT');
});
test('find ambiguous same ID does not silently choose',async t=>{
 const f=fixture(t);const archive=path.join(f.h.codex,'archived_sessions');fs.mkdirSync(archive);fs.copyFileSync(f.file,path.join(archive,path.basename(f.file)));
 assert.equal((await find('codex://threads/'+id,f.h)).candidates.length,2);
 await assert.rejects(()=>execute('read','codex:'+id,{},f.h),e=>e.code==='AMBIGUOUS_SESSION'&&e.details.candidates.length===2);
});
for(const root of ['sessions','archived_sessions']){
 test(`compressed Codex rollout in ${root} supports discovery, reads and pinned cursors`,async t=>{
  const f=fixture(t),session='b3bc55a6-f38e-49bf-96bc-dc2185a5517a';
  const dir=path.join(f.h.codex,root,'2026','11','28'),file=path.join(dir,`rollout-date-${session}.jsonl.zst`);
  const project=path.join(f.dir,'project'),cwd=path.join(project,'subdir');
  const header={type:'session_meta',payload:{id:session,cwd}};
  const original='长消息😀'.repeat(100);
  const source=Buffer.from([header,msg(original),msg('tail')].map(row=>JSON.stringify(row)+'\n').join(''));
  const split=source.indexOf('😀')+1;
  const archive=Buffer.concat([zstdCompressSync(source.subarray(0,split)),zstdCompressSync(source.subarray(split))]);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(file,archive);
  fs.writeFileSync(path.join(f.h.codex,'session_index.jsonl'),JSON.stringify({id:session,thread_name:'Zstd title'})+'\n');
  for(const [query,options] of [['Zstd title',{}],[session.slice(0,8),{}],['',{cwd:project}],['Zstd title',{cwd:project}]]){
   const candidates=(await find(query,f.h,options)).candidates;
   assert.deepEqual(candidates.map(c=>[c.path,c.harness,c.session,c.rollout_id,c.cwd]),[[file,'codex',session,session,cwd]]);
  }
  for(const target of [session,'codex:'+session,'codex://threads/'+session,file]){
   const info=await execute('info',target,{},f.h);
   assert.equal(info.path,file);
   assert.equal(info.title,'Zstd title');
   assert.deepEqual((await execute('read',target,{},f.h)).messages.map(m=>m.text),[original,'tail']);
  }
  const first=await execute('read',file,{budget:256},f.h);
  assert.ok(first.next_cursor);
  const rest=await execute('read',undefined,{cursor:first.next_cursor},f.h);
  assert.equal(first.messages[0].text+rest.messages[0].text,original);
  assert.equal(rest.messages[1].text,'tail');
  const verified=await execute('verify',undefined,{cursor:rest.replay_cursor},f.h);
  assert.equal(verified.verified_bytes,archive.length);
  assert.equal(verified.sha256,createHash('sha256').update(archive).digest('hex'));
  assert.deepEqual(fs.readdirSync(dir),[path.basename(file)]);
  assert.deepEqual(fs.readFileSync(file),archive);
  const suffix=zstdCompressSync(Buffer.from(JSON.stringify(msg('appended'))+'\n'));
  fs.appendFileSync(file,suffix.subarray(0,-1));
  await assert.rejects(()=>execute('updates',undefined,{cursor:rest.update_cursor},f.h),e=>e.code==='INVALID_SNAPSHOT');
  fs.appendFileSync(file,suffix.subarray(-1));
  assert.deepEqual((await execute('updates',undefined,{cursor:rest.update_cursor},f.h)).messages.map(m=>m.text),['appended']);
  assert.deepEqual((await execute('read',undefined,{cursor:rest.replay_cursor},f.h)).messages,rest.messages);
 });
}
test('plain and compressed Codex rollouts retain separate candidates, lineage and caches',async t=>{
 const f=fixture(t),plain=await execute('read',f.file,{},f.h);
 const nextId='11414182-be7a-4b24-a26c-ce964a6df825';
 const next=path.join(path.dirname(f.file),`rollout-date-${id}_${nextId}.jsonl.zst`);
 const header={type:'session_meta',payload:{id,history_base:{thread_id:id,end_byte_offset:plain.snapshot.bytes,end_ordinal_exclusive:2}}};
 fs.writeFileSync(next,zstdCompressSync(Buffer.from(JSON.stringify(header)+'\n'+JSON.stringify(msg('continuation'))+'\n')));
 const result=await find('codex:'+id,f.h);
 assert.equal(result.candidates.length,2);
 assert.equal(result.lineage.groups[0].status,'linear');
 assert.deepEqual(result.lineage.groups[0].candidate_heads,[next]);
 await assert.rejects(()=>execute('read',id,{},f.h),e=>e.code==='AMBIGUOUS_SESSION');
 assert.deepEqual((await execute('read',next,{},f.h)).messages.map(m=>m.text),['continuation']);
 fs.writeFileSync(f.file+'.zst',zstdCompressSync(fs.readFileSync(f.file)));
 assert.deepEqual((await find(id,f.h)).candidates.map(c=>c.path).sort(),[f.file,f.file+'.zst',next].sort());
 assert.deepEqual((await execute('read',undefined,{cursor:plain.replay_cursor},f.h)).messages,plain.messages);
});
test('a cursor opened before Codex compression replays its plain snapshot',async t=>{
 const original='a'.repeat(600),f=fixture(t,[msg(original)]);
 const first=await execute('read',id,{budget:256},f.h);
 fs.appendFileSync(f.file,JSON.stringify(msg('added before compression'))+'\n');
 const archive=f.file+'.zst';
 fs.writeFileSync(archive,zstdCompressSync(fs.readFileSync(f.file)));
 fs.unlinkSync(f.file);
 const rest=await execute('read',undefined,{cursor:first.next_cursor},f.h);
 assert.deepEqual(rest.messages.map(m=>m.text),[original.slice(256)]);
 assert.equal(rest.path,f.file);
 assert.deepEqual(rest.snapshot,first.snapshot);
 const replay=await execute('read',undefined,{cursor:first.replay_cursor,budget:256},f.h);
 assert.deepEqual(replay.messages,first.messages);
 for(const [action,cursor] of [['verify',first.replay_cursor],['updates',rest.update_cursor]]){
  await assert.rejects(()=>execute(action,undefined,{cursor},f.h),e=>e.code==='SNAPSHOT_CHANGED'&&e.details.reopen_path===archive);
 }
 const reopened=await execute('read',id,{},f.h);
 assert.equal(reopened.path,archive);
 assert.deepEqual(reopened.messages.map(m=>m.text),[original,'added before compression']);
 assert.equal((await execute('verify',undefined,{cursor:reopened.replay_cursor},f.h)).verified,true);
 await assert.rejects(()=>execute('read',undefined,{cursor:first.replay_cursor},{...f.h,codex:path.join(f.dir,'other')}),e=>e.code==='OUTSIDE_ROOT');
 const outside=path.join(f.dir,'archive.zst');
 fs.renameSync(archive,outside);
 fs.symlinkSync(outside,archive);
 await assert.rejects(()=>execute('read',undefined,{cursor:first.replay_cursor},f.h),e=>e.code==='OUTSIDE_ROOT');
});
test('invalid first Codex frame leaves no partial cache build',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 fs.writeFileSync(file,Buffer.from('invalid'));
 await assert.rejects(()=>execute('read',file,{},f.h),e=>e.code==='INVALID_SNAPSHOT');
 const names=fs.readdirSync(path.join(f.h.state,'cache'),{recursive:true});
 assert.ok(!names.some(name=>name.includes('.build-')||name.endsWith('latest.json')));
});
test('title search for both harnesses and UI ID normalization',async t=>{
 const f=fixture(t);fs.writeFileSync(path.join(f.h.codex,'session_index.jsonl'),JSON.stringify({id,thread_name:'sample title'})+'\n');dsh(f);
 const dir=path.join(f.h.dsh,'storages/session_projcache/sessions');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,id+'.json'),JSON.stringify({record:{rows:{title:{val:'sample title'}}}}));
 assert.equal((await find('sample title',f.h)).candidates.length,2);assert.equal((await find('dsh-session-session-'+id,f.h)).candidates.length,1);
});
test('search cursor and around window preserve source',async t=>{
 const f=fixture(t,Array.from({length:40},(_,i)=>msg('match '+i)));
 const p=await execute('search',f.file,{query:'match'},f.h);assert.equal(p.matches.length,30);
 const next=await execute('search',undefined,{cursor:p.next_cursor},f.h);assert.equal(next.matches.length,10);
 const around=await execute('around',f.file,{line:12,before:1,after:2},f.h);assert.deepEqual(around.messages.map(x=>x.line),[11,12,13,14]);
});
test('Codex tools/instructions explicit, event mirror omitted',async t=>{
 const f=fixture(t,[msg('visible'),{type:'event_msg',payload:{type:'agent_message',message:'visible'}},{type:'response_item',payload:{type:'function_call',call_id:'c1',name:'bash',arguments:'echo test'}}]);
 assert.equal((await execute('read',f.file,{},f.h)).messages.length,1);
 assert.equal((await execute('read',f.file,{view:'tools'},f.h)).messages[0].call_id,'c1');assert.equal((await execute('read',f.file,{view:'instructions'},f.h)).messages[0].text,'hidden instructions');
});
test('outline locates messages and compactions without copying full content',async t=>{
 const timestamp='2026-11-22T12:27:42.127Z';
 const compactionTime='2026-11-22T13:34:34.044Z';
 const long='a'.repeat(95)+'😀\nLATER_BODY';
 const f=fixture(t,[
  {...msg(long,'user'),timestamp},
  msg('DEVELOPER_BODY','developer'),
  {type:'compacted',timestamp:compactionTime,payload:{message:'COMPACTION_SUMMARY'}},
  ...Array.from({length:65},()=>msg('follow-up\nLATER_BODY'))
 ]);
 const all=await execute('read',f.file,{view:'outline',budget:16000},f.h);
 assert.equal(all.has_more,false);
 assert.equal(all.messages.length,67);
 assert.deepEqual(all.messages.slice(0,2).map(m=>[m.line,m.role,m.kind]),[[2,'user','message'],[4,'event','compaction']]);
 assert.equal(all.messages[0].message_chars,long.length);
 assert.ok(all.messages[0].text.startsWith('line=2 '+timestamp+' user chars='));
 assert.ok(all.messages[0].text.endsWith('a'.repeat(95)+'…'));
 assert.match(all.messages[1].text,/\[compaction\]$/);
 assert.doesNotMatch(JSON.stringify(all.messages),/LATER_BODY|DEVELOPER_BODY|COMPACTION_SUMMARY/);
 const text=await cli(['read',f.file,'--view','outline','--budget-chars','256'],f.h,{});
 assert.match(text,/^line=4 .*\[compaction\]$/m);
 assert.match(text,/^Read body .* --line 2 /m);
 const page=await execute('read',f.file,{view:'outline',budget:256},f.h);
 const remaining=await execute('read',undefined,{cursor:page.next_cursor,budget:16000},f.h);
 assert.deepEqual([...page.messages,...remaining.messages],all.messages);
 assert.equal((await execute('verify',undefined,{cursor:remaining.replay_cursor},f.h)).verified,true);
 assert.equal((await execute('around',f.file,{line:2,before:0,after:0},f.h)).messages[0].text,long);
});
test('compaction-only append is visible in outline and distinguishable from idle text updates',async t=>{
 const timestamp='2026-11-22T12:27:42.127Z';
 const compactionTime='2026-11-22T13:34:34.044Z';
 const f=fixture(t,[{...msg('last message'),timestamp}]);
 const text=await execute('read',f.file,{},f.h);
 const outline=await execute('read',f.file,{view:'outline'},f.h);
 const compacted={type:'compacted',timestamp:compactionTime,payload:{message:'opaque summary'}};
 fs.appendFileSync(f.file,JSON.stringify(compacted)+'\n');
 const updated=await execute('updates',undefined,{cursor:outline.update_cursor},f.h);
 assert.equal(updated.appended_events,1);
 assert.equal(updated.messages[0].kind,'compaction');
 const textUpdate=await execute('updates',undefined,{cursor:text.update_cursor},f.h);
 assert.equal(textUpdate.appended_events,1);
 assert.deepEqual(textUpdate.messages,[]);
 const idle=await execute('updates',undefined,{cursor:textUpdate.update_cursor},f.h);
 assert.equal(idle.appended_events,0);
 const info=await execute('info',f.file,{},f.h);
 assert.equal(info.last_time,compactionTime);
 assert.equal(info.view_last_line,2);
 assert.equal(info.view_last_time,Date.parse(timestamp));
 assert.deepEqual(info.view_counts,{text:1,tools:0,instructions:1,operations:0});
});
test('file outside roots and symlink escape rejected',async t=>{
 const f=fixture(t);const outside=path.join(f.dir,'outside.jsonl');fs.copyFileSync(f.file,outside);
 await assert.rejects(()=>execute('read',outside,{},f.h),e=>e.code==='OUTSIDE_ROOT');
 const link=path.join(path.dirname(f.file),'escape.jsonl');fs.symlinkSync(outside,link);await assert.rejects(()=>execute('read',link,{},f.h),e=>e.code==='OUTSIDE_ROOT');
});
test('DSH appended frames do not enter existing cursor',async t=>{
 const f=fixture(t);const file=dsh(f,[{type:'assistant/message',seq:1,data:{message:{content:[{type:'text',text:'a'.repeat(600)}]}}}]);
 const p=await execute('read',file,{budget:256},f.h);
 fs.appendFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify({type:'assistant/message',seq:2,data:{message:{content:[{type:'text',text:'new frame'}]}}})+'\n')));
 const next=await execute('read',undefined,{cursor:p.next_cursor},f.h);assert.equal(next.messages.length,1);assert.equal(next.messages[0].text,'a'.repeat(344));assert.equal(next.has_more,false);
});
test('around continuation stops at selected window',async t=>{
 const f=fixture(t,[msg('before'),msg('x'.repeat(600)),msg('after'),msg('outside')]);
 const p=await execute('around',f.file,{index:1,before:0,after:1,budget:256},f.h);
 const next=await execute('read',undefined,{cursor:p.next_cursor},f.h);
 assert.equal(next.messages.map(x=>x.text).join(''),'x'.repeat(344)+'after');assert.equal(next.has_more,false);
});

test('calling scope is required, conflicts explicit; find needs no state',async t=>{
 const f=fixture(t);
 await assert.rejects(()=>execute('info',f.file,{env:{}},f.h),e=>e.code==='MISSING_SCOPE');
 await assert.rejects(()=>execute('info',f.file,{env:{CODEX_THREAD_ID:'a',DSH_SESSION_ID:'b'}},f.h),e=>e.code==='AMBIGUOUS_SCOPE');
 await assert.rejects(()=>execute('info',f.file,{scope:'manual:../../x'},f.h),e=>e.code==='INVALID_SCOPE');
 const p=await execute('info',f.file,{scope:'manual:reader',env:{}},f.h);
 assert.equal(p.scope,'manual:reader');assert.ok(p.start_command.includes('--scope manual:reader'));
 assert.equal((await execute('find','codex:'+id,{env:{}},f.h)).candidates.length,1);
});
test('short cursors are repeatable and isolate callers and harnesses',async t=>{
 const f=fixture(t,[msg('x'.repeat(900))]);const p=await execute('read',f.file,{budget:256},f.h);
 assert.match(p.next_cursor,/^sv_[a-f0-9]{20}$/);assert.ok(p.next_command.endsWith('--budget-chars 256'));
 const options={cursor:p.next_cursor,budget:256};const next=await execute('read',undefined,options,f.h);
 assert.deepEqual(await execute('read',undefined,options,f.h),next);
 for(const env of [{CODEX_THREAD_ID:'another'},{DSH_SESSION_ID:'test-caller'}])
  await assert.rejects(()=>execute('read',undefined,{...options,env},f.h),e=>e.code==='CURSOR_NOT_FOUND');
 const d=await execute('read',f.file,{budget:256,env:{DSH_SESSION_ID:'test-caller'}},f.h);
 assert.notEqual(d.next_cursor,p.next_cursor);
 assert.equal((await execute('read',undefined,{...options,scope:p.scope,env:{}},f.h)).messages[0].offset,256);
});
test('multiple targets in one scope retain independent positions and no transcript cache',async t=>{
 const f=fixture(t,[msg('UNIQUE_CONTENT_'.repeat(100))]);const other=dsh(f,[{type:'assistant/message',seq:2,data:{message:{content:[{type:'text',text:'OTHER_CONTENT_'.repeat(100)}]}}}]);
 const a=await execute('read',f.file,{budget:256},f.h),b=await execute('read',other,{budget:256},f.h);
 assert.notEqual(a.next_cursor,b.next_cursor);
 assert.equal((await execute('read',undefined,{cursor:a.next_cursor},f.h)).harness,'codex');
 assert.equal((await execute('read',undefined,{cursor:b.next_cursor},f.h)).harness,'dsh');
 const dir=path.join(f.h.state,'codex','test-caller');
 for(const name of fs.readdirSync(dir)) {
  const file=path.join(dir,name),raw=fs.readFileSync(file,'utf8');
  assert.ok(!raw.includes('UNIQUE_CONTENT_')&&!raw.includes('OTHER_CONTENT_'));
  assert.equal(fs.statSync(file).mode&0o777,0o600);
 }
 fs.rmSync(dir,{recursive:true});
 await assert.rejects(()=>execute('read',undefined,{cursor:a.next_cursor},f.h),e=>e.code==='CURSOR_NOT_FOUND');
});
test('corrupt records and old self-contained cursors fail explicitly',async t=>{
 const f=fixture(t,[msg('x'.repeat(900))]);const p=await execute('read',f.file,{budget:256},f.h);
 const file=path.join(f.h.state,'codex','test-caller',p.next_cursor+'.json');
 fs.writeFileSync(file,'{}');
 await assert.rejects(()=>execute('read',undefined,{cursor:p.next_cursor},f.h),e=>e.code==='INVALID_CURSOR');
 await assert.rejects(()=>execute('read',undefined,{cursor:Buffer.from('{"v":1}').toString('base64url')},f.h),e=>e.code==='INVALID_CURSOR');
});
test('concurrent processes publish complete immutable continuations',async t=>{
 const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
 const f=fixture(t,[msg('x'.repeat(1500))]);
 const module=new URL('../../items/skill/session-view/lib/session_view.mjs',import.meta.url).href;
 const source=`import {execute} from ${JSON.stringify(module)};console.log(JSON.stringify(await execute('read',process.argv[1],{budget:256,scope:'manual:parallel'},JSON.parse(process.argv[2]))));`;
 const outputs=await Promise.all(Array.from({length:8},()=>promisify(execFile)(process.execPath,['--input-type=module','-e',source,f.file,JSON.stringify(f.h)])));
 const pages=outputs.map(o=>JSON.parse(o.stdout));assert.equal(new Set(pages.map(p=>p.next_cursor)).size,1);
 const next=await execute('read',undefined,{cursor:pages[0].next_cursor,scope:'manual:parallel',budget:256},f.h);
 assert.equal(next.messages[0].offset,256);
 assert.ok(fs.readdirSync(path.join(f.h.state,'manual','parallel')).every(n=>n.endsWith('.json')));
});

test('read selectors start at the selected message and continuation retains position',async t=>{
 const f=fixture(t,[msg('omit'),msg('x'.repeat(600)),msg('tail')]);
 for(const selector of [{index:1},{line:3}]) {
  const p=await execute('read',f.file,{...selector,budget:256},f.h);
  assert.equal(p.messages[0].index,1);assert.equal(p.messages[0].offset,0);
  const n=await execute('read',undefined,{cursor:p.next_cursor},f.h);
  assert.equal(p.messages.map(x=>x.text).join('')+n.messages.map(x=>x.text).join(''),'x'.repeat(600)+'tail');
 }
 const file=dsh(f,[{type:'assistant/message',seq:4,data:{message:{content:[{type:'text',text:'omit'}]}}},{type:'assistant/message',seq:9,data:{message:{content:[{type:'text',text:'selected'}]}}}]);
 for(const selector of [{seq:9},{index:1},{line:3}])assert.equal((await execute('read',file,selector,f.h)).messages[0].text,'selected');
});
test('selectors and windows cannot be silently ignored or override cursors',async t=>{
 const f=fixture(t,[msg('x'.repeat(600))]);
 for(const opt of [{index:-1},{index:0.5},{line:0},{seq:NaN},{index:0,line:2}])
  await assert.rejects(()=>execute('read',f.file,opt,f.h),e=>e.code==='INVALID_POSITION');
 for(const action of ['info','search','find'])await assert.rejects(()=>execute(action,f.file,{index:0,query:'x'},f.h),e=>e.code==='INVALID_POSITION');
 await assert.rejects(()=>execute('read',f.file,{index:20},f.h),e=>e.code==='NOT_IN_VIEW');
 await assert.rejects(()=>execute('read',f.file,{seq:9},f.h),e=>e.code==='NOT_IN_VIEW');
 await assert.rejects(()=>execute('read',f.file,{before:1},f.h),e=>e.code==='INVALID_RANGE');
 const p=await execute('read',f.file,{budget:256},f.h);
 for(const opt of [{index:0},{after:2}])await assert.rejects(()=>execute('read',undefined,{cursor:p.next_cursor,...opt},f.h),e=>e.code==='CURSOR_CONFLICT');
});
test('missing session is distinct from ambiguous candidates',async t=>{
 const f=fixture(t);
 await assert.rejects(()=>execute('info','codex:deadbeef',{},f.h),e=>e.code==='NOT_FOUND'&&e.details.candidates.length===0);
});

test('updates return only additions; continued pages remain pinned and replayable',async t=>{
 const f=fixture(t,[msg('old')]);const initial=await execute('read',f.file,{},f.h);
 assert.ok(initial.update_cursor);assert.equal(initial.next_cursor,null);
 const idle=await execute('updates',undefined,{cursor:initial.update_cursor},f.h);
 assert.deepEqual(idle.messages,[]);assert.equal(idle.update_cursor,initial.update_cursor);
 fs.appendFileSync(f.file,JSON.stringify(msg('a'.repeat(700)))+'\n');
 const update=await execute('updates',undefined,{cursor:initial.update_cursor,budget:256},f.h);
 assert.equal(update.messages[0].index,1);assert.equal(update.text_chars,256);assert.equal(update.update_cursor,null);
 fs.appendFileSync(f.file,JSON.stringify(msg('later'))+'\n');
 const replay=await execute('read',undefined,{cursor:update.replay_cursor,budget:256},f.h);
 assert.deepEqual(replay.messages,update.messages);
 const next=await execute('read',undefined,{cursor:update.next_cursor},f.h);
 assert.equal(next.messages.map(m=>m.text).join(''),'a'.repeat(444));assert.ok(next.update_cursor);
 const later=await execute('updates',undefined,{cursor:next.update_cursor},f.h);
 assert.deepEqual(later.messages.map(m=>m.text),['later']);
 assert.equal((await execute('read',undefined,{cursor:initial.replay_cursor},f.h)).messages[0].text,'old');
});
test('updates reject rewrite, shrink, incomplete append and wrong cursor kind',async t=>{
 const f=fixture(t,[msg('original')]);const initial=await execute('read',f.file,{},f.h);const original=fs.readFileSync(f.file);
 for(const data of [Buffer.from(original.toString().replace('original','modified')),original.subarray(0,-4)]) {
  fs.writeFileSync(f.file,data);
  await assert.rejects(()=>execute('updates',undefined,{cursor:initial.update_cursor},f.h),e=>e.code==='SNAPSHOT_CHANGED');
 }
 fs.writeFileSync(f.file,Buffer.concat([original,Buffer.from('{')]));
 await assert.rejects(()=>execute('updates',undefined,{cursor:initial.update_cursor},f.h),e=>e.code==='INCOMPLETE_SNAPSHOT');
 fs.writeFileSync(f.file,original);
 await assert.rejects(()=>execute('read',undefined,{cursor:initial.update_cursor},f.h),e=>e.code==='CURSOR_CONFLICT');
 await assert.rejects(()=>execute('updates',undefined,{cursor:initial.replay_cursor},f.h),e=>e.code==='CURSOR_CONFLICT');
 await assert.rejects(()=>execute('updates',f.file,{},f.h),e=>e.code==='CURSOR_CONFLICT');
 await assert.rejects(()=>execute('updates',undefined,{cursor:initial.update_cursor,env:{DSH_SESSION_ID:'elsewhere'}},f.h),e=>e.code==='CURSOR_NOT_FOUND');
});
test('DSH frame additions are available only through explicit updates',async t=>{
 const f=fixture(t);const file=dsh(f,[{type:'assistant/message',seq:1,data:{message:{content:[{type:'text',text:'old'}]}}}]);
 const initial=await execute('read',file,{},f.h);
 fs.appendFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify({type:'assistant/message',seq:2,data:{message:{content:[{type:'text',text:'new'}]}}})+'\n')));
 const update=await execute('updates',undefined,{cursor:initial.update_cursor},f.h);
 assert.equal(update.messages.length,1);assert.equal(update.messages[0].seq,2);assert.equal(update.messages[0].text,'new');
});
test('around and search do not produce an update bookmark implying full reading',async t=>{
 const f=fixture(t,[msg('match'.repeat(200))]);
 const p=await execute('around',f.file,{index:0,before:0,after:0,budget:256},f.h);
 const next=await execute('read',undefined,{cursor:p.next_cursor},f.h);
 assert.equal(next.update_cursor,null);
 const search=await execute('search',f.file,{query:'match'},f.h);
 assert.equal(search.update_cursor,undefined);
 assert.deepEqual((await execute('search',undefined,{cursor:search.replay_cursor},f.h)).matches,search.matches);
});
test('compact output preserves content and positions; full retains provenance',async t=>{
 const {formatResult}=await import('../../items/skill/session-view/lib/session_view.mjs');
 const f=fixture(t,[msg('x'.repeat(6000),'user')]);const p=await execute('read',f.file,{},f.h);
 assert.equal(p.text_chars,5000);
 const compact=formatResult(p);
 assert.equal(compact.messages[0].text,p.messages[0].text);assert.equal(compact.messages[0].line,2);
 assert.equal(compact.path,undefined);assert.ok(compact.user_role_note);assert.equal(formatResult(p,'full').path,f.file);
 const replay=await execute('read',undefined,{cursor:p.replay_cursor,budget:256},f.h);
 assert.equal(replay.messages[0].offset,0);assert.equal(replay.text_chars,256);
 assert.ok(JSON.stringify(compact).length<JSON.stringify(p,null,2).length);
});

test('last N selects tail in order, including empty and smaller views',async t=>{
 const f=fixture(t,[msg('a'),msg('b'),msg('c')]);
 assert.deepEqual((await execute('read',f.file,{last:2},f.h)).messages.map(m=>m.text),['b','c']);
 assert.deepEqual((await execute('read',f.file,{last:1},f.h)).messages.map(m=>m.index),[2]);
 assert.equal((await execute('read',f.file,{last:10},f.h)).messages.length,3);
 const empty=await execute('read',f.file,{last:2,view:'tools'},f.h);
 assert.deepEqual(empty.messages,[]);assert.ok(empty.update_cursor);
 const file=dsh(f,[{type:'assistant/message',seq:5,data:{message:{content:[{type:'text',text:'first'}]}}},{type:'assistant/message',seq:8,data:{message:{content:[{type:'text',text:'last'}]}}}]);
 assert.equal((await execute('read',file,{last:1},f.h)).messages[0].seq,8);
});
test('tail pagination pins snapshot and exposes updates only when finished',async t=>{
 const f=fixture(t,[msg('omit'),msg('x'.repeat(600))]);
 const p=await execute('read',f.file,{last:1,budget:256},f.h);
 assert.equal(p.messages[0].index,1);assert.equal(p.update_cursor,null);
 fs.appendFileSync(f.file,JSON.stringify(msg('new'))+'\n');
 const n=await execute('read',undefined,{cursor:p.next_cursor},f.h);
 assert.equal(n.messages[0].text,'x'.repeat(344));assert.ok(n.update_cursor);
 assert.equal((await execute('updates',undefined,{cursor:n.update_cursor},f.h)).messages[0].text,'new');
});
test('last rejects invalid counts, mixed selectors and other commands',async t=>{
 const f=fixture(t);
 for(const last of [0,-1,1.5,NaN,Infinity])await assert.rejects(()=>execute('read',f.file,{last},f.h),e=>e.code==='INVALID_POSITION');
 for(const action of ['info','find','around','search','updates'])await assert.rejects(()=>execute(action,f.file,{last:1},f.h),e=>e.code==='INVALID_POSITION');
 for(const opt of [{index:0},{line:2},{seq:1},{cursor:'sv_invalid'}])await assert.rejects(()=>execute('read',f.file,{last:1,...opt},f.h),e=>e.code==='CURSOR_CONFLICT');
});

test('implementation fingerprint includes every runtime source, not docs',async t=>{
 const {implementationInfo,sources:names}=await import('../../items/skill/session-view/lib/session_version.mjs');const f=fixture(t);
 const dir=path.join(f.dir,'implementation');fs.mkdirSync(dir);
 for(const name of names)fs.copyFileSync(new URL('../../items/skill/session-view/lib/'+name,import.meta.url),path.join(dir,name));
 const initial=implementationInfo(dir);assert.deepEqual(initial,implementationInfo());
 fs.writeFileSync(path.join(dir,'README.md'),'docs only');assert.deepEqual(implementationInfo(dir),initial);
 for(const name of names){const p=path.join(dir,name);const original=fs.readFileSync(p);fs.appendFileSync(p,'\n// change');assert.notEqual(implementationInfo(dir).implementation_id,initial.implementation_id);fs.writeFileSync(p,original);}
 assert.deepEqual((await execute('info',f.file,{},f.h)).implementation,initial);
});
test('--version works without caller identity, writes JSON only and no state',async t=>{
 const {execFileSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');const f=fixture(t);
 const env={...process.env};delete env.CODEX_THREAD_ID;delete env.DSH_SESSION_ID;delete env.ANTIGRAVITY_CONVERSATION_ID;
 const result=JSON.parse(execFileSync(process.execPath,[fileURLToPath(new URL('../../items/skill/session-view/lib/session_view.mjs',import.meta.url)),'--version'],{cwd:f.dir,env,encoding:'utf8'}));
 assert.match(result.implementation_id,/^sha256:[a-f0-9]{64}$/);assert.equal(result.node,process.version);assert.ok(!fs.existsSync(f.h.state));
});

test('Codex multi-rollout describes prefix references and never auto-selects the leaf',async t=>{
 const f=fixture(t);const second='11111111-1111-4111-8111-111111111111',third='22222222-2222-4222-8222-222222222222';
 function add(rollout,parent){const file=path.join(path.dirname(f.file),`rollout-date-${id}_${rollout}.jsonl`);fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id,history_base:{thread_id:parent,end_ordinal_exclusive:1,end_byte_offset:10}}})+'\n'+JSON.stringify(msg('branch'))+'\n');return file;}
 const b=add(second,id),c=add(third,second);
 const result=await find('codex:'+id,f.h),g=result.lineage.groups[0];
 assert.equal(result.candidates.length,3);assert.equal(g.status,'linear');assert.deepEqual(g.candidate_heads,[c]);assert.equal(g.active_head_verified,false);
 const edge=g.edges.find(e=>e.child_path===c);assert.deepEqual(edge.parent_paths,[b]);assert.equal(edge.end_byte_offset,10);assert.equal(edge.boundary_validation,'not_performed');
 await assert.rejects(()=>execute('read','codex:'+id,{},f.h),e=>e.code==='AMBIGUOUS_SESSION'&&e.details.lineage.groups[0].status==='linear');
 const info=await execute('info',c,{},f.h);assert.equal(info.rollout_id,third);assert.equal(info.history_read_scope,'selected_file_only');
 assert.deepEqual((await execute('read',c,{},f.h)).messages.map(m=>m.text),['branch']);
});
test('lineage distinguishes branching, unknown ancestors, duplicates, cycles and partial lists',async()=>{
 const {describeLineage}=await import('../../items/skill/session-view/lib/session_view.mjs');
 const node=(rid,parent)=>({session:id,harness:'codex',path:'/records/'+rid,rollout_id:rid,filename_thread_id:id,history_base:parent?{thread_id:parent,end_ordinal_exclusive:5,end_byte_offset:90}:null});
 let g=describeLineage([node('a'),node('b','a'),node('c','a')]).groups[0];assert.equal(g.status,'branched');assert.deepEqual(g.candidate_heads,['/records/b','/records/c']);
 g=describeLineage([node('b','external')]).groups[0];assert.equal(g.status,'incomplete');assert.equal(g.edges[0].status,'parent_outside_candidates');
 g=describeLineage([node('a'),{...node('a'),path:'/archive/a'},node('b','a')]).groups[0];assert.equal(g.status,'incomplete');assert.equal(g.edges[0].status,'ambiguous_parent');
 assert.equal(describeLineage([node('a','b'),node('b','a')]).groups[0].status,'invalid');
 assert.equal(describeLineage([node('a'),node('b','a')],true).groups[0].status,'incomplete');
 assert.equal(describeLineage([node('a'),node('b')]).groups[0].status,'unlinked');
 assert.equal(describeLineage([node('a'),{...node('b'),history_base:{thread_id:'a',end_byte_offset:-1}}]).groups[0].status,'invalid');
 assert.deepEqual(describeLineage([{session:'dsh',harness:'dsh',path:'/dsh'}]).groups,[]);
});

for (const version of [3,4]) test(`DSH v${version} discovery, source filtering and updates`,async t=>{
 const f=fixture(t);const file=dsh(f,[
  {type:'user/message',seq:1,data:{source:{kind:'runtime-context'},content:[{type:'text',text:'hidden'}]}},
  {type:'user/message',seq:2,data:{source:{kind:'user'},content:[{type:'text',text:'question'}]}},
  {type:'assistant/message',seq:3,data:{message:{content:[{type:'text',text:'answer'}]}}}
 ],version);
 assert.equal((await find('dsh:session-'+id,f.h)).candidates[0].path,file);
 const p=await execute('read','dsh:session-'+id,{},f.h);
 assert.deepEqual(p.messages.map(m=>m.text),['question','answer']);
 fs.appendFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify({type:'assistant/message',seq:4,data:{message:{content:[{type:'text',text:'appended'}]}}})+'\n')));
 assert.deepEqual((await execute('updates',undefined,{cursor:p.update_cursor},f.h)).messages.map(m=>m.text),['appended']);
 const bytes=fs.readFileSync(file);fs.writeFileSync(file,bytes.subarray(0,-1));
 await assert.rejects(()=>execute('read',file,{},f.h),e=>e.code==='INVALID_SNAPSHOT');
});
test('unsupported DSH versions and coexisting versions never silently succeed',async t=>{
 const f=fixture(t);const unsupported=dsh(f,[],5);
 await assert.rejects(()=>execute('info',unsupported,{},f.h),e=>e.code==='INVALID_SNAPSHOT');
 dsh(f,[],3);dsh(f,[],4);
 await assert.rejects(()=>execute('info','dsh:'+id,{},f.h),e=>e.code==='AMBIGUOUS_SESSION');
});
test('Codex deep links accept encoded host query and fragment for local lookup',async t=>{
 const f=fixture(t);const link='codex://threads/'+id+'?hostId=remote-ssh-discovered%3Aexample-host#tail';
 assert.equal((await find(link,f.h)).candidates[0].path,f.file);
 assert.equal((await execute('read',link,{},f.h)).messages[0].text,'hello');
 await assert.rejects(()=>execute('info',path.dirname(dsh(f)),{},f.h),e=>e.code==='NOT_A_FILE');
});

test('DSH calls are canonical events, not duplicated assistant blocks; late result updates pairing',async t=>{
 const f=fixture(t),file=dsh(f,[
  {type:'assistant/message',seq:1,data:{message:{content:[{type:'tool-call',toolCallId:'c1',toolName:'shell',args:'{}'}]}}},
  {type:'tool/call',seq:2,time:10,data:{callId:'c1',name:'shell',arguments:'{}'}}
 ]);
 let stats=await execute('stats',file,{budget:64000},f.h);assert.equal(stats.totals.calls,1);assert.equal(stats.totals.unpaired,1);
 const p=await execute('read',file,{view:'tools',callId:'c1'},f.h);
 fs.appendFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify({type:'tool/result',seq:3,time:20,data:{message:{toolCallId:'c1',isError:true,content:[{type:'text',text:'failure details'}]}}})+'\n')));
 const update=await execute('updates',undefined,{cursor:p.update_cursor},f.h);assert.equal(update.messages[0].text,'failure details');
 stats=await execute('stats',file,{budget:64000},f.h);assert.equal(stats.totals.paired,1);assert.equal(stats.items.find(x=>x.kind==='tool').explicit_errors,1);
});
test('model calls and native operations stay separate; duplicates and missing results are explicit',async t=>{
 const call=(id,name='exec')=>({type:'response_item',payload:{type:'custom_tool_call',call_id:id,name,input:'not an executed tool count: tools.fake()'}});
 const result=(id)=>({type:'response_item',payload:{type:'custom_tool_call_output',call_id:id,output:'text containing error is not a structured failure'}});
 const event={type:'event_msg',payload:{type:'item_completed',item:{type:'CommandExecution',id:'operation1',status:'failed',exit_code:2,duration:{secs:1,nanos:500000000}}}};
 const f=fixture(t,[call('a'),result('a'),call('b'),call('c'),call('c'),result('c'),result('orphan'),event,event]);
 const s=await execute('stats',f.file,{budget:64000},f.h);assert.deepEqual(s.totals,{calls:4,results:3,paired:1,unpaired:1,ambiguous:2,orphan_results:1});
 const tool=s.items.find(x=>x.kind==='tool'),op=s.items.find(x=>x.kind==='operation');assert.equal(tool.explicit_errors,0);assert.equal(tool.outcome_unknown,1);assert.equal(op.count,1);assert.equal(op.duration_ms_sum,1500);assert.equal(op.explicit_failures,1);
 assert.equal((await execute('read',f.file,{view:'operations'},f.h)).messages[0].operation_id,'operation1');
});
test('summary pagination and replay pin the original report across source updates',async t=>{
 const f=fixture(t,Array.from({length:18},(_,i)=>({type:'response_item',payload:{type:'function_call',call_id:'c'+i,name:'tool'+i,arguments:'{}'}})));
 const p=await execute('stats',f.file,{budget:1400},f.h);assert.ok(p.next_cursor);assert.ok(p.summary_chars<=1400);
 fs.appendFileSync(f.file,JSON.stringify({type:'response_item',payload:{type:'function_call',call_id:'later',name:'later',arguments:'{}'}})+'\n');
 const replay=await execute('stats',undefined,{cursor:p.replay_cursor,budget:1400},f.h);assert.deepEqual(replay.items,p.items);
 const rows=[...p.items];let next=p.next_cursor;while(next){const n=await execute('stats',undefined,{cursor:next,budget:1400},f.h);assert.equal(n.totals.calls,18);rows.push(...n.items);next=n.next_cursor;}
 assert.equal(rows.length,18);assert.equal(new Set(rows.map(x=>x.name)).size,18);
 await assert.rejects(()=>execute('read',undefined,{cursor:p.replay_cursor},f.h),e=>e.code==='CURSOR_CONFLICT');
});
test('agent tree distinguishes parent links from rollout history and reports missing catalog children',async t=>{
 const f=fixture(t),child='11111111-1111-4111-8111-111111111111',missing='22222222-2222-4222-8222-222222222222';
 const file=path.join(path.dirname(f.file),`rollout-date-${child}.jsonl`);
 fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:child,parent_thread_id:id,source:{subagent:{thread_spawn:{parent_thread_id:id,agent_path:'/root/worker'}}}}})+'\n'+JSON.stringify({type:'response_item',payload:{type:'function_call',call_id:'c1',name:'shell',arguments:'{}'}})+'\n');
 fs.appendFileSync(f.file,JSON.stringify({type:'event_msg',payload:{type:'item_completed',item:{type:'SubAgentActivity',id:'spawn',kind:'started',agent_thread_id:missing}}})+'\n');
 const a=await execute('agents',f.file,{budget:64000},f.h);assert.equal(a.items.filter(x=>x.kind==='agent').length,2);assert.ok(a.items.some(x=>x.code==='CHILD_NOT_FOUND'));assert.equal(a.coverage.complete,false);
 const s=await execute('stats',f.file,{includeChildren:true,budget:64000},f.h);assert.equal(s.totals.calls,1);assert.equal(s.coverage.sessions,2);assert.equal(s.coverage.complete,false);
});
test('DSH records and UTF-8 characters can cross compressed frame boundaries',async t=>{
 const f=fixture(t),file=dsh(f),content=Buffer.from(JSON.stringify({type:'assistant/message',seq:7,data:{message:{content:[{type:'text',text:'跨帧😀'}]}}})+'\n');
 const split=content.indexOf(Buffer.from('跨'))+1;
 fs.appendFileSync(file,Buffer.concat([zstdCompressSync(content.subarray(0,split)),zstdCompressSync(content.subarray(split))]));
 const p=await execute('read',file,{},f.h);assert.equal(p.messages[0].text,'跨帧😀');assert.equal(p.messages[0].seq,7);assert.equal(p.messages[0].frame,2);
});
test('cached pages and unchanged updates read zero source bytes; appends read only boundaries and suffix',async t=>{
 const f=fixture(t,[msg('a'.repeat(2*1024*1024)),msg('tail')]);const p=await execute('read',f.file,{last:1},f.h);
 const open=fs.openSync,read=fs.readSync,close=fs.closeSync,sourceFds=new Set();let bytes=0;
 fs.openSync=function(file,...args){const fd=open.call(fs,file,...args);if(file===f.file)sourceFds.add(fd);return fd;};
 fs.readSync=function(fd,...args){const n=read.call(fs,fd,...args);if(sourceFds.has(fd))bytes+=n;return n;};fs.closeSync=function(fd){sourceFds.delete(fd);return close.call(fs,fd);};
 try{
  await execute('read',undefined,{cursor:p.replay_cursor},f.h);assert.equal(bytes,0);
  await execute('updates',undefined,{cursor:p.update_cursor},f.h);assert.equal(bytes,0);
  fs.appendFileSync(f.file,JSON.stringify(msg('new'))+'\n');bytes=0;
  assert.equal((await execute('updates',undefined,{cursor:p.update_cursor},f.h)).messages[0].text,'new');assert.ok(bytes<512*1024);
 }finally{fs.openSync=open;fs.readSync=read;fs.closeSync=close;}
});
test('verify detects a middle-prefix edit that append-boundary checks deliberately cannot prove absent',async t=>{
 const f=fixture(t,[msg('a'.repeat(300000)),msg('tail')]);const p=await execute('read',f.file,{last:1},f.h);
 const fd=fs.openSync(f.file,'r+');fs.writeSync(fd,Buffer.from('b'),0,1,150000);fs.closeSync(fd);fs.appendFileSync(f.file,JSON.stringify(msg('new'))+'\n');
 const update=await execute('updates',undefined,{cursor:p.update_cursor},f.h);assert.equal(update.messages[0].text,'new');
 await assert.rejects(()=>execute('verify',undefined,{cursor:update.replay_cursor},f.h),e=>e.code==='SNAPSHOT_CHANGED');
});
test('damaged cache index fails pinned reads and is disposable on reopen',async t=>{
 const f=fixture(t,[msg('hello')]);const p=await execute('read',f.file,{},f.h);
 const cache=path.join(f.h.state,'cache');const dirs=fs.readdirSync(cache);const dir=path.join(cache,dirs[0],p.snapshot.generation);
 fs.writeFileSync(path.join(dir,'index.json'),'{}');
 await assert.rejects(()=>execute('read',undefined,{cursor:p.replay_cursor},f.h),e=>e.code==='CACHE_MISSING');
 assert.equal((await execute('read',f.file,{},f.h)).messages[0].text,'hello');
 assert.equal(fs.statSync(path.join(dir,'text.bin')).mode&0o777,0o600);
});
test('cached text bit corruption is rejected on the affected page',async t=>{
 const f=fixture(t,[msg('hello')]);const p=await execute('read',f.file,{},f.h);
 const cache=path.join(f.h.state,'cache'),dir=path.join(cache,fs.readdirSync(cache)[0],p.snapshot.generation);
 const text=path.join(dir,'text.bin'),fd=fs.openSync(text,'r+');fs.writeSync(fd,Buffer.from([0]),0,1,0);fs.closeSync(fd);
 await assert.rejects(()=>execute('read',undefined,{cursor:p.replay_cursor},f.h),e=>e.code==='CACHE_CORRUPT'&&typeof e.details.cache_directory==='string');
});
test('empty trailing DSH frames advance frame offsets before incremental reads',async t=>{
 const f=fixture(t),file=dsh(f,[{type:'assistant/message',seq:1,data:{message:{content:[{type:'text',text:'before'}]}}}]);
 fs.appendFileSync(file,zstdCompressSync(Buffer.alloc(0)));
 const p=await execute('read',file,{},f.h);
 fs.appendFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify({type:'assistant/message',seq:2,data:{message:{content:[{type:'text',text:'after'}]}}})+'\n')));
 const next=await execute('updates',undefined,{cursor:p.update_cursor},f.h);assert.equal(next.messages[0].frame,4);assert.equal(next.messages[0].text,'after');
});
test('DSH nested tool-result text and errors are expanded without counting assistant mirrors',async t=>{
 const f=fixture(t),file=dsh(f,[
  {type:'tool/call',seq:1,data:{callId:'c',name:'shell',arguments:'{}'}},
  {type:'tool/result',seq:2,data:{message:{source:{callId:'c'},content:[{type:'tool-result',toolCallId:'c',isError:true,content:[{type:'text',text:'nested output'},{type:'image',image_url:'data:image/png;base64,YQ=='}]}]}}}
 ]);
 const page=await execute('read',file,{view:'tools',callId:'c'},f.h);assert.equal(page.messages[1].text,'nested output');
 assert.equal(Object.hasOwn(page.messages[1],'is_error'),false);
 const stats=await execute('stats',file,{},f.h);assert.equal(stats.totals.paired,1);assert.equal(stats.media.images,1);assert.equal(stats.items[0].explicit_errors,1);assert.equal(stats.items[0].output_text_bytes,13);
});
test('agent activity retains its last declared model and marks uncached child catalogs',async t=>{
 const child='11111111-1111-4111-8111-111111111111';
 const event=(kind,extra={})=>({type:'event_msg',payload:{type:'item_completed',item:{type:'SubAgentActivity',agent_thread_id:child,kind,...extra}}});
 const f=fixture(t,[event('started',{model:'example-model',agent_path:'/root/worker'}),event('completed')]);
 const file=path.join(path.dirname(f.file),`rollout-date-${child}.jsonl`);fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:child,parent_thread_id:id}})+'\n');
 let a=await execute('agents',f.file,{},f.h);assert.equal(a.items.find(x=>x.session===child&&x.kind==='agent').model,'example-model');assert.ok(a.items.some(x=>x.code==='CHILD_CATALOG_NOT_INDEXED'));
 await execute('stats',f.file,{includeChildren:true},f.h);a=await execute('agents',f.file,{},f.h);assert.equal(a.coverage.complete,true);
});
test('default text pages preserve multiline source including code fences and emoji across continuations',async t=>{
 const original=('first line\n```js\nconst x = "😀";\n```\nlast line\n').repeat(30),f=fixture(t,[msg(original)]);
 let args=['read',f.file,'--budget-chars','257'],recovered='',pages=0;
 while(true){
  const text=await cli(args,f.h,{}),replay=text.match(/^Replay: (.+)$/m)?.[1];assert.ok(replay);assert.ok(text.indexOf('Replay:')<text.indexOf('[assistant'));
  const token=replay.match(/--cursor (sv_\w+)/)[1];
  const json=JSON.parse(await cli(['read','--cursor',token,'--budget-chars','257','--format','json'],f.h,{}));
  assert.ok(json.text_chars<=257);
  for(const m of json.messages){assert.ok(text.includes('\n'+m.text+'\n'));recovered+=m.text;}
  assert.ok(text.includes('````\n'));assert.ok(!text.includes('frame_offset='));assert.ok(!text.includes('generation='));
  const again=await cli(['read','--cursor',token,'--budget-chars','257'],f.h,{});assert.equal(again,text);
  const next=text.match(/^Next: (.+)$/m)?.[1];if(!next){assert.match(text,/^Updates:/m);break;}
  assert.ok(text.indexOf('Next:')>text.indexOf('End page.'));assert.ok(++pages<30);
  args=['read','--cursor',next.match(/--cursor (sv_\w+)/)[1],'--budget-chars','257'];
 }
 assert.equal(recovered,original);
});
test('explicit JSON formats keep machine output and preserve format through reading and report continuations',async t=>{
 const f=fixture(t,[msg('a'.repeat(700)),...Array.from({length:10},(_,i)=>({type:'response_item',payload:{type:'function_call',call_id:'c'+i,name:'tool'+i,arguments:'{}'}}))]);
 for(const format of ['json','compact','full']){
  const text=await cli(['read',f.file,'--budget-chars','256','--format',format],f.h,{}),p=JSON.parse(text);
  assert.equal(p.messages[0].text,'a'.repeat(256));assert.equal(p.path!==undefined,format!=='compact');assert.equal(text.includes('\n'),format==='full');
  assert.ok(p.next_command.endsWith('--format '+format));assert.ok(p.replay_command.endsWith('--format '+format));
  const s=JSON.parse(await cli(['stats',f.file,'--budget-chars','1200','--format',format],f.h,{}));assert.ok(s.next_command.endsWith('--format '+format));
  const n=JSON.parse(await cli(['stats','--cursor',s.next_cursor,'--format',format],f.h,{}));assert.equal(n.totals.calls,10);
 }
});
test('ordinary shell gets a stable manual scope while harness conflicts remain errors',async t=>{
 const f=fixture(t);let p=JSON.parse(await cli(['read',f.file,'--format','json'],f.h,{}));assert.equal(p.scope,'manual:terminal');assert.ok(p.update_command.includes('--scope manual:terminal'));
 p=JSON.parse(await cli(['read',f.file,'--format','json'],f.h,{DSH_SESSION_ID:'caller'}));assert.equal(p.scope,'dsh:caller');
 p=JSON.parse(await cli(['read',f.file,'--format','json'],f.h,{ANTIGRAVITY_CONVERSATION_ID:'agy-caller'}));assert.equal(p.scope,'agy:agy-caller');
 await assert.rejects(()=>cli(['read',f.file],f.h,{DSH_SESSION_ID:'a',CODEX_THREAD_ID:'b'}),e=>e.code==='AMBIGUOUS_SCOPE');
 await assert.rejects(()=>cli(['read',f.file],f.h,{CODEX_THREAD_ID:'a',ANTIGRAVITY_CONVERSATION_ID:'b'}),e=>e.code==='AMBIGUOUS_SCOPE');
});
test('search text marks excerpts and provides an exact context command without exposing byte offsets',async t=>{
 const f=fixture(t,[msg('a'.repeat(500)+' needle\nnext line')]);
 const text=await cli(['search',f.file,'needle','--budget-chars','256'],f.h,{});
 assert.match(text,/Search excerpts.*not complete messages/);assert.match(text,/match=501/);
 assert.ok(text.includes(`Context: ${launcher} around '${f.file}' --view text --line 2 --scope manual:terminal`));
 assert.ok(!text.includes('byte_offset'));assert.ok(!text.includes('Updates:'));
});
test('search prints one reusable context command for multiple source lines',async t=>{
 const f=fixture(t,[msg('needle first'),msg('needle second')]);
 const text=await cli(['search',f.file,'needle'],f.h,{});
 assert.equal(text.match(/^Context/gm)?.length,1);
 assert.match(text,/line=2/);
 assert.match(text,/line=3/);
 assert.match(text,/^Context \(replace --line for other matches\): .* --line 2 /m);
});
test('text reports retain uncertainty and warnings but omit cache internals',async t=>{
 const f=fixture(t,[{type:'response_item',payload:{type:'function_call',call_id:'pending',name:'shell',arguments:'{}'}},{type:'event_msg',payload:{type:'item_completed',item:{type:'SubAgentActivity',kind:'started',agent_thread_id:'missing'}}}]);
 const stats=await cli(['stats',f.file,'--include-children'],f.h,{}),agents=await cli(['agents',f.file],f.h,{});
 assert.match(stats,/PARTIAL/);assert.match(stats,/unpaired=1/);assert.match(stats,/Unpaired does not mean failed/);assert.match(stats,/Warning CHILD_NOT_FOUND/);assert.ok(stats.includes(`Inspect: ${launcher} read`));
 assert.match(agents,/last observed, not live/);assert.match(agents,/Warning CHILD_NOT_FOUND/);assert.ok(agents.includes(`Open: ${launcher} info`));
 for(const text of [stats,agents]){assert.ok(!text.includes('fingerprint'));assert.ok(!text.includes('generation'));assert.match(text,/^Replay:/m);}
});
test('text presentation covers discovery, metadata, verification and empty updates',async t=>{
 const f=fixture(t);
 assert.match(await cli(['find','codex:'+id],f.h,{}),/Candidates: 1/);
 assert.ok((await cli(['info',f.file],f.h,{})).includes(`Start: ${launcher} read`));
 assert.match(await cli(['verify',f.file],f.h,{}),/Verified: true/);
 const p=JSON.parse(await cli(['read',f.file,'--format','json'],f.h,{}));assert.match(await cli(['updates','--cursor',p.update_cursor],f.h,{}),/No new messages in this view/);
 await assert.rejects(()=>cli(['read',f.file,'--format','invalid'],f.h,{}),e=>e.code==='ARGUMENT');
});
test('CLI errors stay on stderr with exit 1 in text and JSON modes',async t=>{
 const {spawnSync}=await import('node:child_process');const {fileURLToPath}=await import('node:url');const f=fixture(t),entry=fileURLToPath(new URL('../../items/skill/session-view/lib/session_view.mjs',import.meta.url));
 for(const args of [['--format','text'],['--format','json'],['--format','compact'],['--format','full'],['--json'],['--json','--format','text'],['--format','text','--json']]){
  const p=spawnSync(process.execPath,[entry,'read','--budget-chars','1',...args],{cwd:f.dir,encoding:'utf8'});
  assert.equal(p.status,1);assert.equal(p.stdout,'');
  if(args.at(-1)==='text')assert.match(p.stderr,/^Error INVALID_BUDGET:/);else assert.equal(JSON.parse(p.stderr).error,'INVALID_BUDGET');
 }
 assert.match(renderError({error:'BUDGET_TOO_SMALL',message:'Increase budget',minimum_chars:1000}),/minimum_chars: 1000/);
});
test('Kimi wire events produce readable conversation, tools, instructions and explicit execution timing',async t=>{
 const imageUrl='data:image/png;base64,YQ==';
 const f=fixture(t),k=kimi(f,[
  {type:'profile.bind',systemPrompt:'system instructions',time:101},kuser('user question'),
  {type:'context.append_message',message:{role:'user',origin:{kind:'skill_activation'},content:[{type:'text',text:'skill instructions'}]}},
  kwire('content.part',{part:{type:'think',think:'hidden reasoning'}}),kwire('content.part',{part:{type:'text',text:'assistant answer\nnext'}}),
  kwire('tool.call',{uuid:'call-uuid',toolCallId:'c1',name:'Read',args:{path:'a b'}}),
  kwire('tool.result',{parentUuid:'call-uuid',toolCallId:'c1',result:{
   output:[{type:'text',text:'result text'},{type:'image_url',image_url:{url:imageUrl}}],
   note:'additional output path',isError:true,durationMs:12,
  }}),
  {type:'agent.message.appended',message:{message:{role:'assistant',content:[{type:'text',text:'assistant answer\nnext'}],toolCalls:[{id:'c1',name:'Read',arguments:'{"path":"a b"}'}]}}},
  {type:'agent.message.appended',message:{message:{role:'tool',toolCallId:'c1',content:[{type:'text',text:'result text'}]}}}
 ]);
 const read=await execute('read','kimi:'+k.session,{},f.h);assert.deepEqual(read.messages.map(x=>x.text),['user question','assistant answer\nnext']);assert.deepEqual(read.messages.map(x=>x.line),[3,6]);
 const tools=await execute('read',k.file,{view:'tools',callId:'c1'},f.h);assert.equal(tools.messages.length,2);assert.deepEqual(JSON.parse(tools.messages[0].text),{path:'a b'});assert.equal(tools.messages[1].text,'result text\n\n[Kimi result note] additional output path');assert.equal(tools.messages[1].is_error,true);
 assert.equal(tools.messages[1].images,1);
 assert.equal(tools.messages[1].media_bytes,Buffer.byteLength(imageUrl));
 const instructions=await execute('read',k.file,{view:'instructions'},f.h);assert.deepEqual(instructions.messages.map(x=>x.text),['system instructions','skill instructions']);
 const stats=await execute('stats',k.file,{},f.h);assert.equal(stats.totals.calls,1);assert.equal(stats.totals.results,1);assert.equal(stats.totals.paired,1);assert.equal(stats.items.find(x=>x.kind==='tool').explicit_errors,1);
 const op=stats.items.find(x=>x.kind==='operation');assert.equal(op.duration_ms_sum,12);assert.equal(op.duration_samples,1);assert.equal(op.explicit_failures,1);
 assert.equal((await execute('read',k.file,{view:'operations'},f.h)).messages[0].call_id,'c1');
 assert.equal((await find('kimi:11111111',f.h)).candidates[0].session,k.session);assert.equal((await find('Kimi fixture',f.h)).candidates[0].path,k.file);
 assert.ok((await cli(['read','kimi:'+k.session],f.h,{})).includes('assistant answer\nnext'));assert.match(await cli(['read',k.file,'--view','tools','--call-id','c1'],f.h,{}),/is_error=true/);assert.equal((await execute('info',k.file,{},f.h)).agent_id,'main');
});
test('Kimi results appended after an indexed pending call retain its name and outcome',async t=>{
 const f=fixture(t),k=kimi(f,[kwire('tool.call',{toolCallId:'pending',name:'Read',args:{path:'test'}})]);
 const first=await execute('read',k.file,{view:'tools'},f.h);assert.ok(first.update_cursor);
 fs.appendFileSync(k.file,JSON.stringify(kwire('tool.result',{parentUuid:'p',toolCallId:'pending',result:{output:'finished',isError:false,durationMs:5}}))+'\n');
 const added=await execute('updates',undefined,{cursor:first.update_cursor},f.h);assert.deepEqual(added.messages.map(x=>x.text),['finished']);assert.equal(added.messages[0].is_error,false);
 const stats=await execute('stats',k.file,{},f.h);assert.equal(stats.totals.paired,1);assert.equal(stats.items.find(x=>x.kind==='tool').explicit_non_errors,1);
 const op=stats.items.find(x=>x.kind==='operation');assert.equal(op.name,'Kimi:Read');assert.equal(op.duration_ms_sum,5);
});
test('Kimi agent IDs are scoped by session, and missing children and fresh state are explicit',async t=>{
 const f=fixture(t),childRows=[kuser('delegated task','system_trigger'),kwire('tool.call',{uuid:'x',toolCallId:'x',name:'Read',args:{}}),kwire('tool.result',{parentUuid:'x',toolCallId:'x',result:{output:'ok',durationMs:3}})];
 const k=kimi(f,[{type:'subagent.spawned',subagentId:'agent-0',parentAgentId:'main',subagentName:'explore',model:'example'},{type:'subagent.completed',subagentId:'agent-0'}],{'agent-0':{rows:childRows},'agent-1':{}});
 kimi(f,[],{'agent-0':{rows:childRows}},'session_aaaaaaa1-2222-4333-8444-555555555555');
 const found=await find('kimi:'+k.session+'/agent-0',f.h);assert.equal(found.candidates.length,1);assert.equal(found.candidates[0].session,k.session+'/agent-0');
 const child=await execute('read','kimi:'+k.session+'/agent-0',{},f.h);assert.equal(child.messages[0].origin,'system_trigger');
 let a=await execute('agents',k.file,{},f.h);assert.equal(a.items.filter(x=>x.kind==='agent').length,2);assert.ok(a.items.some(x=>x.code==='CHILD_NOT_FOUND'));assert.equal(a.coverage.complete,false);
 let s=await execute('stats',k.file,{includeChildren:true},f.h);assert.equal(s.totals.calls,1);assert.equal(s.coverage.sessions,2);assert.equal(s.coverage.complete,false);
 delete k.state.agents['agent-1'];k.state.title='Changed title';fs.writeFileSync(k.stateFile,JSON.stringify(k.state));
 assert.equal((await execute('info',k.file,{},f.h)).title,'Changed title');a=await execute('agents',k.file,{},f.h);assert.equal(a.coverage.complete,true);
 assert.equal((await execute('read',undefined,{cursor:child.replay_cursor},f.h)).messages[0].text,'delegated task');
});
test('Kimi incremental updates preserve source snapshots, reject incomplete appends and verify rewrites',async t=>{
 const f=fixture(t),k=kimi(f,[kuser('initial')]);const p=await execute('read',k.file,{},f.h);
 const addition=JSON.stringify(kwire('content.part',{part:{type:'text',text:'new response'}}))+'\n';
 fs.appendFileSync(k.file,addition.slice(0,-2));await assert.rejects(()=>execute('updates',undefined,{cursor:p.update_cursor},f.h),e=>e.code==='INCOMPLETE_SNAPSHOT');
 fs.appendFileSync(k.file,addition.slice(-2));const next=await execute('updates',undefined,{cursor:p.update_cursor},f.h);assert.deepEqual(next.messages.map(x=>x.text),['new response']);
 assert.deepEqual((await execute('read',undefined,{cursor:p.replay_cursor},f.h)).messages.map(x=>x.text),['initial']);assert.equal((await execute('verify',undefined,{cursor:next.replay_cursor},f.h)).verified,true);
 fs.writeFileSync(k.file,fs.readFileSync(k.file,'utf8').replace('initial','changed'));await assert.rejects(()=>execute('verify',undefined,{cursor:p.replay_cursor},f.h),e=>e.code==='SNAPSHOT_CHANGED');
});
test('Kimi rejects unsupported protocol, malformed state and symlinked state',async t=>{
 const f=fixture(t),k=kimi(f,[]);
 fs.writeFileSync(k.file,JSON.stringify({type:'metadata',protocol_version:'99.0'})+'\n');await assert.rejects(()=>execute('info',k.file,{},f.h),e=>e.code==='INVALID_SNAPSHOT');
 fs.writeFileSync(k.file,JSON.stringify({type:'metadata',protocol_version:'1.5'})+'\n');k.state.version=99;fs.writeFileSync(k.stateFile,JSON.stringify(k.state));await assert.rejects(()=>execute('info',k.file,{},f.h),e=>e.code==='INVALID_HEADER');
 fs.unlinkSync(k.stateFile);fs.symlinkSync(f.file,k.stateFile);await assert.rejects(()=>execute('info',k.file,{},f.h),e=>e.code==='INVALID_HEADER');
});
test('Kimi image-only messages are visible as placeholders without copying base64 into the cache',async t=>{
 const f=fixture(t),secret='data:image/png;base64,SENTINELBASE64';
 const k=kimi(f,[{type:'agent.message.appended',message:{message:{role:'user',content:[{type:'image_url',image_url:{url:secret}}]},meta:{origin:{kind:'user'}}}}]);
 const page=await execute('read',k.file,{},f.h);assert.equal(page.messages[0].text,'[Non-text message payload omitted]');assert.equal(page.messages[0].images,1);assert.ok(!JSON.stringify(page).includes(secret));
 const stats=await execute('stats',k.file,{},f.h);assert.equal(stats.media.images,1);assert.equal(stats.media.media_bytes,Buffer.byteLength(secret));
 const cache=path.join(f.h.state,'cache');for(const name of fs.readdirSync(cache,{recursive:true}))if(String(name).endsWith('text.bin'))assert.ok(!fs.readFileSync(path.join(cache,name)).toString('utf16le').includes(secret));
});
test('unknown Kimi content is shown as omitted and marks statistical coverage incomplete',async t=>{
 const f=fixture(t),k=kimi(f,[{type:'agent.message.appended',message:{message:{role:'user',content:[{type:'video',url:'not-supported'}]},meta:{origin:{kind:'user'}}}},kwire('content.part',{part:{type:'audio',data:'not-supported'}})]);
 assert.deepEqual((await execute('read',k.file,{},f.h)).messages.map(x=>x.text),['[Non-text message payload omitted]','[Non-text message payload omitted]']);
 const stats=await execute('stats',k.file,{},f.h);assert.equal(stats.coverage.complete,false);assert.ok(stats.items.some(x=>x.type==='kimi.content/video'));assert.ok(stats.items.some(x=>x.type==='kimi.content/audio'));
});
function agy(f,body=[],{surface='antigravity-cli',convId='54e05b9a-8be8-467a-90e7-aed6ebb8ffe4',filename='transcript_full.jsonl'}={}) {
 f.h.agy??=path.join(f.dir,'gemini');
 const logs=path.join(f.h.agy,surface,'brain',convId,'.system_generated','logs');
 fs.mkdirSync(logs,{recursive:true});
 const file=path.join(logs,filename);
 fs.writeFileSync(file,body.map(x=>JSON.stringify(x)+'\n').join(''));
 return {file,logs,convId};
}
test('AGY discovery prefers transcript_full over transcript, supports CLI+Desktop, links and title search',async t=>{
 const f=fixture(t);
 const cliRows=[
  {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-24T15:00:00Z',content:'<USER_REQUEST>\nAlpha CLI topic\n</USER_REQUEST>'},
  {step_index:1,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-24T15:00:03Z',content:'CLI answer'}
 ];
 const aCli=agy(f,cliRows,{surface:'antigravity-cli',convId:'54e05b9a-8be8-467a-90e7-aed6ebb8ffe4'});
 fs.writeFileSync(path.join(aCli.logs,'transcript.jsonl'),cliRows.map(x=>JSON.stringify(x)+'\n').join(''));
 const deskRows=[
  {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-24T14:00:00Z',content:'<USER_REQUEST>\nBeta Desktop topic\n</USER_REQUEST>'}
 ];
 agy(f,deskRows,{surface:'antigravity',convId:'c9fbe57d-8d09-419b-860c-75c241e6b2fc',filename:'transcript.jsonl'});
 const byId=await find('agy:54e05b9a',f.h);
 assert.equal(byId.candidates.length,1);
 assert.equal(path.basename(byId.candidates[0].path),'transcript_full.jsonl');
 assert.equal(byId.candidates[0].surface,'cli');
 assert.equal((await find('conversation://c9fbe57d-8d09-419b-860c-75c241e6b2fc',f.h)).candidates[0].surface,'desktop');
 assert.equal((await find('Alpha CLI',f.h)).candidates.length,1);
 assert.equal((await find('Beta Desktop',f.h)).candidates.length,1);
 assert.equal((await execute('read',path.join(aCli.logs,'transcript.jsonl'),{},f.h)).messages.length,2);
 const outside=path.join(f.h.agy,'antigravity-cli','settings.json');
 fs.writeFileSync(outside,'{}\n');
 await assert.rejects(()=>execute('read',outside,{},f.h),e=>e.code==='OUTSIDE_ROOT');
});
test('AGY views, tool pairing across updates, media counts, scope and verify work cleanly',async t=>{
 const f=fixture(t);
 const a=agy(f,[
  {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-24T15:00:00Z',content:'<USER_REQUEST>\nInspect repo\n</USER_REQUEST>',media:[{mime_type:'image/png',uri:'/tmp/a.png'}]},
  {step_index:1,source:'SYSTEM',type:'SYSTEM_MESSAGE',status:'DONE',created_at:'2026-11-24T15:00:01Z',content:'<SYSTEM_MESSAGE>Reminder</SYSTEM_MESSAGE>'},
  {step_index:2,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-24T15:00:02Z',tool_calls:[{name:'read_file',args:{Path:'/a'}},{name:'run_command',args:{CommandLine:'ls'}}]},
  {step_index:3,source:'MODEL',type:'GENERIC',status:'ERROR',error:'denied',created_at:'2026-11-24T15:00:03Z',content:'permission denied'}
 ]);
 const info=await execute('info','agy:'+a.convId,{scope:'agy:reader-1',env:{}},f.h);
 assert.equal(info.harness,'agy');
 assert.equal(info.title,'Inspect repo');
 assert.equal(info.first_time,'2026-11-24T15:00:00Z');
 assert.equal(info.last_time,'2026-11-24T15:00:03Z');
 assert.deepEqual(info.view_counts,{text:1,tools:3,instructions:1,operations:0});
 const toolsBefore=await execute('read',a.file,{view:'tools'},f.h);
 assert.equal(toolsBefore.messages.length,3);
 assert.equal(toolsBefore.messages[2].is_error,true);
 assert.equal(toolsBefore.messages[2].call_id,'step:2:0');
 fs.appendFileSync(a.file,JSON.stringify({step_index:4,source:'MODEL',type:'GENERIC',status:'DONE',created_at:'2026-11-24T15:00:04Z',content:'ok output'})+'\n');
 fs.appendFileSync(a.file,JSON.stringify({step_index:5,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-24T15:00:05Z',content:'All done'})+'\n');
 const updated=await execute('updates',undefined,{cursor:toolsBefore.update_cursor},f.h);
 assert.equal(updated.appended_events,2);
 assert.equal(updated.messages.length,1);
 assert.equal(updated.messages[0].call_id,'step:2:1');
 assert.equal(updated.messages[0].is_error,false);
 const stats=await execute('stats',a.file,{},f.h);
 assert.equal(stats.totals.calls,2);
 assert.equal(stats.totals.paired,2);
 assert.equal(stats.media.images,1);
 assert.equal(stats.items.find(x=>x.name==='read_file').explicit_errors,1);
 assert.equal(stats.items.find(x=>x.name==='run_command').explicit_non_errors,1);
 const oneCall=await execute('read',a.file,{view:'tools',callId:'step:2:1'},f.h);
 assert.equal(oneCall.messages.length,2);
 assert.equal((await execute('verify',undefined,{cursor:updated.replay_cursor},f.h)).verified,true);
});
test('AGY failed planner turn does not shift later tool pairing and ERROR_MESSAGE/CHECKPOINT map cleanly',async t=>{
 const f=fixture(t);
 const a=agy(f,[
  {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-24T15:00:00Z',content:'<USER_REQUEST>\nRetry test\n</USER_REQUEST>'},
  {step_index:1,source:'MODEL',type:'PLANNER_RESPONSE',status:'ERROR',error:'stream reading error: unexpected EOF',created_at:'2026-11-24T15:00:01Z',tool_calls:[{name:'edit_file',args:{Path:'/a'}}]},
  {step_index:2,source:'SYSTEM',type:'ERROR_MESSAGE',status:'DONE',error:'API error (attempt 1): stream reading error: unexpected EOF',created_at:'2026-11-24T15:00:02Z'},
  {step_index:3,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-24T15:00:03Z',tool_calls:[{name:'update_steps',args:{}},{name:'read_file',args:{Path:'/b'}}]},
  {step_index:4,source:'MODEL',type:'GENERIC',status:'DONE',created_at:'2026-11-24T15:00:04Z',content:'OK'},
  {step_index:5,source:'MODEL',type:'GENERIC',status:'DONE',created_at:'2026-11-24T15:00:05Z',content:'file body'},
  {step_index:6,source:'SYSTEM',type:'CHECKPOINT',status:'DONE',created_at:'2026-11-24T15:00:06Z',content:'# Resuming from a compaction'}
 ]);
 const stats=await execute('stats',a.file,{},f.h);
 assert.equal(stats.coverage.complete,true);
 assert.equal(stats.totals.calls,3);
 assert.equal(stats.totals.results,2);
 assert.equal(stats.totals.paired,2);
 assert.equal(stats.totals.unpaired,1);
 assert.equal(stats.items.find(x=>x.name==='edit_file').unpaired,1);
 assert.equal(stats.items.find(x=>x.name==='update_steps').paired,1);
 assert.equal(stats.items.find(x=>x.name==='read_file').paired,1);
 const readCall=await execute('read',a.file,{view:'tools',callId:'step:3:1'},f.h);
 assert.equal(readCall.messages.length,2);
 assert.equal(readCall.messages[1].text,'file body');
 const instructions=await execute('read',a.file,{view:'instructions'},f.h);
 assert.equal(instructions.messages.length,1);
 assert.equal(instructions.messages[0].kind,'error_message');
 assert.match(instructions.messages[0].text,/unexpected EOF/);
 const outline=await execute('read',a.file,{view:'outline'},f.h);
 assert.ok(outline.messages.some(m=>m.kind==='compaction'));
});
test('find --cwd discovers Codex, DSH and Kimi sessions under a directory regardless of title',async t=>{
 const f=fixture(t);
 const proj=path.join(f.dir,'workspace','data-foundation');
 const sub=path.join(proj,'sub');
 const other=path.join(f.dir,'workspace','other-repo');
 fs.mkdirSync(sub,{recursive:true});fs.mkdirSync(other,{recursive:true});
 const c1='01a0cd32-1442-73c3-a285-7b5d2d9fbf01';
 const c2='01a0cd32-1442-73c3-a285-7b5d2d9fbf02';
 const cf1=path.join(f.h.codex,'sessions',`rollout-date-${c1}.jsonl`);
 const cf2=path.join(f.h.codex,'sessions',`rollout-date-${c2}.jsonl`);
 fs.writeFileSync(cf1,[{type:'session_meta',payload:{id:c1,cwd:sub}},msg('in subdir')].map(x=>JSON.stringify(x)+'\n').join(''));
 fs.writeFileSync(cf2,[{type:'session_meta',payload:{id:c2,cwd:other}},msg('in other')].map(x=>JSON.stringify(x)+'\n').join(''));
 fs.writeFileSync(path.join(f.h.codex,'session_index.jsonl'),JSON.stringify({id:c1,thread_name:'unrelated title'})+'\n');
 const d1='01a0cd32-1442-73c3-a285-7b5d2d9fbf03';
 const d2='01a0cd32-1442-73c3-a285-7b5d2d9fbf04';
 const writeDsh=(sid,cwd)=>{
  const p=path.join(f.h.dsh,'sessions','ws','session-'+sid,'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(p),{recursive:true});
  const rows=[{type:'session',version:4,id:'session-'+sid,cwd}];
  fs.writeFileSync(p,Buffer.concat(rows.map(x=>zstdCompressSync(Buffer.from(JSON.stringify(x)+'\n')))));
  return p;
 };
 const df1=writeDsh(d1,proj);
 writeDsh(d2,other);
 const cacheDir=path.join(f.h.dsh,'storages/session_projcache/sessions');
 fs.mkdirSync(cacheDir,{recursive:true});
 fs.writeFileSync(path.join(cacheDir,'session-'+d1+'.json'),JSON.stringify({record:{identity:{cwd:proj},rows:{title:{val:'no dir name here'}}}}));
 fs.writeFileSync(path.join(cacheDir,'session-'+d2+'.json'),JSON.stringify({record:{identity:{cwd:other},rows:{title:{val:'other dsh'}}}}));
 const k=kimi(f,[kuser('hi')]);
 k.state.cwd=proj;fs.writeFileSync(k.stateFile,JSON.stringify(k.state));
 agy(f,[{step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-24T15:00:00Z',content:'<USER_REQUEST>\nAGY note\n</USER_REQUEST>'}]);
 // Make DSH newer than Codex to verify mtime-descending order.
 const now=Date.now()/1000;
 fs.utimesSync(cf1,now-20,now-20);
 fs.utimesSync(df1,now-5,now-5);
 const byCwd=JSON.parse(await cli(['find','--cwd',proj,'--format','json'],f.h,{}));
 assert.deepEqual(byCwd.candidates.map(x=>x.harness+':'+x.session).sort(),['codex:'+c1,'dsh:session-'+d1,'kimi:'+k.session]);
 assert.equal(byCwd.candidates.find(x=>x.harness==='dsh').title,'no dir name here');
 assert.equal(byCwd.candidates.find(x=>x.harness==='codex').title,'unrelated title');
 assert.ok(byCwd.candidates.findIndex(x=>x.harness==='dsh')<byCwd.candidates.findIndex(x=>x.harness==='codex'));
 const combined=await find('unrelated',f.h,{cwd:proj});
 assert.deepEqual(combined.candidates.map(x=>x.session),[c1]);
 await assert.rejects(()=>execute('info',cf1,{cwd:proj},f.h),e=>e.code==='ARGUMENT');
 await assert.rejects(()=>find('',f.h,{cwd:'   '}),e=>e.code==='ARGUMENT');
});

test('cold compressed header reads stop inside the first large frame; full reads validate the tail',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 fs.unlinkSync(f.file);
 const first={type:'session_meta',payload:{id,cwd:f.dir}};
 const body=randomBytes(5*1024*1024).toString('base64');
 const archive=zstdCompressSync(Buffer.from(JSON.stringify(first)+'\n'+JSON.stringify(msg(body))+'\n'));
 fs.writeFileSync(file,archive);

 const createReadStream=fs.createReadStream,push=ZstdDecompress.prototype.push;
 const inputs=[];
 let decoded=0,decoder;
 t.mock.method(fs,'createReadStream',function(p,...args){
  const stream=createReadStream.call(this,p,...args);
  if(p===file)inputs.push(stream);
  return stream;
 });
 t.mock.method(ZstdDecompress.prototype,'push',function(chunk,...args){
  decoder=this;
  decoded+=chunk?.length??0;
  return push.call(this,chunk,...args);
 });

 const result=await find('',f.h,{cwd:f.dir});
 assert.deepEqual(result.candidates.map(c=>c.path),[file]);
 assert.equal(inputs.length,1);
 assert.ok(inputs[0].bytesRead>0&&inputs[0].bytesRead<=256*1024,`read ${inputs[0].bytesRead} compressed bytes`);
 assert.ok(decoded>0&&decoded<=32*1024,`produced ${decoded} decoded bytes`);
 assert.ok(inputs[0].closed&&decoder.destroyed);
 t.diagnostic(`Single frame: ${archive.length} compressed bytes; header read ${inputs[0].bytesRead}, decoder emitted ${decoded} bytes.`);
 assert.deepEqual(await find('',f.h,{cwd:f.dir}),result);
 assert.equal(inputs.length,1,'warm header cache should not open another stream');
 fs.truncateSync(file,archive.length-1);
 assert.deepEqual(await find('',f.h,{cwd:f.dir}),result);
 assert.equal(inputs.length,2,'changed archive must invalidate the header cache');
 for(const action of ['info','read'])
  await assert.rejects(execute(action,file,{},f.h),{code:'INVALID_SNAPSHOT'});
 const cacheNames=fs.readdirSync(path.join(f.h.state,'cache'),{recursive:true});
 assert.ok(!cacheNames.some(name=>name.includes('.build-')||name.endsWith('latest.json')));
});

for(const harness of ['codex','dsh-v3','dsh-v4']){
 test(`${harness} header spans input chunks, output chunks and concatenated frames`,async t=>{
  const f=fixture(t);
  const version=harness==='dsh-v3'?3:4;
  const file=harness==='codex'?f.file+'.zst':dsh(f,[],version);
  const cwd='/work/😀',padding=randomBytes(48*1024).toString('base64');
  const meta=harness==='codex'?{id,padding,cwd}:{type:'session',version,id:'session-'+id,padding,cwd};
  const row=harness==='codex'?{type:'session_meta',payload:meta}:meta;
  const bytes=Buffer.from(JSON.stringify(row)+'\n'),split=bytes.indexOf('😀')+1;
  const frames=[Buffer.alloc(0),bytes.subarray(0,split),Buffer.alloc(0),bytes.subarray(split)];
  fs.writeFileSync(file,Buffer.concat(frames.map(b=>zstdCompressSync(b,{params:{[zlibConstants.ZSTD_c_checksumFlag]:1}}))));
  assert.deepEqual(await header(file),{harness:harness==='codex'?'codex':'dsh',meta});
 });
}

test('malformed, incomplete and oversized compressed headers are rejected before caching',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 fs.unlinkSync(f.file);
 const line=Buffer.from(JSON.stringify({type:'session_meta',payload:{id}})+'\n');
 const compressed=zstdCompressSync(line);
 const samples=[
  [Buffer.from('garbage'),'INVALID_SNAPSHOT'],
  [compressed.subarray(0,compressed.length-4),'INVALID_SNAPSHOT'],
  [zstdCompressSync(Buffer.from('{broken}\n')),'INVALID_SNAPSHOT'],
  [zstdCompressSync(Buffer.from([0xff,10])),'INVALID_SNAPSHOT'],
  [zstdCompressSync(line.subarray(0,-1)),'INCOMPLETE_SNAPSHOT'],
  [zstdCompressSync(Buffer.from('{"type":"session"}\n')),'INVALID_HEADER'],
  [zstdCompressSync(Buffer.alloc(8*1024*1024+1,0x61)),'RECORD_TOO_LARGE'],
 ];
 const open=fs.createReadStream;
 let stream;
 t.mock.method(fs,'createReadStream',(...args)=>(stream=open(...args)));
 for(const [bytes,code] of samples){
  fs.writeFileSync(file,bytes);
  await assert.rejects(find('codex:'+id,f.h),{code});
  assert.ok(stream.closed);
 }
 assert.equal(fs.existsSync(path.join(f.h.state,'cache')),false);
});

test('compressed input budget bounds the file stream even without a complete first row',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 const row={type:'session_meta',payload:{id,padding:randomBytes(65536).toString('base64')}};
 const compressed=zstdCompressSync(Buffer.from(JSON.stringify(row)+'\n'));
 fs.writeFileSync(file,compressed);
 const size=17*1024*1024;
 fs.truncateSync(file,size);
 const open=fs.createReadStream;
 let input;
 t.mock.method(fs,'createReadStream',(...args)=>(input=open(...args)));
 assert.deepEqual(await header(file),{harness:'codex',meta:row.payload});
 assert.equal(input.end+1,16*1024*1024);
 assert.ok(input.closed&&input.bytesRead<=input.end+1);
 const budget=16*1024;
 await assert.rejects(compressedFirstRow(file,size,budget),{code:'RECORD_TOO_LARGE'});
 assert.equal(input.bytesRead,budget);
 assert.ok(input.closed);
});

test('discovery and full reads reject a skippable frame encountered before the first row',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 fs.unlinkSync(f.file);
 const line=Buffer.from(JSON.stringify({type:'session_meta',payload:{id}})+'\n');
 const skip=Buffer.alloc(10);
 skip.writeUInt32LE(0x184d2a50);
 skip.writeUInt32LE(2,4);
 for(const split of [0,5]){
  const before=split?[zstdCompressSync(line.subarray(0,split))]:[];
  fs.writeFileSync(file,Buffer.concat([...before,skip,zstdCompressSync(line.subarray(split))]));
  await assert.rejects(find('codex:'+id,f.h),{code:'INVALID_SNAPSHOT'});
  for(const action of ['info','read'])
   await assert.rejects(execute(action,file,{},f.h),{code:'INVALID_SNAPSHOT'});
 }
});

test('cwd discovery reads each candidate stat once, keeps stable ties, and truncates only past 50',async t=>{
 const f=fixture(t),dir=path.dirname(f.file);
 fs.unlinkSync(f.file);
 const mtimes=new Map(),counts=new Map();
 function add(i){
  const sid='10000000-0000-4000-8000-'+String(i).padStart(12,'0');
  const file=path.join(dir,`rollout-date-${sid}.jsonl`);
  fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sid,cwd:f.dir}})+'\n');
  const mtime=1_700_000_000+(i%7);
  fs.utimesSync(file,mtime,mtime);
  mtimes.set(file,mtime);
 }
 for(let i=0;i<50;i++)add(i);
 const statSync=fs.statSync;
 t.mock.method(fs,'statSync',function(p,...args){
  if(mtimes.has(p))counts.set(p,(counts.get(p)??0)+1);
  return statSync.call(this,p,...args);
 });
 for(const size of [50,51]){
  if(size===51)add(50);
  counts.clear();
  const result=JSON.parse(await cli(['find','--cwd',f.dir,'--json'],f.h,{}));
  const expected=fs.readdirSync(dir).map(name=>path.join(dir,name)).sort((a,b)=>mtimes.get(b)-mtimes.get(a)).slice(0,50);
  assert.deepEqual(result.candidates.map(c=>c.path),expected);
  assert.equal(result.truncated,size===51);
  assert.equal(counts.size,size);
  assert.ok([...counts.values()].every(n=>n===1));
  assert.deepEqual(JSON.parse(await cli(['find','--cwd',f.dir,'--format','json'],f.h,{})),result);
 }
});

test('complete snapshot readers retain the 64 MiB record limit independently of discovery',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 fs.unlinkSync(f.file);
 const row={type:'session_meta',payload:{id,cwd:f.dir,padding:'x'.repeat(8*1024*1024)}};
 fs.writeFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify(row)+'\n'+JSON.stringify(msg('tail'))+'\n')));
 for(const target of [file,'codex:'+id]){
  for(const action of ['info','read','verify']){
   const h={...f.h,cache:path.join(f.dir,'cache-'+action+(target===file?'-file':'-id'))};
   await assert.rejects(find('codex:'+id,h),{code:'RECORD_TOO_LARGE'});
   const result=await execute(action,target,{},h);
   if(action==='info')assert.equal(result.events,2);
   if(action==='read')assert.deepEqual(result.messages.map(m=>m.text),['tail']);
   if(action==='verify')assert.equal(result.verified,true);
   await assert.rejects(find('codex:'+id,h),{code:'RECORD_TOO_LARGE'});
  }
 }
});

test('discovery returns a complete first row before a corrupt block in the same input chunk',async t=>{
 const f=fixture(t),file=f.file+'.zst';
 fs.unlinkSync(f.file);
 const line=Buffer.from(JSON.stringify({type:'session_meta',payload:{id,cwd:f.dir}})+'\n');
 const frameHeader=Buffer.from([0x28,0xb5,0x2f,0xfd,0,0]);
 const rawBlock=Buffer.alloc(3);
 rawBlock.writeUIntLE(line.length<<3,0,3);
 const reservedBlock=Buffer.from([7,0,0]);
 fs.writeFileSync(file,Buffer.concat([frameHeader,rawBlock,line,reservedBlock]));
 assert.deepEqual((await find('codex:'+id,f.h)).candidates.map(c=>c.path),[file]);
 await assert.rejects(execute('info',file,{},f.h),{code:'INVALID_SNAPSHOT'});
});

test('cold agents and stats can resolve a child with a header larger than the find limit',async t=>{
 const f=fixture(t),child='11111111-1111-4111-8111-111111111111';
 const file=path.join(path.dirname(f.file),`rollout-date-${child}.jsonl.zst`);
 const row={type:'session_meta',payload:{id:child,parent_thread_id:id,padding:'x'.repeat(9*1024*1024)}};
 const call={type:'response_item',payload:{type:'function_call',call_id:'c1',name:'shell',arguments:'{}'}};
 fs.writeFileSync(file,zstdCompressSync(Buffer.from([row,call].map(o=>JSON.stringify(o)+'\n').join(''))));
 const agents=await execute('agents',f.file,{}, {...f.h,cache:path.join(f.dir,'agents-cache')});
 assert.deepEqual(agents.items.filter(x=>x.kind==='agent').map(x=>x.session),[id,child]);
 assert.deepEqual(agents.items.filter(x=>x.kind==='warning').map(x=>x.code),['CHILD_CATALOG_NOT_INDEXED']);
 const stats=await execute('stats',f.file,{includeChildren:true},{...f.h,cache:path.join(f.dir,'stats-cache')});
 assert.equal(stats.coverage.sessions,2);
 assert.equal(stats.coverage.complete,true);
 assert.equal(stats.totals.calls,1);
});

function writeCodexDiscovery(f,session,cwd,meta={},rollout=session) {
 const name=rollout===session?session:session+'_'+rollout;
 const file=path.join(path.dirname(f.file),`rollout-date-${name}.jsonl`);
 fs.writeFileSync(file,[{type:'session_meta',payload:{id:session,cwd,...meta}},msg('fixture reply')]
  .map(row=>JSON.stringify(row)+'\n').join(''));
 return file;
}
const discoveryId=n=>`a1000000-1111-4111-8111-${String(n).padStart(12,'0')}`;

test('title, directory and ID-prefix discovery filter subagents before the candidate limit',async t=>{
 const f=fixture(t),cwd=path.join(f.dir,'project');
 const roots=[discoveryId(900),discoveryId(901)];
 const children=Array.from({length:62},(_,n)=>discoveryId(n));
 const writeTitle=session=>JSON.stringify({id:session,thread_name:'Shared project'});
 for(const session of children){
  const file=writeCodexDiscovery(f,session,cwd,{source:{subagent:{other:'worker'}},parent_thread_id:roots[0]});
  fs.utimesSync(file,200,200);
 }
 for(const session of roots){
  const file=writeCodexDiscovery(f,session,cwd,{source:'cli'});
  fs.utimesSync(file,100,100);
 }
 fs.writeFileSync(path.join(f.h.codex,'session_index.jsonl'),[...children,...roots].map(writeTitle).join('\n')+'\n');

 for(const args of [['Shared project'],['--cwd',cwd],['Shared project','--cwd',cwd],['a1000000']]){
  const result=JSON.parse(await cli(['find',...args,'--json'],f.h,{}));
  assert.deepEqual(result.candidates.map(c=>c.session).sort(),roots);
  assert.ok(result.candidates.every(c=>c.is_subagent===false&&c.parent_session===null));
  assert.equal(result.truncated,false);
  const all=JSON.parse(await cli(['find',...args,'--include-subagents','--json'],f.h,{}));
  assert.equal(all.candidates.length,50);
  assert.equal(all.truncated,true);
  assert.ok(all.candidates.every(c=>c.is_subagent===true&&c.parent_session==='codex:'+roots[0]));
 }
 const rendered=await cli(['find','Shared project','--include-subagents'],f.h,{});
 assert.match(rendered,/codex:a1000000-1111-4111-8111-000000000000 \[subagent\]/);
 await assert.rejects(()=>cli(['info',f.file,'--include-subagents'],f.h,{}),e=>e.code==='ARGUMENT');
});

test('Codex complete IDs, links and paths preserve subagents and multiple rollouts',async t=>{
 const f=fixture(t),session=discoveryId(1),otherParent=discoveryId(2);
 const base=writeCodexDiscovery(f,session,f.dir,{source:{subagent:{thread_spawn:{parent_thread_id:id}}},parent_thread_id:id});
 const meta={source:{subagent:{thread_spawn:{parent_thread_id:id}}},parent_thread_id:otherParent,history_base:{
  thread_id:session,end_ordinal_exclusive:2,end_byte_offset:10,
 }};
 const next=writeCodexDiscovery(f,session,f.dir,meta,discoveryId(3));
 const normal=writeCodexDiscovery(f,discoveryId(5),f.dir,{parent_thread_id:id,history_base:{thread_id:id}});
 assert.equal((await find(session.slice(0,-1),f.h)).candidates.some(c=>c.is_subagent),false);
 for(const target of [session,session.toUpperCase(),'codex:'+session,'codex://threads/'+session+'?hostId=fixture']){
  const result=await find(target,f.h);
  assert.deepEqual(result.candidates.map(c=>c.path),[base,next]);
  assert.ok(result.candidates.every(c=>c.is_subagent));
  assert.equal(result.candidates[0].parent_session,'codex:'+id);
  assert.equal(result.candidates[1].parent_session,null);
  assert.equal(result.lineage.groups[0].edges.length,1);
 }
 assert.equal((await find(normal,f.h)).candidates[0].is_subagent,false);
 assert.equal((await find(base,f.h)).candidates[0].path,base);
 await assert.rejects(()=>execute('read','codex:'+session,{},f.h),e=>e.code==='AMBIGUOUS_SESSION');
 assert.equal((await execute('info',next,{},f.h)).is_subagent,true);
 assert.equal((await execute('info',next,{},f.h)).parent_session,null);
 assert.equal((await execute('read',base,{},f.h)).messages[0].text,'fixture reply');
 assert.equal((await execute('search',base,{query:'reply'},f.h)).matches.length,1);
 assert.ok((await execute('agents',base,{},f.h)).items.some(row=>row.session===session));
 const outside=path.join(f.dir,path.basename(base));
 fs.copyFileSync(base,outside);
 await assert.rejects(()=>find(outside,f.h),e=>e.code==='OUTSIDE_ROOT');
});

test('old header and reading generations upgrade the relationship projection without breaking cursors',async t=>{
 const f=fixture(t),session=discoveryId(20);
 const file=writeCodexDiscovery(f,session,f.dir,{source:{subagent:'review'},parent_thread_id:id});
 const page=await execute('read',file,{},f.h);
 const cache=path.join(f.h.state,'cache');
 const headerFile=path.join(cache,fs.readdirSync(cache)[0],'header.json');
 const oldHeader=JSON.parse(fs.readFileSync(headerFile,'utf8'));
 delete oldHeader.projection;
 delete oldHeader.value.relations.is_subagent;
 delete oldHeader.value.relations.parent_session;
 fs.writeFileSync(headerFile,JSON.stringify(oldHeader));
 const indexFile=path.join(path.dirname(headerFile),page.snapshot.generation,'index.json');
 const index=JSON.parse(fs.readFileSync(indexFile,'utf8'));
 delete index.relations.is_subagent;
 delete index.relations.parent_session;
 const indexText=JSON.stringify(index);
 fs.writeFileSync(indexFile,indexText);
 fs.writeFileSync(indexFile+'.sha256',createHash('sha256').update(indexText).digest('hex'));

 assert.deepEqual((await find('',f.h,{cwd:f.dir})).candidates,[]);
 assert.equal((await find(session,f.h)).candidates[0].is_subagent,true);
 assert.equal(JSON.parse(fs.readFileSync(headerFile,'utf8')).value.relations.is_subagent,true);
 const info=await execute('info',file,{},f.h);
 assert.equal(info.is_subagent,true);
 assert.equal(info.parent_session,'codex:'+id);
 assert.equal(info.snapshot.generation,page.snapshot.generation);
 assert.deepEqual((await execute('read',undefined,{cursor:page.replay_cursor},f.h)).messages,page.messages);
});

test('DSH origin identifies subagents while seeded sessions with a parent remain visible',async t=>{
 const f=fixture(t),parent='session-'+id;
 function add(session,meta,version=4){
  const dir=path.join(f.h.dsh,'sessions','workspace',session);
  fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,`session.v${version}.jsonl.zstd`);
  fs.writeFileSync(file,zstdCompressSync(Buffer.from(JSON.stringify({type:'session',version,id:session,cwd:f.dir,...meta})+'\n')));
  return file;
 }
 const child='session-'+discoveryId(40),seeded='session-'+discoveryId(41),plain='session-'+discoveryId(42);
 const legacy='session-worker-legacy';
 add(child,{origin:'subagent',parentSession:parent},3);
 add(seeded,{parentSession:parent,isSeeded:true});
 add(plain,{parentSession:parent,origin:'user'});
 add(legacy,{origin:'subagent',parentSession:parent});
 const found=(await find('',f.h,{cwd:f.dir})).candidates;
 assert.deepEqual(found.map(c=>c.session).sort(),[seeded,plain]);
 assert.ok(found.every(c=>c.is_subagent===false&&c.parent_session===null));
 for(const session of [child,legacy]){
  const result=await find('dsh:'+session,f.h);
  assert.equal(result.candidates[0].is_subagent,true);
  assert.equal(result.candidates[0].parent_session,'dsh:'+parent);
  assert.equal((await execute('info','dsh:'+session,{},f.h)).parent_session,'dsh:'+parent);
 }
 assert.ok((await find('',f.h,{cwd:f.dir,includeSubagents:true})).candidates.some(c=>c.session===child));
});

test('Kimi discovery includes scoped subagents only on request or exact access',async t=>{
 const f=fixture(t),k=kimi(f,[],{'agent-0':{rows:[kuser('child task')]},'agent-1':{rows:[],parent:'absent'}});
 const child=k.session+'/agent-0';
 assert.deepEqual((await find('Kimi fixture',f.h)).candidates.map(c=>[c.agent_id,c.is_subagent]),[['main',false]]);
 assert.equal((await find('',f.h,{cwd:'/work'})).candidates.length,1);
 const all=(await find('',f.h,{cwd:'/work',includeSubagents:true})).candidates;
 assert.equal(all.length,3);
 assert.deepEqual(all.filter(c=>c.is_subagent).map(c=>[c.session,c.parent_session]).sort(),
  [[child,'kimi:'+k.session+'/main'],[k.session+'/agent-1',null]]);
 assert.deepEqual((await find('kimi:'+k.session,f.h,{includeSubagents:true})).candidates.map(c=>c.agent_id),['main']);
 assert.equal((await find('kimi:'+k.session.slice(0,16)+'/agent-0',f.h)).candidates.length,0);
 assert.equal((await find('kimi:'+child,f.h)).candidates[0].is_subagent,true);
 assert.equal((await execute('info','kimi:'+child,{},f.h)).parent_session,'kimi:'+k.session+'/main');
 assert.equal((await execute('read','kimi:'+child,{},f.h)).messages[0].text,'child task');
});

const summaryFile=(f,surface='antigravity-cli')=>path.join(f.h.agy,surface,'conversation_summaries.db');
function writeAgySummaries(f,rows,surface) {
 const file=summaryFile(f,surface);
 fs.mkdirSync(path.dirname(file),{recursive:true});
 const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
 const db=new DatabaseSync(file);
 db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, nesting_depth INTEGER)');
 const put=db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
 for(const row of rows)put.run(...row);
 db.close();
 return file;
}
function agyDiscovery(t) {
 const f=fixture(t),top=discoveryId(70),child=discoveryId(71);
 const body=[{step_index:0,type:'USER_INPUT',content:'Summary fixture'}];
 agy(f,body,{convId:top});
 const {file}=agy(f,body,{convId:child});
 return {f,top,child,file,rows:[[top,null,0],[child,top,1]]};
}
test('AGY summary relationships drive discovery, but complete IDs, links and paths still reach children',async t=>{
 const {f,top,child,file,rows}=agyDiscovery(t);
 const dbFile=writeAgySummaries(f,rows);
 writeAgySummaries(f,[[top,'',0],[child,top,1]],'antigravity');
 assert.deepEqual((await find('Summary fixture',f.h)).candidates.map(c=>[c.session,c.is_subagent]),[[top,false]]);
 const all=(await find('Summary fixture',f.h,{includeSubagents:true})).candidates;
 assert.deepEqual(all.map(c=>[c.session,c.is_subagent,c.parent_session]),[[top,false,null],[child,true,'agy:'+top]]);
 for(const target of [child,'agy:'+child,'conversation://'+child,file]){
  assert.equal((await find(target,f.h)).candidates[0].is_subagent,true);
  assert.equal((await execute('info',target,{},f.h)).parent_session,'agy:'+top);
 }
 assert.equal((await find('agy:'+child.slice(0,-1),f.h)).candidates.some(c=>c.session===child),false);
 assert.equal((await execute('read','agy:'+child,{},f.h)).messages[0].text,'Summary fixture');
 const disabled=JSON.parse(await cli(['find','Summary fixture','--json'],f.h,{SESSION_VIEW_AGY_SUMMARIES:'0'}));
 assert.equal(disabled.candidates.length,2);
 assert.ok(disabled.candidates.every(c=>c.is_subagent===null&&c.parent_session===null));
 for(const suffix of ['-wal','-shm','-journal'])assert.equal(fs.existsSync(dbFile+suffix),false);
});

test('AGY conflicts or missing same-store ancestry leave the affected child visible and unknown',async t=>{
 const {f,top,child,rows}=agyDiscovery(t);
 writeAgySummaries(f,rows);
 const conflicted=writeAgySummaries(f,[[top,null,0],[child,discoveryId(72),1]],'antigravity');
 const [root,result]=(await find('Summary fixture',f.h)).candidates;
 assert.equal(root.is_subagent,false);
 assert.equal(result.session,child);
 assert.equal(result.is_subagent,null);
 assert.equal(result.parent_session,null);
 fs.unlinkSync(conflicted);
 writeAgySummaries(f,[[child,top,1]],'antigravity');
 assert.equal((await find(child,f.h)).candidates[0].is_subagent,null);
});

test('AGY missing, unrecognized, damaged and active-WAL databases fail open without side effects',async t=>{
 const {f,child,rows}=agyDiscovery(t),file=summaryFile(f);
 async function checkUnknown(){
  const found=(await find('Summary fixture',f.h)).candidates;
  assert.equal(found.length,2);
  assert.ok(found.every(c=>c.is_subagent===null&&c.parent_session===null));
 }
 await checkUnknown();
 const {DatabaseSync}=process.getBuiltinModule('node:sqlite');
 let db=new DatabaseSync(file);
 db.exec('CREATE TABLE unrelated (id TEXT)');
 db.close();
 await checkUnknown();
 fs.writeFileSync(file,'invalid sqlite');
 await checkUnknown();
 fs.unlinkSync(file);
 writeAgySummaries(f,rows);
 db=new DatabaseSync(file);
 try{
  db.exec('PRAGMA journal_mode=WAL; UPDATE conversation_summaries SET nesting_depth=nesting_depth');
  // Commit a real WAL frame so this exercises SQLite's active sidecars.
  db.exec('PRAGMA user_version=1');
  const files=[file,file+'-wal',file+'-shm'];
  const before=files.map(p=>fs.readFileSync(p));
  await checkUnknown();
  assert.deepEqual(files.map(p=>fs.readFileSync(p)),before);
 }finally{db.close();}
 assert.equal((await find(child,f.h)).candidates[0].is_subagent,true);
 for(const suffix of ['-wal','-shm','-journal'])assert.equal(fs.existsSync(file+suffix),false);
});

test('AGY discovery is available in a Node process without SQLite',async t=>{
 const {f,rows}=agyDiscovery(t);
 writeAgySummaries(f,rows);
 const {spawnSync}=await import('node:child_process');
 const module=new URL('../../items/skill/session-view/lib/session_view.mjs',import.meta.url).href;
 const command=`import {find} from ${JSON.stringify(module)};
 const r=await find('Summary fixture', ${JSON.stringify(f.h)});
 console.log(JSON.stringify(r.candidates.map(c=>[c.is_subagent,c.parent_session])));`;
 const result=spawnSync(process.execPath,['--no-experimental-sqlite','--input-type=module','-e',command],{encoding:'utf8'});
 assert.equal(result.status,0,result.stderr);
 assert.equal(result.stderr,'');
 assert.deepEqual(JSON.parse(result.stdout),[[null,null],[null,null]]);
});

test('a legacy header with recorded spawn metadata classifies without reopening the rollout',async t=>{
 const f=fixture(t),session=discoveryId(80);
 const file=writeCodexDiscovery(f,session,f.dir,{source:{subagent:{thread_spawn:{depth:1,parent_thread_id:id}}}});
 assert.equal((await find(session,f.h)).candidates[0].is_subagent,true);
 const cache=path.join(f.h.state,'cache');
 const headerFile=path.join(cache,fs.readdirSync(cache)[0],'header.json');
 const saved=JSON.parse(fs.readFileSync(headerFile,'utf8'));
 delete saved.projection;
 delete saved.value.relations.is_subagent;
 delete saved.value.relations.parent_session;
 fs.writeFileSync(headerFile,JSON.stringify(saved));
 let opens=0;
 const original=fs.openSync;
 fs.openSync=function(filename,...args){
  if(filename===file)opens++;
  return original.call(this,filename,...args);
 };
 try{
  assert.equal((await find('',f.h,{cwd:f.dir})).candidates.length,0);
  const result=await find(session,f.h);
  assert.equal(result.candidates[0].is_subagent,true);
  assert.equal(result.candidates[0].parent_session,'codex:'+id);
  assert.equal(opens,0);
 }finally{fs.openSync=original;}
});
