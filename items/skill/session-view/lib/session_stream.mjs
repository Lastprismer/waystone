/** Bounded source readers. Never retain the whole rollout. */
import fs from 'node:fs';
import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createZstdDecompress,zstdDecompressSync} from 'node:zlib';
import {kimiHeader} from './session_kimi.mjs';
import {isAgyTranscript,agyHeader} from './session_agy.mjs';

export class ViewError extends Error {
 constructor(code,message,details={}) { super(message);this.code=code;this.details=details; }
}
export const fail=(code,message,details)=>{throw new ViewError(code,message,details);};
const CHUNK=1024*1024, MAX_RECORD=64*CHUNK;
const HEADER_CHUNK=8192, MAX_HEADER_INPUT=16*CHUNK, MAX_HEADER_LINE=8*CHUNK;
const isCompressed=file=>file.endsWith('.zstd')||file.endsWith('.jsonl.zst');
export const headerWithinLimits=(file,decoded,input)=>!isCompressed(file)||(decoded<=MAX_HEADER_LINE&&input<=MAX_HEADER_INPUT);

function parseRecord(bytes,line) {
 try {return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
 catch {fail('INVALID_SNAPSHOT','Invalid UTF-8 or JSON record; no partial snapshot published.',{line});}
}
export function readRange(fd,start,length) {
 const b=Buffer.alloc(length);let n=0;
 while(n<length){const got=fs.readSync(fd,b,n,length-n,start+n);if(!got)fail('SNAPSHOT_CHANGED','Source shortened while reading; retry a stable file.');n+=got;}
 return b;
}
function descriptorRest(d) {
 const single=(d>>5)&1;
 return (single?0:1)+[0,1,2,4][d&3]+[single?1:0,2,4,8][d>>6];
}
const blockPayloadSize=block=>((block>>1)&3)===1?1:block>>>3;
function frameSize(fd,start,end) {
 const need=(p,n)=>{if(p+n>end)fail('INVALID_SNAPSHOT','Incomplete Zstandard frame; retry after the writer finishes.');return readRange(fd,p,n);};
 const h=need(start,5);if(h.readUInt32LE(0)!==0xfd2fb528 || h[4]&0x18)fail('INVALID_SNAPSHOT','Unsupported Zstandard frame.');
 const d=h[4];
 let p=start+5+descriptorRest(d);
 while(true){const block=need(p,3).readUIntLE(0,3),kind=(block>>1)&3;if(kind===3)fail('INVALID_SNAPSHOT','Invalid Zstandard block.');p+=3+blockPayloadSize(block);if(p>end)fail('INVALID_SNAPSHOT','Incomplete Zstandard block.');if(block&1)break;}
 if(d&4)p+=4;
 if(p>end)fail('INVALID_SNAPSHOT','Incomplete Zstandard checksum.');
 if(p-start>MAX_RECORD)fail('RECORD_TOO_LARGE','A compressed frame exceeds 64 MiB; split the source frame upstream.');
 return p-start;
}
export function* sourceRows(file,{start=0,end=fs.statSync(file).size,line=0,frames=0,decoded=0,onBytes=()=>{},onProgress=()=>{},chunkSize=CHUNK}={}) {
 const compressed=isCompressed(file),fd=fs.openSync(file,'r');let pending=[],pendingSize=0,recordStart=decoded,recordFrame=frames,recordFrameOffset=start;
 try {
  let pos=start;
  while(pos<end){
   const length=compressed?frameSize(fd,pos,end):Math.min(chunkSize,end-pos);
   const raw=readRange(fd,pos,length);onBytes(raw,pos);
   let buf=raw;
   if(compressed){try {const r=zstdDecompressSync(raw,{info:true,maxOutputLength:MAX_RECORD});if(r.engine.bytesWritten!==length)throw new Error();buf=r.buffer;}catch {fail('INVALID_SNAPSHOT','Malformed, incomplete or oversized Zstandard frame.');}frames++;}
   let at=0;
   while(at<buf.length){
    if(!pendingSize){recordStart=decoded+at;recordFrame=frames;recordFrameOffset=pos;}
    const nl=buf.indexOf(10,at),stop=nl<0?buf.length:nl+1,part=buf.subarray(at,stop);pending.push(part);pendingSize+=part.length;
    if(pendingSize>MAX_RECORD)fail('RECORD_TOO_LARGE','A JSONL record exceeds 64 MiB; whole-file size is not limited.');
    if(nl>=0){
     const bytes=pending.length===1?pending[0]:Buffer.concat(pending,pendingSize);
     const row=parseRecord(bytes,line+1);
     line++;
     yield {row,line,source:compressed?{frame:recordFrame,frame_offset:recordFrameOffset,decoded_offset:recordStart}:{byte_offset:recordStart,byte_length:bytes.length},frames,decoded_end:decoded+stop};
     pending=[];pendingSize=0;
    }
    at=stop;
   }
   decoded+=buf.length;pos+=length;onProgress({frames,decoded});
  }
  if(pendingSize)fail('INCOMPLETE_SNAPSHOT','Incomplete final JSONL record; retry after the writer finishes.');
 }finally{fs.closeSync(fd);}
}
// Give zlib each block separately. A later corrupt block in the same write can
// otherwise make zlib discard a complete header from the preceding block.
async function* headerBlocks(input) {
 const chunks=input[Symbol.asyncIterator]();
 let pending=Buffer.alloc(0);
 async function take(n) {
  while(pending.length<n){
   const {value,done}=await chunks.next();
   if(done)break;
   pending=pending.length?Buffer.concat([pending,value]):value;
  }
  const part=pending.subarray(0,n);
  pending=pending.subarray(part.length);
  return part;
 }
 async function* payload(size) {
  while(size>0){
   const part=await take(Math.min(size,HEADER_CHUNK));
   if(!part.length)return;
   yield part;
   size-=part.length;
  }
 }
 while(true){
  const magic=await take(4);
  if(!magic.length)return;
  yield magic;
  if(magic.length<4)return;
  // Match the full reader's regular-frame format. End the input at any other
  // magic so zlib can still deliver an earlier complete row already in flight.
  if(magic.readUInt32LE()!==0xfd2fb528)return;
  const descriptor=await take(1);
  if(!descriptor.length)return;
  yield descriptor;
  yield* payload(descriptorRest(descriptor[0]));
  let last=false;
  while(!last){
   const field=await take(3);
   if(field.length)yield field;
   if(field.length<3)return;
   const block=field.readUIntLE(0,3);
   if(((block>>1)&3)===3)return; // zlib reports the reserved block type.
   yield* payload(blockPayloadSize(block));
   last=(block&1)!==0;
  }
  if(descriptor[0]&4)yield* payload(4);
 }
}

// Discovery needs only the first record. Full indexing validates the remaining frames.
export async function compressedFirstRow(file,size,inputBudget=MAX_HEADER_INPUT) {
 if(!size)return undefined;
 const inputLimit=Math.min(inputBudget,MAX_HEADER_INPUT);
 const input=fs.createReadStream(file,{highWaterMark:HEADER_CHUNK,end:Math.min(size,inputLimit)-1});
 const closed=new Promise(resolve=>input.once('close',resolve));
 const decoder=createZstdDecompress({chunkSize:HEADER_CHUNK,highWaterMark:HEADER_CHUNK});
 const firstLineComplete=new Error('First JSONL record complete.'),parts=[];
 let length=0;
 const firstLine=new Writable({write(chunk,encoding,done) {
  const newline=chunk.indexOf(10);
  const part=newline<0?chunk:chunk.subarray(0,newline+1);
  length+=part.length;
  if(length>MAX_HEADER_LINE){
   done(new ViewError('RECORD_TOO_LARGE','Compressed session header exceeds 8 MiB decoded.'));
   return;
  }
  parts.push(part);
  // Stopping the sink makes pipeline destroy both the file stream and decoder.
  done(newline>=0?firstLineComplete:null);
 }});
 try {
  await pipeline(input,headerBlocks,decoder,firstLine);
 }catch(e){
  if(e===firstLineComplete)return parseRecord(Buffer.concat(parts,length),1);
  if(e.code!=='Z_BUF_ERROR'&&!e.code?.startsWith('ZSTD_'))throw e;
  if(e.code!=='Z_BUF_ERROR'||size<=inputLimit||input.bytesRead<inputLimit)
   fail('INVALID_SNAPSHOT','Malformed or incomplete Zstandard session header.');
 }finally{
  input.destroy();
  await closed;
 }
 if(size>inputLimit&&input.bytesRead===inputLimit)
  fail('RECORD_TOO_LARGE','Session header not found within the compressed input limit.',{limit_bytes:inputLimit});
 if(length)fail('INCOMPLETE_SNAPSHOT','Incomplete first JSONL record; retry after the writer finishes.');
 return undefined;
}
export function headerFromRow(file,first) {
 const harness=file.endsWith('.zstd')?'dsh':file.endsWith('/wire.jsonl')?'kimi':isAgyTranscript(file)?'agy':'codex';
 const meta=harness==='dsh'?first:harness==='kimi'?kimiHeader(file,first):harness==='agy'?agyHeader(file,first):first?.payload;
 if(harness==='dsh' && (first?.type!=='session'||![3,4].includes(first.version)))fail('INVALID_SNAPSHOT','Unsupported DSH header; expected v3 or v4.');
 if(!meta?.id || (harness==='codex'&&first?.type!=='session_meta'))fail('INVALID_HEADER','Session identity is missing.');
 return {harness,meta};
}
export function fullHeader(file,size) {
 const iterator=sourceRows(file,{end:size,chunkSize:HEADER_CHUNK});
 try {return headerFromRow(file,iterator.next().value?.row);}finally{iterator.return();}
}
export async function header(file,stat=fs.statSync(file)) {
 if(!stat.isFile())fail('NOT_A_FILE','Provide an exact session file, not a directory.');
 const size=Number(stat.size);
 return isCompressed(file)?headerFromRow(file,await compressedFirstRow(file,size)):fullHeader(file,size);
}
