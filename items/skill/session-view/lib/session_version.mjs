/** Fingerprint the actual implementation, including uncommitted local edits. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export const sources=['session_view.mjs','session_cursors.mjs','dsh_snapshot.mjs','session_version.mjs','session_stream.mjs','session_events.mjs','session_cache.mjs','session_render.mjs','session_kimi.mjs','session_agy.mjs'];
export function implementationInfo(dir=path.dirname(fileURLToPath(import.meta.url))) {
 const hash=crypto.createHash('sha256');
 for(const file of sources){const bytes=fs.readFileSync(path.join(dir,file));hash.update(file+'\0'+bytes.length+'\0');hash.update(bytes);}
 return {name:'session-view',implementation_id:'sha256:'+hash.digest('hex'),node:process.version};
}
