/** Harness adapters: canonical calls and execution observations are separate. */
import {kimiScopedId} from './session_kimi.mjs';
export const TRANSCRIPT_VIEWS=['text','tools','instructions','operations'];
export const VIEWS=[...TRANSCRIPT_VIEWS,'outline'];
const txt=c=>typeof c==='string'?c:Array.isArray(c)?c.flatMap(b=>b?.type==='tool-result'?[txt(b.content)]:b&&['text','input_text','output_text'].includes(b.type)&&typeof b.text==='string'?[b.text]:[]).join('\n'):'';
const byteLength=s=>Buffer.byteLength(s??'');
const timestamp=r=>{
 const value=typeof r.time==='number'?r.time:Date.parse(r.timestamp??r.created_at);
 return Math.abs(value)<=8.64e15?value:null;
};
// Keep lookup linear even when a large session has many outstanding calls.
// The WeakMap is derived from analytics and never serialized into the cache.
const kimiCalls=new WeakMap();
function kimiCallIndex(state) {
 let calls=kimiCalls.get(state);
 if(!calls){calls=new Map(state.calls.map(c=>[c.id,c]));kimiCalls.set(state,calls);}
 return calls;
}
export const canonicalId=id=>String(id??'').replace(/^session-/,'');
const nativeId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(value);
const parentRef=(harness,parent)=>nativeId(parent)?`${harness}:${parent}`:null;
export function relations(meta,harness) {
 if(harness==='dsh'){
  const is_subagent=meta.origin==='subagent'&&meta.isSeeded!==true;
  const parent=is_subagent&&nativeId(meta.parentSession)?meta.parentSession:null;
  return {is_subagent,parent_session:parentRef(harness,parent),parent,source_parent:meta.parentSession??null,origin:meta.origin??null,seeded:meta.isSeeded??false,depth:meta.delegationDepth??null};
 }
 if(harness==='kimi')return {is_subagent:meta.agent_type==='sub',parent_session:meta.parent_session,parent:meta.parent,declared_children:meta.children,name:meta.name,agent_id:meta.agent_id};
 if(harness==='agy')return {is_subagent:null,parent_session:null,parent:null};
 const spawn=meta.source?.subagent?.thread_spawn;
 const is_subagent=Boolean(meta.source?.subagent);
 const parents=[meta.parent_thread_id,spawn?.parent_thread_id].filter(Boolean);
 const parent_conflict=new Set(parents.map(value=>typeof value==='string'?value.toLowerCase():value)).size>1;
 const parent=parents[0]??null;
 return {is_subagent,parent_session:is_subagent&&!parent_conflict?parentRef(harness,parent):null,parent,parent_conflict,agent_path:spawn?.agent_path??null,name:spawn?.agent_nickname??null,depth:spawn?.depth??null};
}
export function legacyHeaderRelations(harness,old) {
 if(!old)return null;
 if(harness==='agy')return relations({},harness);
 if(harness==='dsh'&&Object.hasOwn(old,'origin')&&Object.hasOwn(old,'seeded')&&Object.hasOwn(old,'source_parent'))
  return relations({origin:old.origin,isSeeded:old.seeded,parentSession:old.source_parent,delegationDepth:old.depth},harness);
 // These fields could only come from source.subagent.thread_spawn. A parent
 // alone (or the absence of a parent) does not establish the source type.
 if(harness==='codex'&&(old.parent_conflict===true||[old.depth,old.agent_path,old.name].some(value=>value!=null)))
  return {...old,is_subagent:true,parent_session:old.parent_conflict?null:parentRef(harness,old.parent)};
 return null;
}
function media(value,kimi=false) {
 let images=0,bytes=0,opaque=0;
 function visit(v){if(!v||typeof v!=='object')return;if(Array.isArray(v)){for(const x of v)visit(x);return;}
  if(['image','input_image','output_image'].includes(v.type)||(kimi&&v.type==='image_url'))images++;
  if(v.type==='encrypted_content'){opaque++;return;}
  for(const [key,x]of Object.entries(v)){if(typeof x==='string'&&['url','image_url','data'].includes(key)&&x.startsWith('data:image/'))bytes+=byteLength(x);else if(typeof x==='object')visit(x);}
 }
 visit(value);return {images,media_bytes:bytes,opaque_blocks:opaque};
}
export function emptyEvents() {return {calls:[],results:[],operations:{},children:{},activity:{},counts:{},unsupported:{},media:{images:0,media_bytes:0,opaque_blocks:0}};}
export function adapt(r,loc,harness,state,emit,header={}) {
 const p=r.payload??{},d=r.data??{},time=timestamp(r);
 const type=harness==='codex'?`${r.type}/${p.type??''}`:r.type;
 state.counts[type]=(state.counts[type]??0)+1;
 const base={line:loc.line,...loc.source,...(r.seq!==undefined?{seq:r.seq}:{}),...(r.ordinal!==undefined?{ordinal:r.ordinal}:{}),...(time!==null?{timestamp:time}:{})};
 function message(view,role,kind,text,extra={}) {if(text)emit(view,{...base,role,kind,...extra},text);}
 function recordTool(kind, id, name, payload, {
  isError,
  mediaSource = payload,
  kimiMedia = false,
  includeErrorInView = false,
 } = {}) {
  const text = txt(payload);
  const mediaCounts = media(mediaSource, kimiMedia);
  const error = typeof isError === 'boolean' ? isError : null;

  for (const key of Object.keys(mediaCounts)) {
   state.media[key] += mediaCounts[key];
  }

  const viewMetadata = {
   call_id: id ?? null,
   ...(name ? {name} : {}),
   ...mediaCounts,
  };
  if (includeErrorInView && error !== null) {
   viewMetadata.is_error = error;
  }
  message('tools', 'tool', kind, text || '[Non-text tool payload omitted]', viewMetadata);

  const entry = {
   ...base,
   id: id ?? null,
   name: name ?? null,
   text_bytes: byteLength(text),
   ...mediaCounts,
   time,
  };
  if (kind.endsWith('call')) {
   state.calls.push(entry);
  } else {
   state.results.push({...entry, is_error: error});
  }
 }
 if(harness==='codex'&&r.type==='compacted')emit('outline',{...base,role:'event',kind:'compaction'});
 if(harness==='dsh'){
  if(['user/message','assistant/message','system/message'].includes(r.type)){
   const m=d.message??d;
   if(r.type==='user/message'&&m.source?.kind!=='user')return;
   message(r.type==='system/message'?'instructions':'text',r.type.split('/')[0],'message',txt(m.content));
  } else if (r.type === 'tool/call') {
   recordTool('function_call', d.callId, d.name, d.arguments);
  } else if (r.type === 'tool/result') {
   const resultMessage = d.message ?? {};
   const resultBlock = resultMessage.content?.find(block => block.type === 'tool-result');
   const callId = resultMessage.toolCallId ?? resultMessage.source?.callId ?? resultBlock?.toolCallId;
   recordTool('function_call_output', callId, null, resultMessage.content, {
    isError: resultMessage.isError ?? resultBlock?.isError,
   });
  }else if(r.type==='subagent/catalog'&&d.childId)state.children[canonicalId(d.childId)]={session:d.childId,mode:d.mode,label:d.label,...base};
  return;
 }
 if(harness==='kimi'){
  if(r.type==='profile.bind')message('instructions','system','system_prompt',r.systemPrompt??'');
  else if(r.type==='context.append_message'&&r.message?.origin?.kind&&!['user','system_trigger'].includes(r.message.origin.kind))
   message('instructions',r.message.role??'system','injected_context',txt(r.message.content),{origin:r.message.origin.kind});
  else if(r.type==='agent.message.appended'){
   const m=r.message?.message??{},origin=r.message?.meta?.origin?.kind;
   if(m.role==='user'){
    const pictures=media(m.content,true);for(const k of Object.keys(pictures))state.media[k]+=pictures[k];
    const blocks=Array.isArray(m.content)?m.content:[];
    for(const b of blocks)if(b?.type&&!['text','input_text','output_text','image','image_url','input_image','output_image'].includes(b.type))state.unsupported[`kimi.content/${b.type}`]=(state.unsupported[`kimi.content/${b.type}`]??0)+1;
    message('text','user','message',txt(m.content)||(blocks.length?'[Non-text message payload omitted]':''),{origin:origin??'unknown',...(pictures.images?pictures:{}),attribution:origin==='system_trigger'?'delegated task or system trigger':origin==='user'?'user':'source origin: '+(origin??'unknown')});
   }
  }else if(r.type==='context.append_loop_event'){
   const e=r.event??{};
   if(e.type==='content.part'&&e.part?.type==='text')message('text','assistant','message',e.part.text??'');
   else if(e.type==='content.part'&&['image','image_url','input_image','output_image'].includes(e.part?.type)){
    const pictures=media(e.part,true);for(const k of Object.keys(pictures))state.media[k]+=pictures[k];message('text','assistant','message','[Non-text message payload omitted]',pictures);
   }else if(e.type==='content.part'&&!['think'].includes(e.part?.type)){
    state.unsupported[`kimi.content/${e.part?.type??'[missing]'}`]=(state.unsupported[`kimi.content/${e.part?.type??'[missing]'}`]??0)+1;
    message('text','assistant','message','[Non-text message payload omitted]');
   } else if (e.type === 'tool.call') {
    const args = typeof e.args === 'string' ? e.args : JSON.stringify(e.args ?? {});
    recordTool('function_call', e.toolCallId, e.name, args);
    kimiCallIndex(state).set(e.toolCallId ?? null, state.calls.at(-1));
   } else if (e.type === 'tool.result') {
    const result = e.result ?? {};
    const note = typeof result.note === 'string' ? result.note : '';
    let outputText = txt(result.output);
    if (note) {
     const separator = outputText ? '\n\n' : '';
     outputText += `${separator}[Kimi result note] ${note}`;
    }

    const isError = typeof result.isError === 'boolean' ? result.isError : null;
    const callId = e.toolCallId ?? null;
    recordTool('function_call_output', callId, null, outputText, {
     isError,
     mediaSource: result.output,
     kimiMedia: true,
     includeErrorInView: true,
    });

    const call = kimiCallIndex(state).get(callId);
    const operationId = e.parentUuid ?? `result:${loc.line}`;
    const kind = 'KimiToolExecution';
    const operation = {
     ...base,
     id: operationId,
     kind,
     name: `Kimi:${call?.name ?? '[unknown]'}`,
     success: isError === null ? null : !isError,
     duration_ms: Number.isFinite(result.durationMs) ? result.durationMs : null,
     parent_call_id: callId,
    };
    state.operations[operationId] = operation;

    const details = {
     tool: call?.name ?? null,
     call_id: callId,
     duration_ms: operation.duration_ms,
     is_error: isError,
     ...(note ? {note} : {}),
    };
    message('operations', 'tool', kind, JSON.stringify(details), {
     operation_id: operationId,
     call_id: callId,
     name: operation.name,
    });
   }else if(!['step.begin','step.end','content.part'].includes(e.type))state.unsupported[`kimi.loop/${e.type??'[missing]'}`]=(state.unsupported[`kimi.loop/${e.type??'[missing]'}`]??0)+1;
  }else if(['subagent.spawned','subagent.started','subagent.completed'].includes(r.type)&&r.subagentId){
   const id=kimiScopedId(header.root_session,r.subagentId),previous=state.activity[id]??{};
   state.activity[id]={...previous,session:id,agent_path:r.subagentId,model:r.model??previous.model,name:r.subagentName??previous.name,last_observed_activity:r.type.slice('subagent.'.length),...base};
   if(r.type==='subagent.spawned')state.children[id]={session:id,...base};
  }
  return;
 }
 if(harness==='agy'){
  if(r.type==='USER_INPUT'){
   state.agy_pending=[];
   const images=Array.isArray(r.media)?r.media.length:0;
   if(images)state.media.images+=images;
   const text=typeof r.content==='string'?r.content:'';
   message('text','user','message',text||(images?'[Non-text message payload omitted]':''),{...(images?{images}:{}),attribution:'user-role; may include harness-injected metadata'});
  }else if(r.type==='SYSTEM_MESSAGE'){
   message('instructions','system','system_message',typeof r.content==='string'?r.content:'');
  }else if(r.type==='ERROR_MESSAGE'){
   state.agy_pending=[];
   const text=typeof r.error==='string'&&r.error?r.error:typeof r.content==='string'?r.content:'';
   message('instructions','system','error_message',text||'[Error message omitted]');
  }else if(r.type==='PLANNER_RESPONSE'){
   state.agy_pending=[];
   if(typeof r.content==='string'&&r.content)message('text','assistant','message',r.content);
   if(Array.isArray(r.tool_calls)){
    const status=typeof r.status==='string'?r.status.toUpperCase():'';
    const aborted=Boolean(r.error)||['ERROR','INVALID','FAILED'].includes(status);
    for(let i=0;i<r.tool_calls.length;i++){
     const tc=r.tool_calls[i]??{};
     const callId=`step:${r.step_index}:${i}`;
     const args=typeof tc.args==='string'?tc.args:JSON.stringify(tc.args??{});
     recordTool('function_call',callId,tc.name??'[unknown]',args);
     if(!aborted)state.agy_pending.push(callId);
    }
   }
  }else if(r.type==='GENERIC'){
   const queue=Array.isArray(state.agy_pending)?state.agy_pending:(state.agy_pending=[]);
   const callId=queue.length?queue.shift():`step:${r.step_index}`;
   const status=typeof r.status==='string'?r.status.toUpperCase():'';
   const isError=Boolean(r.error)||['ERROR','INVALID','FAILED'].includes(status)?true:status==='DONE'?false:null;
   const outText=typeof r.content==='string'&&r.content?r.content:typeof r.error==='string'?r.error:'';
   recordTool('function_call_output',callId,null,outText,{isError,includeErrorInView:true});
  }else if(/COMPACT|CHECKPOINT/i.test(r.type??'')){
   state.agy_pending=[];
   emit('outline',{...base,role:'event',kind:'compaction'});
  }else{
   state.unsupported[type]=(state.unsupported[type]??0)+1;
  }
  return;
 }
 if(r.type==='session_meta')message('instructions','system','base_instructions',p.base_instructions?.text??'');
 if(r.type==='response_item'){
  if(p.type==='message'&&['user','assistant','system','developer'].includes(p.role))message(['system','developer'].includes(p.role)?'instructions':'text',p.role,'message',txt(p.content),p.role==='user'?{attribution:'user-role; may include harness-injected context'}:{});
  else if (['function_call', 'custom_tool_call', 'function_call_output', 'custom_tool_call_output'].includes(p.type)) {
   const payload = p.arguments ?? p.input ?? p.output;
   recordTool(p.type, p.call_id, p.name, payload, {
    isError: p.is_error ?? p.isError,
   });
  } else if(p.type==='agent_message'){
   // Agent delivery blocks may contain encrypted bodies. Never invent plaintext.
   const m=media(p.content);for(const k of Object.keys(m))state.media[k]+=m[k];
  }else if(!['reasoning','compaction','compaction_summary'].includes(p.type))state.unsupported[type]=(state.unsupported[type]??0)+1;
 }
 if(r.type!=='event_msg'||p.type!=='item_completed')return;
 const item=p.item??{},kind=item.type;
 if(kind==='SubAgentActivity'){
  if(item.agent_thread_id){const id=canonicalId(item.agent_thread_id),previous=state.activity[id]??{};state.activity[id]={...previous,session:item.agent_thread_id,agent_path:item.agent_path??previous.agent_path,model:item.model??previous.model,last_observed_activity:item.kind,...base};if(item.kind==='started')state.children[id]={session:item.agent_thread_id,...base};}
  return;
 }
 if(!['CommandExecution','DynamicToolCall','ImageView','FileChange','CollabAgentToolCall'].includes(kind))return;
 if(!item.id){state.unsupported['operation_without_id']=(state.unsupported.operation_without_id??0)+1;return;}
 const seconds=item.duration?.secs,nanos=item.duration?.nanos;
 const duration=typeof seconds==='number'?seconds*1000+(nanos??0)/1e6:null;
 const op={...base,id:item.id,kind,name:kind==='DynamicToolCall'?`${item.namespace}.${item.tool}`:kind,status:item.status??null,exit_code:item.exit_code??null,success:typeof item.success==='boolean'?item.success:null,duration_ms:duration,parent_call_id:null};
 state.operations[item.id]=op;
 const details={...item};delete details.content_items;
 message('operations','tool',kind,JSON.stringify(details),{operation_id:item.id,name:op.name});
}

export function summarize(state) {
 const ids=new Map(),tools={};
 const row=name=>tools[name]??(tools[name]={name,calls:0,paired:0,unpaired:0,ambiguous:0,explicit_errors:0,explicit_non_errors:0,outcome_unknown:0,input_text_bytes:0,output_text_bytes:0});
 for(const c of state.calls){const key=c.id??`missing:${c.line}`,g=ids.get(key)??{calls:[],results:[]};g.calls.push(c);ids.set(key,g);const t=row(c.name??'[unknown]');t.calls++;t.input_text_bytes+=c.text_bytes;}
 let orphan=0,paired=0,ambiguous=0,unpaired=0;
 for(const r of state.results){if(!r.id||!ids.has(r.id)){orphan++;continue;}ids.get(r.id).results.push(r);}
 for(const g of ids.values()){
  if(g.calls.length!==1||g.results.length>1){ambiguous+=g.calls.length;for(const c of g.calls)row(c.name??'[unknown]').ambiguous++;continue;}
  const c=g.calls[0],t=row(c.name??'[unknown]');
  if(!g.results.length){unpaired++;t.unpaired++;continue;}
  paired++;t.paired++;const r=g.results[0];t.output_text_bytes+=r.text_bytes;
  if(r.is_error===true)t.explicit_errors++;else if(r.is_error===false)t.explicit_non_errors++;else t.outcome_unknown++;
 }
 const operations={};
 for(const op of Object.values(state.operations)){
  const t=operations[op.name]??(operations[op.name]={name:op.name,count:0,explicit_failures:0,duration_samples:0,duration_ms_sum:0});t.count++;
  if(op.status==='failed'||op.success===false||(typeof op.exit_code==='number'&&op.exit_code!==0))t.explicit_failures++;
  if(op.duration_ms!==null){t.duration_samples++;t.duration_ms_sum+=op.duration_ms;}
 }
 return {calls:state.calls.length,results:state.results.length,paired,unpaired,ambiguous,orphan_results:orphan,tools:Object.values(tools).sort((a,b)=>b.calls-a.calls||a.name.localeCompare(b.name)),operations:Object.values(operations).sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name)),media:state.media,unmapped_response_types:state.unsupported};
}
