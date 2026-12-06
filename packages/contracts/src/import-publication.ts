import type {BrowserToolArgs} from './development-v2.js';
import type {ResultPublication} from './operations-v2.js';
import {assertNoFilePathConflicts} from './paths.js';
import {ToolError} from './errors.js';

type Generators=BrowserToolArgs<'fetch_generator'>['generators'];
const receiptName='perch-receipt.json';
const archiveName='perch-revisions/';
const archivePath=/^perch-revisions\/([a-f0-9]{64})\/(manifest\.json|files\/(.+))$/;
const importPath=/^imports\/([a-z0-9][a-z0-9-]{0,119})\/(.+)$/;
const sourcePath=(path:string)=>path==='main.pjs'||path==='index.html'||path.startsWith('src/');

/** Identical current and archived bytes need only one digest on the wire. */
export function compactImportPublication(generators:Generators,writes:ResultPublication['writes']):ResultPublication|undefined {
  if(!matchesImportPublication(generators,writes))return;
  const current:ResultPublication['writes']=[],archives=new Map<string,string>();
  for(const entry of writes){
    const [,slug,suffix]=importPath.exec(entry[0])!;
    const archive=archivePath.exec(suffix!);
    if(archive)archives.set(slug!,archive[1]!);
    else current.push(entry);
  }
  return {writes:current,archives:[...archives].sort(([a],[b])=>a<b?-1:a>b?1:0)};
}

export function expandImportPublication(publication:ResultPublication):ResultPublication['writes']|undefined {
  const archives=new Map(publication.archives);
  if(!publication.archives||archives.size!==publication.archives.length)return;
  const used=new Set<string>(),writes:ResultPublication['writes']=[];
  for(const [path,digest] of publication.writes){
    const parsed=importPath.exec(path);
    if(!parsed)return;
    const slug=parsed[1]!,suffix=parsed[2]!,archive=archives.get(slug);
    if(!archive||suffix!==receiptName&&!sourcePath(suffix))return;
    const leaf=suffix===receiptName?'manifest.json':'files/'+suffix;
    writes.push([path,digest],['imports/'+slug+'/'+archiveName+archive+'/'+leaf,digest]);
    used.add(slug);
  }
  return used.size===archives.size?writes:undefined;
}

/** An import stages one current view and one immutable copy per admitted slug. */
export function matchesImportPublication(generators:Generators,writes:readonly (readonly [string,string])[]):boolean {
  try{assertNoFilePathConflicts(writes.map(([path])=>path));}
  catch(error){if(error instanceof ToolError)return false;throw error;}
  const groups=new Map(generators.map(({slug,paths})=>[slug,{
    paths,current:new Map<string,string>(),archived:new Map<string,string>(),snapshot:undefined as string|undefined,
  }]));
  if(groups.size!==generators.length)return false;
  for(const [path,digest] of writes){
    const parsed=importPath.exec(path);
    const group=parsed&&groups.get(parsed[1]!);
    if(!parsed||!group)return false;
    const suffix=parsed[2]!;
    if(suffix.startsWith(archiveName)){
      const archive=archivePath.exec(suffix);
      if(!archive||group.snapshot!==undefined&&group.snapshot!==archive[1])return false;
      group.snapshot=archive[1];
      const source=archive[3];
      if(source!==undefined&&!sourcePath(source))return false;
      group.archived.set(source??receiptName,digest);
    }else{
      if(suffix!==receiptName&&!sourcePath(suffix))return false;
      group.current.set(suffix,digest);
    }
  }
  for(const {paths,current,archived} of groups.values()){
    if(!current.has(receiptName)||current.size!==archived.size)return false;
    if([...current].some(([name,hash])=>archived.get(name)!==hash))return false;
    if(paths){
      if(current.size!==paths.length+1||paths.some(path=>!sourcePath(path)||!current.has(path)))return false;
    }else if(!current.has('main.pjs')||!current.has('index.html'))return false;
  }
  return true;
}
