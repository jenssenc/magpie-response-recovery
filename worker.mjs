import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {mkdirSync,unlinkSync} from 'node:fs';
import {createRelay} from './transport.mjs';
import {atomic,connect,fileTag,gateway,loadOptions,readJSON,writableSettings} from './local.mjs';

const root=dirname(fileURLToPath(import.meta.url));
const cfg=dirname(dirname(root)),codex=join(homedir(),'.codex');
const config=join(codex,'config.toml');
const data=join(cfg,'response-recovery');
const heartbeat=join(data,'worker.json'),history=join(data,'recent.json');
const page=join(root,'page','state.css');
const optionsFile=join(root,'install.json');
const {port,magpiePort}=readJSON(optionsFile);
if(cfg!==join(homedir(),'.config','magpie') || (process.env.CODEX_HOME && process.env.CODEX_HOME!==codex) ||
    !Number.isSafeInteger(port) || port<1024 || port>65535 || port===magpiePort ||
    gateway(cfg).port!==magpiePort || !writableSettings(cfg,root)) process.exit(1);
mkdirSync(data,{recursive:true,mode:0o700});
let prefs={enabled:false},cache={},state='waiting',prevCSS='',configTag='',lastBeat=0,misses=0,disabledSince=0,active=0;
let last={},lastTraffic=0,drained=0,since=Date.now(),bridge,closeAt=0;
const writes=[];
try {const prev=readJSON(history);if(prev && typeof prev==='object') last=prev;} catch {}
function publish() {
  const {retryOutput,limitImages,retryCompact,selected,models,issue}=prefs;
  const pub={retryOutput,limitImages,retryCompact,selected,models,issue,state,last,port,magpiePort,since,lastTraffic};
  const css=':root{--recovery:"'+encodeURIComponent(JSON.stringify(pub))+'"}\n';
  if(prevCSS===css) return;
  try {atomic(page,css);prevCSS=css;} catch {}
}
function record(entry) {
  last[entry.kind]=entry;
  try{atomic(history,JSON.stringify(last));}catch{}
  publish();
}
function restore() {
  try {connect(config,port,magpiePort,false);return true;} catch{return false;}
}
function stop() {
  if(closeAt) return;
  closeAt=Date.now(); prefs={enabled:false};
  restore();
  try {if(readJSON(heartbeat).pid===process.pid) unlinkSync(heartbeat);} catch {}
  bridge.close(()=>process.exit(0));
}
function sync() {
  if(closeAt) return;
  const now=Date.now();
  let entry,installer;
  try {
    if(gateway(cfg).port!==magpiePort) throw Error('changed');
    entry=writableSettings(cfg,root);
    try {installer=readJSON(optionsFile);}catch{}
    if(!installer || installer.port!==port || installer.magpiePort!==magpiePort) entry=null;
    misses=0;
  } catch {
    if(++misses<5) return;
    if(!active) {stop();return;}
    entry=null;
  }
  try {
    if(!entry || !installer?.attach) {
      // A disabled plugin restores only the address it owns. Previously open
      // sessions may still hold it, so serve unchanged traffic while they drain.
      prefs={enabled:false};state='off';configTag='';
      if(!disabledSince) {if(!restore()) return; disabledSince=now;}
      if(!active && (!entry || installer?.retire) && now-Math.max(disabledSince,drained)>20000) {stop();return;}
    } else {
      disabledSince=0;
      prefs=loadOptions(cfg,codex,entry,cache);
      const stamp=fileTag(config);
      if(stamp!==configTag || state!=='ready') {
        while(writes.length && now-writes[0]>60000) writes.shift();
        if(writes.length>=3) state='paused';
        else {
          state=connect(config,magpiePort,port,true);
          if(state==='changed') {writes.push(now);state='ready';}
          configTag=fileTag(config);
        }
      }
    }
  } catch {state='unavailable';prefs={enabled:false};}
  if(now-lastBeat>4500) {
    try {atomic(heartbeat,JSON.stringify({pid:process.pid,port,magpiePort,state,active,since}));lastBeat=now;} catch {}
  }
  publish();
}
bridge=createRelay({magpiePort,options:()=>prefs,record,traffic:()=>{lastTraffic=Date.now();}});
bridge.on('request',(_req,res)=>{active++;res.on('close',()=>{active--;drained=Date.now();});});
bridge.once('error',()=>process.exit(1));
bridge.listen({host:'127.0.0.1',port,exclusive:true},()=>{
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
  sync();setInterval(sync,1800).unref();
});
