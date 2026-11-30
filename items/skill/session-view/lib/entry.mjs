import fs from 'node:fs';
import path from 'node:path';
import {cli, errorFormat, ViewError} from './session_view.mjs';
import {CursorError} from './session_cursors.mjs';
import {renderError} from './session_render.mjs';

// The builder writes these five machine-specific roots as data. A test or
// developer can continue to use the existing explicit homes override.
function configuredHomes() {
 const file=process.env.SV_SLICE_HOMES_JSON ?? new URL('../config/homes.json',import.meta.url);
 const homes=JSON.parse(fs.readFileSync(file,'utf8'));
 const required=['codex','dsh','kimi','state','cache'];
 const allowed=new Set([...required,'agy']);
 const actual=homes && typeof homes==='object' && !Array.isArray(homes) ? Object.keys(homes) : null;
 if(!actual || !required.every(k=>actual.includes(k)) || actual.some(k=>!allowed.has(k))
    || actual.some(k=>typeof homes[k]!=='string' || !path.isAbsolute(homes[k]) || path.normalize(homes[k])!==homes[k])) {
  throw new Error('INVALID_HOMES_CONFIG');
 }
 return homes;
}

try {
 console.log(await cli(process.argv.slice(2),configuredHomes(),process.env));
} catch(e) {
 const format=errorFormat(process.argv.slice(2));
 console.error(renderError(e instanceof ViewError || e instanceof CursorError
  ? {error:e.code,message:e.message,...e.details}
  : {error:'READ_FAILED',message:'Unreadable file, invalid configuration/index or unsupported record structure; no partial page emitted.'},format));
 process.exitCode=1;
}
