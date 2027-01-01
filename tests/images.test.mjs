import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {gzipSync, gunzipSync} from 'node:zlib';
import {fitToolImages} from '../recovery.mjs';
import {createRelay,compactRetryMs} from '../transport.mjs';
const model='agentrouter/gpt-6.3-astra';
const text={type:'input_text',text:'image path and status'};
const parts=n=>Array.from({length:n},(_,i)=>({type:'input_image',image_url:'data:image/png;base64,'+Buffer.from('test-'+i).toString('base64'),detail:'high'}));
const user=n=>({type:'message',role:'user',content:[text,...parts(n)]});
const result=(n,k=1)=>({type:k===1?'function_call_output':'custom_tool_call_output',call_id:'c'+k,output:[text,...parts(n),text]});
const sample=(n=52)=>({model,store:false,input:[user(13),result(2),result(n-21,2),result(6,3),{type:'message',role:'user',content:[text]}]});
const count=body=>body.input.reduce((sum,it)=>sum+(it.content??it.output??[]).filter(p=>p.type==='input_image').length,0);

test('50 images are valid, only the oldest excess inline tool images are omitted',()=>{
  for(const n of [0,1,46,49,50])assert.equal(fitToolImages({model,input:[user(n)]}),undefined);
  for(const n of [51,52,57,80]) {
    const initial=sample(n),saved=structuredClone(initial),limited=fitToolImages(initial);
    assert.equal(limited.total,n);assert.equal(limited.omitted,n-50);assert.equal(count(limited.body),50);
    assert.deepEqual(initial,saved);assert.equal(limited.body.input.length,initial.input.length);
    for(const i of [0,3,4])assert.equal(limited.body.input[i],initial.input[i]);
    for(const i of [1,2]) {
      assert.equal(limited.body.input[i].call_id,initial.input[i].call_id);
      assert.equal(limited.body.input[i].output[0],text);assert.equal(limited.body.input[i].output.at(-1),text);
    }
    assert.equal(limited.body.input[1].output[1].type,'input_text');
    if(n===51)assert.equal(limited.body.input[1].output[2],initial.input[1].output[2]);
    assert.equal(fitToolImages(limited.body),undefined);
  }
});
test('never remove user inputs, remote resources, unknown parts or the newest tool group',()=>{
  const remote={...result(1),output:[{type:'input_image',image_url:'https://example.invalid/demo'}]};
  for(const input of [[user(52)],[user(45),result(6)],[user(45),remote,result(5,2)],[user(45),{...result(6),call_id:''},result(2,2)]]) {
    const original={model,input};const r=fitToolImages(original);assert.equal(r.omitted,0);assert.equal(r.body,original);
  }
  const b=sample();b.input.unshift({type:'custom_tool_call_output',call_id:'old',output:'data:image/jpeg;base64,not-an-image'});
  assert.equal(fitToolImages(b).body.input[0],b.input[0]);
});
const trigger={type:'compaction_trigger'};
const compact=(n=160)=>{const body=sample(n);body.input.push(trigger);return body;};
test('V2 compaction keeps all user images, latest group, existing summary and trigger',()=>{
  const b=compact();b.input.unshift({type:'compaction',encrypted_content:'magpie1:b2s='});
  const saved=structuredClone(b),r=fitToolImages(b);
  assert.deepEqual(b,saved);assert.equal(r.total,160);assert.equal(r.omitted,110);assert.equal(count(r.body),50);
  for(const i of [0,1,4,5,6])assert.equal(r.body.input[i],b.input[i]);
  assert.equal(r.body.input.at(-1),trigger);
  assert.equal(fitToolImages(compact(50)),undefined);
  const allProtected={model,input:[user(45),result(6),trigger]};
  assert.equal(fitToolImages(allProtected).body,allProtected);
});
test('exclude different models, stateful requests, malformed triggers and sealed compaction',()=>{
  const b=sample();
  for(const extra of [{model:'agentrouter/other'},{model:'xingchiapi/gpt-6.1-sol'},{model:'group/a'},{store:true},{previous_response_id:'prev'},{background:true},
    {input:[trigger,...b.input]},{input:[...b.input,trigger,trigger]},
    {input:[{type:'compaction_summary',encrypted_content:'sealed'},...b.input,trigger]}])
    assert.equal(fitToolImages({...b,...extra}),undefined);
});
test('summary timeout leaves room for Magpie and respects time already spent by Codex',()=>{
  for(const elapsed of [0,18000,42000,54000])assert.ok(compactRetryMs(elapsed)>240000);
  for(const elapsed of [0,179123.5,294999,295000])assert.ok(elapsed+compactRetryMs(elapsed)<=295000);
  assert.equal(compactRetryMs(301000),0);
});

async function listen(server){server.listen(0,'127.0.0.1');await once(server,'listening');return server.address().port;}
async function post(port,body,extra={}) {
  const raw=gzipSync(JSON.stringify(body));
  return await new Promise((resolve,reject)=>{
    const req=request({method:'POST',host:'127.0.0.1',port,path:'/v1/responses',agent:false,headers:{'user-agent':'codex_test','content-type':'application/json','content-encoding':'gzip','content-length':String(raw.length),'idempotency-key':'same',...extra}},async res=>{
      let data='';for await(const chunk of res)data+=chunk;resolve([res.statusCode,data]);
    });req.on('error',reject);req.end(raw);
  });
}
test('transport trims before a single send, keeps idempotency and does not retry unrelated 400s',async t=>{
  const received=[],events=[];let cfg={enabled:true,limitImages:true,retryOutput:true,retryCompact:true,fallback:'xingchiapi/gpt-6.1-sol'};
  const upstream=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);const raw=Buffer.concat(chunks);const enc=req.headers['content-encoding'];
    const b=JSON.parse(enc==='gzip'?gunzipSync(raw):raw);received.push([b.model,count(b),enc,req.headers['idempotency-key']]);
    const ok=count(b)===50;
    res.writeHead(ok?200:400,{'content-type':'application/json'});
    res.end(ok?'{}':'{"error":{"code":"30000","message":"Invalid request"}}');
  });
  t.after(()=>upstream.close());const magpiePort=await listen(upstream);
  const proxy=createRelay({magpiePort,options:()=>cfg,record:e=>events.push(e)});t.after(()=>proxy.close());const port=await listen(proxy);
  assert.equal((await post(port,sample()))[0],200);assert.deepEqual(received[0],[model,50,undefined,'same']);
  assert.equal(events[0].omitted,2);assert.equal(events[0].total,52);assert.equal(events[0].kind,'images');
  assert.doesNotMatch(JSON.stringify(events),/base64|image path|call_id/);
  assert.equal((await post(port,sample(50)))[0],200);assert.equal(received[1][2],'gzip');
  assert.equal((await post(port,sample(46)))[0],400);
  assert.equal((await post(port,sample(),{'x-magpie-account':'manual'}))[0],400);
  cfg={...cfg,retryOutput:false};assert.equal((await post(port,sample(51)))[0],200);
  cfg={...cfg,limitImages:false};assert.equal((await post(port,sample()))[0],400);
  assert.equal(received.length,6);assert.equal(events.length,2);assert.ok(received.every(([name])=>name===model));
});

const fallback='xingchiapi/gpt-6.1-sol';
const refusal=JSON.stringify({error:{code:'30000',message:'Invalid request'}});
const success=JSON.stringify({status:'completed',output:[{type:'compaction',encrypted_content:'magpie1:b2s='}]});
async function summaryServer(t,handle) {
  const events=[],received=[],cfg={enabled:true,limitImages:true,retryCompact:true,fallback};
  const upstream=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req) chunks.push(c);
    const raw=Buffer.concat(chunks),b=JSON.parse(req.headers['content-encoding']==='gzip'?gunzipSync(raw):raw);
    received.push(b);res.setHeader('content-type','application/json');
    if(b.model===model) {res.statusCode=400;res.end(refusal);return;}
    handle(res);
  });
  t.after(()=>upstream.close());const magpiePort=await listen(upstream);
  const proxy=createRelay({magpiePort,options:()=>cfg,record:e=>events.push(e)});
  t.after(()=>proxy.close());const port=await listen(proxy);
  return {events,received,port,cfg};
}
test('compressed V2 primary and fallback share prepared input, with independent opt-outs',async t=>{
  const {events,received,port,cfg}=await summaryServer(t,res=>res.end(success));
  assert.deepEqual(await post(port,compact()),[200,success]);
  assert.deepEqual(received.map(b=>[b.model,count(b)]),[[model,50],[fallback,50]]);
  assert.deepEqual(received[0].input,received[1].input);assert.deepEqual(received[1].input.at(-1),trigger);
  assert.equal(events[0].compact,true);assert.equal(events[0].omitted,110);assert.equal(events.at(-1).state,'recovered');
  assert.doesNotMatch(JSON.stringify(events),/base64|image path|call_id/);
  cfg.retryCompact=false;
  assert.deepEqual(await post(port,compact(151)),[400,refusal]);
  assert.deepEqual(received.slice(2).map(b=>[b.model,count(b)]),[[model,50]]);
  cfg.retryCompact=true;cfg.limitImages=false;
  assert.deepEqual(await post(port,compact(152)),[200,success]);
  assert.deepEqual(received.slice(3).map(b=>[b.model,count(b)]),[[model,152],[fallback,152]]);
});
test('a pending retry cannot be duplicated after three minutes, then cools down from completion',async t=>{
  const now=Date.now();let elapsed=0;t.mock.method(Date,'now',()=>now+elapsed);
  const ready=Promise.withResolvers();
  const {events,received,port}=await summaryServer(t,res=>ready.resolve(res));
  const first=post(port,compact());const reply=await ready.promise;
  elapsed=185000;
  assert.deepEqual(await post(port,compact()),[400,refusal]);assert.equal(events.at(-1).state,'duplicate');
  reply.end(success);assert.deepEqual(await first,[200,success]);
  elapsed+=179000;
  assert.deepEqual(await post(port,compact()),[400,refusal]);assert.equal(events.at(-1).state,'duplicate');
  assert.equal(received.filter(b=>b.model===fallback).length,1);
});
test('timeout retains the primary error and reports why the retry ended',async t=>{
  const timer=new AbortController();
  t.mock.method(AbortSignal,'timeout',()=>timer.signal);
  const {port,events}=await summaryServer(t,()=>timer.abort());
  assert.deepEqual(await post(port,compact()),[400,refusal]);
  assert.equal(events.at(-1).state,'failed');assert.equal(events.at(-1).reason,'timeout');
});
test('a successful trimmed summary is streamed unchanged and attributed to the primary',async t=>{
  const events=[],upstream=createServer(async(req,res)=>{
    const chunks=[];for await(const c of req)chunks.push(c);
    const b=JSON.parse(Buffer.concat(chunks));assert.equal(b.model,model);assert.equal(count(b),50);
    res.setHeader('content-type','application/json');res.end(success);
  });
  t.after(()=>upstream.close());const magpiePort=await listen(upstream);
  const proxy=createRelay({magpiePort,options:()=>({enabled:true,retryCompact:true,fallback}),record:e=>events.push(e)});
  t.after(()=>proxy.close());assert.deepEqual(await post(await listen(proxy),compact()),[200,success]);
  assert.equal(events.length,2);assert.equal(events.at(-1).state,'primary');assert.equal(events.at(-1).used,model);
});
test('client cancellation propagates to a pending summary instead of waiting for the timeout',async t=>{
  const ready=Promise.withResolvers();
  const {port,events,received}=await summaryServer(t,res=>ready.resolve(res));
  const data=JSON.stringify(compact());
  const req=request({method:'POST',host:'127.0.0.1',port,path:'/v1/responses',agent:false,headers:{'user-agent':'codex_test','content-type':'application/json','content-length':Buffer.byteLength(data)}});
  req.on('error',()=>{});req.end(data);
  const closed=once(await ready.promise,'close');req.destroy();await closed;
  assert.equal(events.at(-1).state,'cancelled');assert.equal(received.length,2);
});
