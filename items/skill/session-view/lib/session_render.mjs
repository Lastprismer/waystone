import {fileURLToPath as sliceFileURL} from 'node:url';
import slicePath from 'node:path';
const sliceEntry=slicePath.resolve(slicePath.dirname(sliceFileURL(import.meta.url)),'../bin/session-view');
const SLICE_COMMAND="'"+sliceEntry.replaceAll("'","'\\''")+"'";
/** Presentation for transcript pages and reports. */
export const FORMATS=['text','json','compact','full'];
const atom=value=>JSON.stringify(String(value)).slice(1,-1);
const quote=value=>"'"+String(value).replaceAll("'","'\\''")+"'";
const fields=(record,keys)=>keys.filter(k=>record[k]!==undefined&&record[k]!==null).map(k=>`${k}=${atom(typeof record[k]==='object'?JSON.stringify(record[k]):record[k])}`).join(' ');

function block(text) {
 // Transcript code fences must not close the surrounding source block.
 let width=3;
 for(const match of text.matchAll(/`+/g))width=Math.max(width,match[0].length+1);
 const fence='`'.repeat(width);
 return `${fence}\n${text}\n${fence}`;
}
function warnings(items) {
 return items.map(w=>typeof w==='string'?`Warning: ${atom(w)}`:`Warning ${atom(w.code??'UNKNOWN')}: ${fields(w,Object.keys(w).filter(k=>!['kind','code'].includes(k)))}`);
}
function candidate(c) {
 return `${atom(c.harness)}:${atom(c.session)}${c.is_subagent===true?' [subagent]':''}${c.title?` — ${atom(c.title)}`:''}\n  Open: ${SLICE_COMMAND} info ${quote(c.path)}`;
}
export function renderText(r,action,{budget=5000}={}) {
 const lines=[];
 if(r.session)lines.push(`Session: ${atom(r.harness)}:${atom(r.session)}${r.is_subagent===true?' [subagent]':''} | view=${atom(r.view)}`);
 // Keep recovery available even if an outer tool cuts off the body/footer.
 if(r.replay_command)lines.push(`Replay: ${r.replay_command}`);
 if(Array.isArray(r.messages)||Array.isArray(r.matches)) {
  const search=Array.isArray(r.matches),items=search?r.matches:r.messages;
  const outline=!search&&r.view==='outline';
  const context=(view,line)=>`${SLICE_COMMAND} around ${quote(r.path)} --view ${view} --line ${line} --scope ${r.scope} --budget-chars ${budget}`;
  if(action==='updates')lines.push(`Appended source records: ${r.appended_events}.`);
  lines.push(search?`Search excerpts for ${JSON.stringify(r.query)} (not complete messages):`:outline?'Outline of selected file (historical content):':'Stored transcript (historical content):');
  if(!items.length) {
   const noun=outline?'entries':'messages';
   lines.push(action==='updates'?`No new ${noun} in this view.`:search?'No matches on this page.':`No ${noun} in this view/window.`);
  }
  for(const m of items) {
   if(outline){lines.push(m.text);continue;}
   const start=search?m.excerpt_offset:m.offset;
   const location=fields(m,['line','seq','index','origin','call_id','name','operation_id','is_error',...(m.images?['images','media_bytes']:[])]);
   const kind=m.kind&&m.kind!=='message'?` ${atom(m.kind)}`:'';
   lines.push(`\n[${atom(m.role)}${kind} ${location} chars=${start}..${start+m.text.length}${m.continued?' continued':''}${m.has_more_in_message?' continues':''}${search?` match=${m.match_offset}`:''}]`);
   lines.push(block(m.text));
  }
  if(search&&items.length)lines.push(`Context${items.length>1?' (replace --line for other matches)':''}: ${context(r.view,items[0].line)}`);
  const message=outline&&items.find(m=>m.kind==='message');
  if(message)lines.push(`Read body (use a message line): ${context('text',message.line)}`);
  if(items.some(m=>m.attribution))lines.push('Note: user-role messages can include harness-injected context.');
 }else if(Array.isArray(r.items)) {
  const c=r.coverage;
  lines.push(`Coverage: ${atom(c.scope)}; sessions=${c.sessions}; ${c.complete?'complete within this scope':'PARTIAL — see warnings'}; inherited history not assembled.`);
  if(r.totals) {
   lines.push(`Calls: ${fields(r.totals,Object.keys(r.totals))}`);
   lines.push('Model calls and execution operations are separate counts. Unpaired does not mean failed; outcome_unknown means no explicit outcome.');
   if(Object.values(r.media).some(Boolean))lines.push(`Media: ${fields(r.media,Object.keys(r.media))}`);
  }else lines.push('Agent activity is last observed, not live process status.');
  for(const item of r.items) {
   if(item.kind==='tool') {
    lines.push(`\nTool ${atom(item.name)}: ${fields(item,['calls','paired','unpaired','ambiguous','explicit_errors','explicit_non_errors','outcome_unknown','input_text_bytes','output_text_bytes'])}`);
    if(item.example_command)lines.push(`  Inspect: ${item.example_command}`);
   }else if(item.kind==='operation')lines.push(`Operation ${atom(item.name)}: ${fields(item,['count','explicit_failures','duration_samples','duration_ms_sum'])}`);
   else if(item.kind==='agent') {
    lines.push(`\nAgent ${atom(item.session)}: parent=${atom(item.parent??'(root)')} ${fields(item,['agent_path','name','model','last_observed_activity'])}`);
    lines.push(`  Open: ${item.read_command}`);
   }else lines.push(...warnings([item]));
  }
  if(r.items.some(x=>x.kind==='operation'))lines.push('Durations cover recorded execution only; their sum is not parallel wall time.');
  if(!r.items.length)lines.push('No entries on this page.');
 }else if(Array.isArray(r.candidates)) {
  lines.push(`Candidates: ${r.candidates.length}${r.truncated?' (list truncated; narrow the query)':''}`);
  lines.push(...r.candidates.map(candidate));
  if(r.lineage) {
   lines.push('Rollout references only; no active branch selected and no history assembled. Use --format json/full for edges and cut points.');
   for(const g of r.lineage.groups){lines.push(`Lineage ${atom(g.session)}: ${atom(g.status)}`);lines.push(...warnings(g.warnings));}
  }
 }else if(action==='info') {
  lines.push(`Title: ${atom(r.title??'(unknown)')}`,`File: ${atom(r.path)}`);
  lines.push(fields(r,['cwd','parent_session']),`Source: ${r.events} records; ${fields(r,['first_time','last_time'])}`);
  const tailTime=r.view_last_time===null?null:new Date(r.view_last_time).toJSON();
  const tail=r.view_last_line===null?'':`; last line=${r.view_last_line}`+(tailTime?` at ${tailTime}`:'');
  lines.push(`Selected view: ${r.messages} entries${tail}`,`Transcript counts: ${fields(r.view_counts,Object.keys(r.view_counts))}`,`Views: ${r.supported_views.join(', ')}`);
  if(r.history_read_scope)lines.push(`History: ${atom(r.history_read_scope)}${r.history_base?'; inherited prefix not assembled':''}`);
  lines.push(...warnings(r.warnings),`Start: ${r.start_command}`);
 }else if(action==='verify') {
  lines.push(`Verified: ${r.verified}; bytes=${r.verified_bytes}; source_has_appended_bytes=${r.source_has_appended_bytes}`,`SHA256: ${r.sha256}`,`Scope: ${r.scope}`);
 }
 if(r.replay_command) {
  lines.push(`\nEnd page. ${r.has_more?'More available.':'Selected range complete.'}`);
  if(r.next_command)lines.push(`Next: ${r.next_command}`);
  if(r.update_command)lines.push(`Updates: ${r.update_command}`);
 }
 return lines.filter(line=>line!=='').join('\n');
}
export function renderError(error,format='text') {
 if(['json','compact','full'].includes(format))return JSON.stringify(error,null,format==='full'?2:undefined);
 const lines=[`Error ${atom(error.error)}: ${atom(error.message)}`];
 if(error.candidates)lines.push(...error.candidates.map(candidate));
 for(const [key,value]of Object.entries(error))if(!['error','message','candidates','lineage'].includes(key))lines.push(`${key}: ${atom(typeof value==='object'?JSON.stringify(value):value)}`);
 return lines.join('\n');
}
