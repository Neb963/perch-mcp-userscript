import {readFileSync,existsSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
for (const path of ['todo.md','memory.md','learned.md']) {
  const content=readFileSync(path,'utf8');
  if(!content.startsWith('# ') || /^(<{7}|={7}|>{7})(?: |$)/m.test(content)) throw new Error('Invalid handoff document: '+path);
  if(Buffer.byteLength(content)>8192) throw new Error('Handoff exceeds 8 KiB: '+path);
  for(const match of content.matchAll(/\]\(([^\s)]+)\)/g)){
    const link=match[1];
    if(/^(?:https?:\/\/|#)/.test(link))continue;
    const target=resolve(dirname(path),decodeURIComponent(link.split('#')[0]));
    if(!existsSync(target))throw new Error('Broken local link: '+path+' -> '+link);
  }
}
console.log('Handoff structure and local links verified; not release qualification.');
