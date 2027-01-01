import http from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import * as zlib from 'node:zlib';
import {requestKind, fitToolImages, compactError, compactRetry, replyRetry, incomplete, safeOutput, unfinishedText, retryResult, validSummary} from './recovery.mjs';
import {frames, bodyOf, OutputGate, combined} from './stream.mjs';

const host='127.0.0.1';
const MAX_BODY=48*1024*1024;
const MAX_REPLY=12*1024*1024;
// Magpie can wait 240 s for a summary, then return a local one. Codex's
// default 300 s idle budget covers BOTH attempts, including the first failure.
export function compactRetryMs(elapsedMs) {
  return Math.max(0,Math.min(255000,295000-Math.ceil(elapsedMs)));
}
const blockedHeaders=['host','connection','keep-alive','transfer-encoding','upgrade','proxy-authorization','proxy-authenticate','te','trailer','expect'];
function headers(source, drop=[]) {
  const h={...source};
  for (const key of [...blockedHeaders,...drop]) delete h[key];
  return h;
}
export function unpack(raw, coding='identity', limit=MAX_BODY) {
  const decoder={gzip:zlib.gunzipSync,br:zlib.brotliDecompressSync,deflate:zlib.inflateSync,zstd:zlib.zstdDecompressSync}[coding];
  if(!coding || coding==='identity') return raw;
  if(!decoder) throw Error('encoding');
  return decoder(raw,{maxOutputLength:limit});
}
async function read(stream, limit=MAX_REPLY) {
  let size=0;const chunks=[];
  for await(const chunk of stream) {
    size+=chunk.length;
    if(size>limit) throw Error('size');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,size);
}
function writeHead(res, upstream, changes={}) {
  res.writeHead(upstream.statusCode,{...headers(upstream.headers,['content-length']),...changes});
}
async function write(res, chunk, signal) {
  if (signal.aborted) throw Error('gone');
  if (chunk && !res.write(chunk)) await once(res,'drain',{signal});
}
function forward(port,req,signal,buffer,change='') {
  const h=headers(req.headers,buffer?['content-length','accept-encoding',
    ...(change?['content-encoding','content-md5','content-digest','digest']:[]),
    ...(change==='retry'?['idempotency-key']:[])]:[]);
  if(buffer) {
    h['content-length']=String(buffer.length);
    h['accept-encoding']='identity';
  }
  return new Promise((resolve,reject)=>{
    // The only destination is this Mac's original Magpie listener. No system
    // proxy, redirect following, reauthentication or client identity overrides.
    const out=http.request({host,port,path:req.url,method:req.method,headers:h,signal,agent:false},resolve);
    out.on('error',reject);
    if (buffer) out.end(buffer); else req.pipe(out);
  });
}
function noBrowser(req, port) {
  const h=req.headers;
  return req.socket.remoteAddress===host && h.host===host+':'+port && !h.origin && !h.forwarded &&
    !h['x-forwarded-for'] && !h['sec-fetch-mode'] && !h['access-control-request-method'] && !h['x-real-ip'] &&
    ['POST','GET','HEAD','DELETE'].includes(req.method) && /^\/v1\/[a-z0-9_-]+(?:\/[a-zA-Z0-9._~-]+)*(?:\?[^#]*)?$/.test(req.url) && !req.url.includes('..');
}
function parseResponse(buf,h) {
  try {return bodyOf(unpack(buf,h['content-encoding'],MAX_REPLY),h['content-type']);}
  catch {return undefined;}
}
function dedupKey(body, kind, req) {
  const id=req.headers.session_id || req.headers['session-id'] || body.prompt_cache_key || '';
  return createHash('sha256').update(JSON.stringify([id,body.model,kind,body.input])).digest('hex');
}
export function createRelay({magpiePort,options,record=()=>{},traffic=()=>{}}) {
  if(!Number.isInteger(magpiePort) || magpiePort<1 || magpiePort>65535) throw Error('port');
  const recent=new Map();
  return http.createServer({requestTimeout:300000,headersTimeout:20000},(req,res)=>{
    const started=performance.now();
    const controller=new AbortController(),signal=controller.signal;
    res.on('close',()=>{if(!res.writableEnded) controller.abort();});
    const run=async()=>{
      if (!noBrowser(req,res.socket.localPort)) {res.writeHead(403); res.end();return;}
      const path=req.url.split('?')[0];
      const cfg=options();
      const relay=async upstream=>{writeHead(res,upstream);await pipeline(upstream,res,{signal});};
      const size=Number(req.headers['content-length']);
      const passthrough=async()=>relay(await forward(magpiePort,req,signal));
      if(!cfg.enabled || req.method!=='POST' || path!=='/v1/responses' || !Number.isSafeInteger(size) || size<=0 || size>MAX_BODY ||
          req.headers['x-magpie-account'] || req.headers['x-magpie-model'] ||
          !/codex/i.test([req.headers.originator,req.headers['user-agent']].join(' '))) return passthrough();
      const raw=await read(req,MAX_BODY);
      let body,kind='',images,payload=raw;
      try {
        body=JSON.parse(unpack(raw,req.headers['content-encoding']).toString('utf8'));
        if(cfg.limitImages!==false) images=fitToolImages(body);
        if(images?.omitted) {
          payload=Buffer.from(JSON.stringify(images.body));
          body=images.body;
        }
        kind=requestKind(body,cfg);
      } catch { images=undefined;payload=raw;kind=''; }
      const original=await forward(magpiePort,req,signal,payload,images?.omitted?'prepare':'');
      if(kind || images) traffic();
      if(images) {
        try {record({time:Date.now(),kind:'images',state:images.omitted?'trimmed':'protected',model:body.model,
          compact:body.input.at(-1)?.type==='compaction_trigger',total:images.total,omitted:images.omitted,status:original.statusCode});} catch {}
      }
      if(!kind) return relay(original);
      const status=original.statusCode;
      const isSse=original.headers['content-type']?.includes('text/event-stream');
      const event=(state,detail={})=>{
        try {record({time:Date.now(),kind,state,model:body.model,used:kind==='compact'?cfg.fallback:body.model,status,...detail});} catch {}
      };
      const attempt=async(prefix='')=>{
        const current=options();
        if(signal.aborted || !current.enabled || requestKind(body,current)!==kind || (kind==='compact' && cfg.fallback!==current.fallback)) return;
        const key=dedupKey(body,kind,req),now=Date.now();
        for(const [k,at] of recent) if(now-at>180000) recent.delete(k);
        if(recent.has(key) || recent.size>=256) {event('duplicate');return;}
        const budget=kind==='compact'?compactRetryMs(performance.now()-started):200000;
        if(!budget) {event('failed',{reason:'timeout'});return;}
        // A long summary can exceed the deduplication window. Keep its slot
        // until the request finishes, then start the cooldown.
        recent.set(key,Infinity);
        const timeout=AbortSignal.timeout(budget);
        event('retry');
        try {
          const next=kind==='compact'?compactRetry(body,cfg.fallback):replyRetry(body,prefix);
          const retrySignal=AbortSignal.any([signal,timeout]);
          const answer=await forward(magpiePort,req,retrySignal,Buffer.from(JSON.stringify(next)),'retry');
          const buf=await read(answer);
          if(retrySignal.aborted) throw Error('cancelled');
          const r=parseResponse(buf,answer.headers);
          const valid=answer.statusCode===200 && (kind==='compact'?validSummary(r):retryResult(r,!!prefix));
          if(!valid) {event('failed',{retryStatus:answer.statusCode,reason:incomplete(r)?'truncated':answer.statusCode===200?'invalid':''});return;}
          return {answer,buf,r};
        }catch{
          if(signal.aborted) event('cancelled');
          else event('failed',{reason:timeout.aborted?'timeout':'connection'});
        }finally{recent.set(key,Date.now());}
      };
      if(kind==='compact') {
        if(status===200 && images?.omitted) {
          await relay(original);
          event('primary',{used:body.model,total:images.total,omitted:images.omitted});return;
        }
        if(![400,502].includes(status)) return relay(original);
        const buf=await read(original);
        if(compactError(status,parseResponse(buf,original.headers))) {
          const retry=await attempt();
          if(retry && !signal.aborted) {
            writeHead(res,retry.answer);res.end(retry.buf);event('recovered',{retryStatus:200});return;
          }
        }
        writeHead(res,original);res.end(buf);return;
      }
      if(status!==200) return relay(original);
      if(!isSse) {
        if(!original.headers['content-type']?.includes('json') || Number(original.headers['content-length'])>MAX_REPLY) return relay(original);
        const buf=await read(original),result=parseResponse(buf,original.headers);
        if(incomplete(result) && safeOutput(result.output||[])) {
          const prefix=unfinishedText(result.output||[]);
          const retry=await attempt(prefix);
          if(retry && !signal.aborted) {
            res.writeHead(200,{...headers(retry.answer.headers,['content-encoding','content-length']),'content-type':'application/json'});
            res.end(JSON.stringify(combined(retry.r,prefix)));event('recovered',{retryStatus:200});return;
          }
        }
        writeHead(res,original);res.end(buf);return;
      }
      if(original.headers['content-encoding'] && original.headers['content-encoding']!=='identity') return relay(original);
      writeHead(res,original);res.flushHeaders();
      const gate=new OutputGate();
      let lastVisible=Date.now();
      for await(const frame of frames(original)) {
        if(gate.done) {if(!gate.wantRetry) await write(res,frame,signal);continue;}
        const output=gate.onFrame(frame);
        const now=Date.now();
        if(output) {
          await write(res,output,signal);
          if(frame.startsWith('data:') || frame.includes('\ndata:')) lastVisible=now;
        } else if(!gate.done && gate.hold.length && now-lastVisible>=8000) {
          // Report only real upstream activity. Do not hide an upstream stall.
          await write(res,gate.progress(),signal);lastVisible=now;
        }
      }
      if(!gate.wantRetry) {
        if(gate.skipped) event('unsafe');
        res.end(gate.flush());return;
      }
      // Keep this connection alive while waiting for the one recovery attempt.
      const timer=setInterval(()=>{if(!signal.aborted && !res.destroyed && !res.writableNeedDrain)res.write(gate.progress());},8000);
      try {
        const retry=await attempt(gate.prefix);
        if(signal.aborted) return;
        const result=retry && gate.recovered(retry.r);
        res.end(result || gate.original());
        if(result) event('recovered',{retryStatus:200});
        else if(retry) event('failed',{retryStatus:200});
      } finally {clearInterval(timer);}
    };
    run().catch(()=>{
      controller.abort();
      if(res.destroyed || res.writableEnded) return;
      if(res.headersSent) {res.destroy();return;}
      res.writeHead(502,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{code:'local_gateway_unavailable',message:'无法连接本机 Magpie，请检查网关。'}}));
    });
  });
}
