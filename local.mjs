import {readFileSync,writeFileSync,renameSync,lstatSync,unlinkSync,statSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {listModels, DEFAULT_SUMMARY, isModel} from './recovery.mjs';
export const readJSON = path=>JSON.parse(readFileSync(path,'utf8'));
export const base = port=>'http://127.0.0.1:'+port+'/v1';
export function atomic(path,data,previous,mode=0o600) {
  const tmp=path+'.'+randomUUID()+'.tmp';
  try {
    writeFileSync(tmp,data,{flag:'wx',mode});
    if(previous!==undefined && readFileSync(path,'utf8')!==previous) throw Error('conflict');
    renameSync(tmp,path);
  } finally {try{unlinkSync(tmp);}catch{}}
}
export const writableSettings = (cfg,root) => readJSON(join(cfg,'plugins.json')).plugins?.find(p=>p.spec===root && !p.off);
export function gateway(cfg) {
  const {pid,addr}=readJSON(join(cfg,'gateway.json'));
  const m=/^127\.0\.0\.1:(\d{1,5})$/.exec(addr);
  if(!m || Number(m[1])<1 || Number(m[1])>65535 || !Number.isSafeInteger(pid) || pid<=0) throw Error('gateway');
  process.kill(pid,0);
  return {pid,port:Number(m[1])};
}
export function fileTag(p) {
  const st=statSync(p);return [st.ino,st.mtimeMs,st.size].join('/');
}
// Change only a known loopback /v1 URL in the existing Magpie table. Leave all
// other providers, URL paths, profile data, comments and credentials verbatim.
export function editConnection(txt,from,to,attach) {
  if(from===to || ![from,to].every(n=>Number.isSafeInteger(n) && n>0 && n<65536)) throw Error('port');
  const rows=txt.split('\n');
  let top=true, selected=false, inside=false, index=-1, old;
  for(let i=0;i<rows.length;i++) {
    const row=rows[i];
    if(/^\s*\[/.test(row)) {top=false;inside=/^\s*\[model_providers\.magpie\]\s*(?:#.*)?$/.test(row);}
    if(top && /^\s*model_provider\s*=\s*["']magpie["']\s*(?:#.*)?$/.test(row)) selected=true;
    const match=inside && /^\s*base_url\s*=\s*["'](http:\/\/127\.0\.0\.1:\d+\/v1)\/?["']\s*(?:#.*)?$/.exec(row);
    if(!match) continue;
    if(index!==-1) throw Error('ambiguous');
    index=i; old=match[1];
  }
  if(index<0 || (attach && !selected)) return {result:'disconnected',text:txt};
  if(old===base(to)) return {result:'ready',text:txt};
  if(old!==base(from)) return {result:'manual',text:txt};
  rows[index]=rows[index].replace(base(from),base(to));
  return {result:'changed',text:rows.join('\n')};
}
export function connect(path,from,to,attach) {
  const meta=lstatSync(path);
  if(!meta.isFile() || meta.nlink!==1 || meta.uid!==process.getuid()) throw Error('config');
  const txt=readFileSync(path,'utf8');
  const change=editConnection(txt,from,to,attach);
  if(change.result==='changed') atomic(path,change.text,txt,meta.mode&0o700);
  return change.result;
}
export function loadOptions(cfg,codex,entry,cache) {
  const path=join(codex,'magpie-models.json'), providers=join(cfg,'providers.json'), settings=join(cfg,'settings.json');
  const flags=existsSync(settings)?readJSON(settings):{};
  const options=entry?.options||{};
  const asked=options.fallback??DEFAULT_SUMMARY;
  const selected=isModel(asked)?asked:'';
  let issue='',models=[];
  try {
    const key=[fileTag(path),fileTag(providers)].join(' ');
    if(cache.key!==key) {
      const all=readJSON(providers).providers;
      const src=all.find(p=>p.id==='agentrouter');
      cache.native=!!src?.nativeCompaction;
      cache.models=listModels(readJSON(path).models,all);
      cache.key=key;
    }
    models=cache.models;
    if(flags.codexCompactModel) issue='global';
    else if(cache.native) issue='native';
    else if(!models.some(m=>m.id===selected)) issue='model';
  } catch {issue='catalog';}
  return {enabled:!!entry, retryOutput:options.retryOutput!==false,limitImages:options.limitImages!==false,retryCompact:options.retryCompact!==false,
    fallback:issue?'':selected,selected,issue,models};
}
