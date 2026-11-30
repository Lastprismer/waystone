/** Small immutable continuation records, isolated by the calling conversation. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class CursorError extends Error {
 constructor(code,message) {super(message);this.code=code;}
}
const fail=(code,message)=>{throw new CursorError(code,message);};
export function resolveScope(explicit,env=process.env) {
 if(explicit!==undefined) {
  if(!/^(codex|dsh|kimi|agy|manual):[A-Za-z0-9_-]{1,160}$/.test(explicit))fail('INVALID_SCOPE','Scope must be codex:ID, dsh:ID, kimi:ID, agy:ID or manual:NAME (letters, digits, underscore, hyphen).');
  return explicit;
 }
 const detected=[
  env.CODEX_THREAD_ID&&`codex:${env.CODEX_THREAD_ID}`,
  env.DSH_SESSION_ID&&`dsh:${env.DSH_SESSION_ID}`,
  env.ANTIGRAVITY_CONVERSATION_ID&&`agy:${env.ANTIGRAVITY_CONVERSATION_ID}`
 ].filter(Boolean);
 if(detected.length>1)fail('AMBIGUOUS_SCOPE','Multiple harness IDs are set; pass --scope explicitly.');
 if(!detected.length)fail('MISSING_SCOPE','No harness ID; pass --scope manual:NAME and reuse it for continuation.');
 return resolveScope(detected[0],{});
}
export function cursorStore(scope,root) {
 const dir=path.join(root,...scope.split(':'));
 function filename(token) {
  if(!/^sv_[a-f0-9]{20}$/.test(token))fail('INVALID_CURSOR','Expected a short sv_ cursor returned by SessionView. Reopen the session for old long cursors.');
  return path.join(dir,token+'.json');
 }
 return {
  put(record) {
   const data=JSON.stringify({v:3,scope,...record});
   const token='sv_'+crypto.createHash('sha256').update(data).digest('hex').slice(0,20);
   const file=filename(token);
   fs.mkdirSync(dir,{recursive:true,mode:0o700});
   const tmp=path.join(dir,`.write-${crypto.randomBytes(12).toString('hex')}`);
   try {
    fs.writeFileSync(tmp,data,{flag:'wx',mode:0o600});
    // Publish only complete files; concurrent writers never replace an existing record.
    try {fs.linkSync(tmp,file);} catch(e) {if(e.code!=='EEXIST')throw e;}
    if(fs.readFileSync(file,'utf8')!==data)fail('CURSOR_COLLISION','Cursor record differs; no record was overwritten.');
   }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}
   return token;
  },
  get(token) {
   const file=filename(token);let data;
   try {data=fs.readFileSync(file,'utf8');}catch(e){if(e.code==='ENOENT')fail('CURSOR_NOT_FOUND','Cursor absent in this calling scope or its state was removed. Reuse the original scope or reopen the session.');throw e;}
   let c;
   try {c=JSON.parse(data);}catch {fail('INVALID_CURSOR','Corrupt local cursor record; reopen the session.');}
   if(c.v===2)fail('INVALID_CURSOR','Pre-cache cursor; reopen the session to create a new snapshot.');
   if('sv_'+crypto.createHash('sha256').update(data).digest('hex').slice(0,20)!==token || c.v!==3 || c.scope!==scope
     || !['read','search','updates','stats','agents'].includes(c.op) || typeof c.file!=='string' || !/^[a-f0-9]{64}$/.test(c.hash)
     || !Number.isSafeInteger(c.pos) || c.pos<0 || !Number.isSafeInteger(c.offset) || c.offset<0
     || !Number.isSafeInteger(c.end) || c.end<0)fail('INVALID_CURSOR','Invalid local cursor record; reopen the session.');
   return c;
  }
 };
}
