import assert from 'node:assert/strict';
import test from 'node:test';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {gzipSync, gunzipSync} from 'node:zlib';
import {fitToolImages} from '../recovery.mjs';
import {createRelay} from '../transport.mjs';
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
test('exclude different models, stateful requests and V2 compaction',()=>{
  const b=sample();
  for(const extra of [{model:'agentrouter/other'},{model:'xingchiapi/gpt-6.1-sol'},{model:'group/a'},{store:true},{previous_response_id:'prev'},{background:true},{input:[...b.input,{type:'compaction_trigger'}]}])
    assert.equal(fitToolImages({...b,...extra}),undefined);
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
