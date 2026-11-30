// Exercises a source, built or installed item in a private fixture tree.
// Usage: node smoke.mjs [ITEM_DIR] [OLD_LAUNCHER]
// The optional previous launcher is checked against synthetic shared state.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {zstdCompressSync} from 'node:zlib';

const defaultSource=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../items/skill/session-view');
const source=process.argv[2] ? path.resolve(process.argv[2]) : defaultSource;
const oldLauncher=process.argv[3] ? path.resolve(process.argv[3]) : null;
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'waystone session view ')));
try {
 const item=path.join(root,'item');
 fs.mkdirSync(item);
 for(const name of ['bin','lib'])fs.cpSync(path.join(source,name),path.join(item,name),{recursive:true});
 fs.mkdirSync(path.join(item,'config'));
 const homes=Object.fromEntries(['codex','dsh','kimi','agy','state','cache'].map(k=>[k,path.join(root,k)]));
 const homesFile=path.join(item,'config','homes.json');
 fs.writeFileSync(homesFile,JSON.stringify(homes));
 const nodeWithSpaces=path.join(root,'node runtime');fs.symlinkSync(process.execPath,nodeWithSpaces);
 fs.writeFileSync(path.join(item,'config','node'),nodeWithSpaces+'\n');

 const direct=path.join(item,'bin','session-view');
 const entryDir=path.join(root,'bin');fs.mkdirSync(entryDir);
 fs.symlinkSync('../item/bin/session-view',path.join(entryDir,'session-view'));
 fs.symlinkSync('session-view',path.join(entryDir,'relative-chain'));
 const linked=path.join(entryDir,'relative-chain');
 fs.symlinkSync('item',path.join(root,'skill'));
 const throughSkill=path.join(root,'skill','bin','session-view');
 const env={...process.env};delete env.CODEX_THREAD_ID;delete env.DSH_SESSION_ID;delete env.ANTIGRAVITY_CONVERSATION_ID;delete env.SV_SLICE_HOMES_JSON;
 const envOld={...env,SV_SLICE_HOMES_JSON:homesFile};
 const run=(entry,args,options={})=>{
  const p=spawnSync(entry,args,{env:options.old || options.override ? envOld : env,encoding:'utf8'});
  assert.equal(p.status,options.ok===false?1:0,`${entry} ${args.join(' ')}: ${p.stderr}`);
  return options.text ? p.stdout : JSON.parse(options.ok===false?p.stderr:p.stdout);
 };
 assert.equal(run(linked,['--version']).name,'session-view');
 assert.equal(run(throughSkill,['--version']).name,'session-view');
 assert.match(run(linked,['--help'],{text:true}),/session-view --version/);
 assert.match(run(linked,['read','--help'],{text:true}),/read SESSION/);
 assert.match(run(throughSkill,['search','-h'],{text:true}),/search SESSION QUERY/);
 assert.ok(!fs.existsSync(homes.state));assert.ok(!fs.existsSync(homes.cache));

 const id='11111111-2222-4333-8444-555555555555';
 const codex=path.join(homes.codex,'sessions','2026','rollout-test-'+id+'.jsonl');
 fs.mkdirSync(path.dirname(codex),{recursive:true});
 const text='literal fixture; no command execution; '+('你好😀x'.repeat(250));
 fs.writeFileSync(codex,[{type:'session_meta',payload:{id}},{type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text}]}}].map(x=>JSON.stringify(x)+'\n').join(''));
 const args=['read',codex,'--budget-chars','256','--format','json'];
 let page=run(linked,args),combined=page.messages.map(x=>x.text).join('');
 assert.equal(page.harness,'codex');assert.ok(page.next_cursor);
 assert.equal(run(linked,['info',codex,'--format','json'],{override:true}).session,id);
 while(page.next_cursor){
  page=run(linked,['read','--scope','manual:terminal','--cursor',page.next_cursor,'--budget-chars','256','--format','json']);
  combined+=page.messages.map(x=>x.text).join('');
 }
 assert.equal(combined,text);

 for(const version of [3,4]){
  const file=path.join(homes.dsh,'sessions','workspace','session-'+id,`session.v${version}.jsonl.zstd`);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const rows=[{type:'session',version,id:'session-'+id},{type:'assistant/message',seq:3,data:{message:{content:[{type:'text',text:`fixture DSH v${version}`}]}}}];
  fs.writeFileSync(file,Buffer.concat(rows.map(row=>zstdCompressSync(Buffer.from(JSON.stringify(row)+'\n')))));
  assert.equal(run(linked,['read',file,'--format','json']).messages[0].text,`fixture DSH v${version}`);
 }

 const kimiDir=path.join(homes.kimi,'sessions','workspace','session_'+id);
 const kimi=path.join(kimiDir,'agents','main','wire.jsonl');fs.mkdirSync(path.dirname(kimi),{recursive:true});
 fs.writeFileSync(path.join(kimiDir,'state.json'),JSON.stringify({id:'session_'+id,version:2,cwd:'/fixture',title:'fixture',createdAt:100,agents:{main:{type:'main'}}}));
 fs.writeFileSync(kimi,[{type:'metadata',protocol_version:'1.5',created_at:100},{type:'agent.message.appended',message:{message:{role:'user',content:[{type:'text',text:'fixture Kimi'}]},meta:{origin:{kind:'user'}}},time:150}].map(x=>JSON.stringify(x)+'\n').join(''));
 assert.equal(run(linked,['read',kimi,'--format','json']).messages[0].text,'fixture Kimi');

 const agyLogs=path.join(homes.agy,'antigravity-cli','brain',id,'.system_generated','logs');
 fs.mkdirSync(agyLogs,{recursive:true});
 const agyFull=path.join(agyLogs,'transcript_full.jsonl');
 const agyCompact=path.join(agyLogs,'transcript.jsonl');
 const agyRows=[
  {step_index:0,source:'USER_EXPLICIT',type:'USER_INPUT',status:'DONE',created_at:'2026-11-24T15:00:00Z',content:'<USER_REQUEST>\nfixture AGY\n</USER_REQUEST>'},
  {step_index:1,source:'MODEL',type:'PLANNER_RESPONSE',status:'DONE',created_at:'2026-11-24T15:00:05Z',content:'reply AGY'}
 ].map(x=>JSON.stringify(x)+'\n').join('');
 fs.writeFileSync(agyFull,agyRows);
 fs.writeFileSync(agyCompact,agyRows);
 assert.deepEqual(run(linked,['read','agy:'+id,'--format','json']).messages.map(x=>x.text),['<USER_REQUEST>\nfixture AGY\n</USER_REQUEST>','reply AGY']);
 assert.equal(run(linked,['info','conversation://'+id,'--format','json']).title,'fixture AGY');

 const outside=path.join(root,'rollout-outside-'+id+'.jsonl');fs.copyFileSync(codex,outside);
 assert.equal(run(linked,['read',outside,'--format','json'],{ok:false}).error,'OUTSIDE_ROOT');

 if(oldLauncher){
  const oldPage=run(oldLauncher,args,{old:true});
  const continued=run(linked,['read','--scope','manual:terminal','--cursor',oldPage.next_cursor,'--budget-chars','256','--format','json']);
  assert.equal(continued.messages[0].offset,256);
  const outline=run(linked,['read',codex,'--view','outline','--format','json']);
  assert.equal(outline.messages.length,1);
  const newPage=run(linked,args);
  const backwards=run(oldLauncher,['read','--scope','manual:terminal','--cursor',newPage.next_cursor,'--budget-chars','256','--format','json'],{old:true});
  assert.equal(backwards.messages[0].offset,256);
  fs.appendFileSync(codex,JSON.stringify({type:'compacted',payload:{message:'fixture compaction'}})+'\n');
  run(oldLauncher,args,{old:true});
  const updated=run(linked,['updates','--scope','manual:terminal','--cursor',outline.update_cursor,'--format','json']);
  assert.equal(updated.appended_events,1);
  assert.deepEqual(updated.messages.map(m=>m.kind),['compaction']);
  console.log('PASS old/new continuation in both directions using the same synthetic state/cache');
 }
 console.log('PASS configured launcher, linked entry, Codex pagination, DSH v3/v4, Kimi, AGY, allowed-root enforcement');
} finally {
 fs.rmSync(root,{recursive:true,force:true});
}
