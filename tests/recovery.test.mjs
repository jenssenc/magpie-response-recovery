import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {gzipSync,zstdCompressSync} from 'node:zlib';
import {isModel,DEFAULT_SUMMARY,listModels,requestKind,compactRetry,replyRetry,compactError,validSummary,safeOutput,retryResult,joinText} from '../recovery.mjs';
import {editConnection} from '../local.mjs';
import {frames,eventOf,OutputGate,bodyOf} from '../stream.mjs';
import {unpack} from '../transport.mjs';

const primary='agentrouter/gpt-6.3-astra';
const config={enabled:true,retryOutput:true,retryCompact:true,fallback:DEFAULT_SUMMARY};
const user={type:'message',role:'user',content:[{type:'input_text',text:'toy'}]};
const base={input:[user],model:primary,stream:true,tools:[{type:'function',name:'noop'}],store:false,reasoning:{effort:'max'}};
const compact={...base,input:[user,{type:'compaction_trigger'}]};
const message=(text,status='completed')=>({type:'message',role:'assistant',id:'m',status,content:[{type:'output_text',text}]});
const tool=(status='incomplete')=>({type:'function_call',name:'noop',call_id:'c',id:'fc',arguments:'{}',status});
const resp=(items,status='completed')=>({id:'new',status,output:items,...(status==='incomplete'?{incomplete_details:{reason:'max_output_tokens'}}:{})});
const wire=(type,v={})=>'event: '+type+'\r\ndata: '+JSON.stringify({type,...v})+'\r\n\r\n';
const done=wire('response.completed',{response:resp([message('测试')])});
const terminal=item=>wire('response.incomplete',{response:resp([item],'incomplete')});

test('only AgentRouter V2 triggers may move to an approved fallback',()=>{
  assert.equal(requestKind(compact,config),'compact');
  assert.equal(requestKind(base,config),'output');
  for(const change of [{previous_response_id:'id'},{store:true},{model:'group/example'},{model:DEFAULT_SUMMARY},{background:true},
      {input:[{type:'compaction',encrypted_content:'provider-sealed'},...compact.input]}, {input:[...compact.input,user]}])
    assert.equal(requestKind({...compact,...change},config),'');
  assert.equal(requestKind(compact,{...config,retryCompact:false}),'');
  assert.equal(requestKind(base,{...config,retryOutput:false}),'');
  const b=compactRetry(compact,DEFAULT_SUMMARY);assert.equal(b.input,compact.input);assert.equal(b.model,DEFAULT_SUMMARY);
  assert.equal(compact.model,primary);assert.equal(compact.reasoning.effort,'max');
});
test('catalog strips private fields, excludes native, small, disabled and wildcard models',()=>{
  const item=(slug,window=400000)=>({slug,visibility:'list',context_window:window,display_name:'Sol · 星驰',instructions:'excluded'});
  const listed=listModels([item('hidden/a'),item('native/b'),item('group/c'),item('off/d'),item(primary),item('xingchiapi/small',160000),item(DEFAULT_SUMMARY),item(DEFAULT_SUMMARY)],
    [{id:'native',nativeCompaction:true},{id:'off',disabled:true},{id:'agentrouter'},{id:'xingchiapi',key:'excluded'}]);
  assert.deepEqual(listed,[{id:DEFAULT_SUMMARY,name:'Sol · 星驰',window:400000}]);
  for(const v of ['foo','x/*','../n','x/y?t=1','x/y,b/c','a/b/c','group/name','x/y:high'])assert.equal(isModel(v),false);
});
test('over-limit reply stays on primary and the original input is immutable',()=>{
  const b=replyRetry(base);assert.equal(b.model,primary);assert.equal(b.tools,base.tools);assert.equal(b.input.at(-1).role,'developer');
  const text=replyRetry(base,'prefix');assert.equal(text.model,primary);assert.equal(text.input.at(-2).role,'assistant');
  assert.equal(text.tools.length,0);assert.deepEqual(base.input,[user]);assert.equal(base.reasoning.effort,'max');
});
test('match the observed AgentRouter compact error; never redirect login, policy, rate or quota failures',()=>{
  const fixture={error:{message:'compaction: agentrouter answered the summary request 400 Bad Request: Invalid request. [code=30000]'}};
  assert.equal(compactError(400,fixture),true);
  for(const status of [401,403,404,429,500,503])assert.equal(compactError(status,fixture),false);
  for(const s of ['content_filter','policy','quota','billing','rate_limit','permission','safety']) assert.equal(compactError(400,{error:{...fixture.error,code:s}}),false);
  assert.equal(compactError(400,{error:{message:'field missing'}}),false);
});
test('only accept a successful portable Magpie summary',()=>{
  const item={type:'compaction',encrypted_content:'magpie1:VkFMSUQ='};
  assert.equal(validSummary(resp([item])),true);assert.equal(validSummary(resp([item],'incomplete')),false);
  assert.equal(validSummary(resp([{...item,encrypted_content:'not-portable'}])),false);assert.equal(validSummary(resp([message('not a compaction')])),false);
});
test('no action is replayed once delivered, including hosted tools',()=>{
  assert.equal(safeOutput([tool()]),true);
  for(const item of [tool('completed'),{type:'computer_call'},{type:'web_search_call'},{type:'mcp_call'},{type:'unknown'}])assert.equal(safeOutput([item]),false);
  assert.equal(retryResult(resp([tool('completed')]),true),false);
  assert.equal(retryResult(resp([{...tool('completed'),arguments:'unfinished{'}]),false),false);
});
test('normal text and tool streams pass unchanged',()=>{
  for(const item of [message('text'),tool('completed')]) {
    const g=new OutputGate();const chunks=[wire('response.output_item.added',{item}),wire('response.output_item.done',{item}),wire('response.completed',{response:resp([item])})];
    assert.equal(chunks.map(x=>g.onFrame(x)).join('')+g.flush(),chunks.join(''));assert.equal(g.wantRetry,undefined);
  }
});
test('incomplete tool cannot be delivered as complete, on success or on failed recovery',()=>{
  const item=tool();const g=new OutputGate();
  const chunks=[wire('response.output_item.added',{item}),wire('response.function_call_arguments.delta',{delta:'unusable'}),wire('response.output_item.done',{item}),terminal(item)];
  assert.equal(chunks.map(x=>g.onFrame(x)).join(''),'');assert.equal(g.wantRetry,true);
  const ok=g.recovered(resp([message('done')]));assert.match(ok,/response.completed/);assert.doesNotMatch(ok,/unusable|function_call/);
  assert.equal(g.recovered(resp([tool()],'incomplete')),undefined);
  const failed=g.original();assert.equal(failed,terminal(item));assert.doesNotMatch(failed,/response.output_item.done/);
});
test('long tool assembly sends progress without exposing arguments or completing the item',()=>{
  const g=new OutputGate();
  g.onFrame(wire('response.created',{response:{id:'resp_original'}}));
  g.onFrame(wire('response.output_item.added',{item:tool('in_progress')}));
  g.onFrame(wire('response.function_call_arguments.delta',{delta:'pending argument'}));
  const before=g.hold.slice();
  assert.deepEqual(eventOf(g.progress()),{type:'response.in_progress',response:{id:'resp_original',status:'in_progress'}});
  assert.deepEqual(g.hold,before);assert.equal(g.done,false);
});
test('a delivered progress message does not turn a truncated tool step into text-only mode',()=>{
  const g=new OutputGate(),comment={...message('Checking the file.'),phase:'commentary'};
  g.onFrame(wire('response.output_item.done',{item:comment}));
  g.onFrame(wire('response.output_item.added',{item:tool('in_progress')}));
  g.onFrame(wire('response.output_item.done',{item:tool()}));
  g.onFrame(wire('response.incomplete',{response:resp([comment,tool()],'incomplete')}));
  assert.equal(g.wantRetry,true);assert.equal(g.prefix,'');assert.equal(replyRetry(base,g.prefix).tools,base.tools);
  const next={...tool('completed'),call_id:'c_next',id:'fc_next'};
  const result=g.recovered(resp([next]));
  assert.deepEqual(bodyOf(Buffer.from(result),'text/event-stream').output,[comment,next]);
  assert.doesNotMatch(result,/"call_id":"c"/);
});
test('only the unfinished answer is joined after a complete progress message',()=>{
  const g=new OutputGate(),comment={...message('Preparing.'),phase:'commentary'},answer={...message('Answer: ','incomplete'),id:'m2'};
  g.onFrame(wire('response.output_item.done',{item:comment}));
  g.onFrame(wire('response.output_item.added',{item:{...answer,status:'in_progress',content:[]}}));
  g.onFrame(wire('response.output_text.delta',{delta:'Answer: '}));
  g.onFrame(wire('response.incomplete',{response:resp([comment,answer],'incomplete')}));
  const result=bodyOf(Buffer.from(g.recovered(resp([message('4.')]))),'text/event-stream');
  assert.deepEqual(result.output.map(i=>i.content[0].text),['Preparing.','Answer: 4.']);
});
test('preserve previously streamed text exactly once while closing the item',()=>{
  const g=new OutputGate(), input=message('前一段 ','incomplete');
  for(const raw of [wire('response.output_item.added',{item:input}),wire('response.output_text.delta',{delta:'前一段 '}),terminal(input)])g.onFrame(raw);
  const out=g.recovered(resp([message('后半段。')]));assert.equal(bodyOf(Buffer.from(out),'text/event-stream').output[0].content[0].text,'前一段 后半段。');
  assert.match(out,/"delta":"后半段。"/);assert.equal(joinText('0123456789hello','3456789hello end'),'0123456789hello end');
});
test('a completed tool, a refusal and user cancellation pass through',()=>{
  const g=new OutputGate();const complete=tool('completed');g.onFrame(wire('response.output_item.done',{item:complete}));
  assert.equal(g.onFrame(terminal(tool())),terminal(tool()));assert.equal(g.skipped,true);
  for(const reason of ['content_filter','interrupted','cancelled','unknown']) {
    const frame=terminal(tool()).replace('max_output_tokens',reason);assert.equal(new OutputGate().onFrame(frame),frame);
  }
});
test('SSE parses split CRLF and UTF8',async()=>{
  const out=[];for await(const f of frames(Readable.from([...Buffer.from(done)].map(x=>Buffer.from([x])))))out.push(f);
  assert.equal(out.join(''),done);assert.equal(eventOf(out[0]).type,'response.completed');
});
test('compressed Codex requests are readable without modifying original bytes',()=>{
  const wire=Buffer.from(JSON.stringify(compact));assert.deepEqual(unpack(gzipSync(wire),'gzip'),wire);
  assert.deepEqual(unpack(zstdCompressSync(wire),'zstd'),wire);
});
test('address restore is exact, preserving unrelated keys and manual edits',()=>{
  const src='model_provider = "magpie"\nmodel = "agentrouter/gpt-6.3-astra"\n[model_providers.magpie]\nbase_url = "http://127.0.0.1:3425/v1" # keep\n[other]\nbase_url = "http://127.0.0.1:3425/v1"\n';
  const out=editConnection(src,3425,3450,true);assert.equal(out.result,'changed');assert.equal(out.text,src.replace(':3425',':3450'));
  assert.equal(editConnection(out.text,3450,3425,false).text,src);assert.equal(editConnection(out.text,3499,3425,false).text,out.text);
  assert.equal(editConnection(src.replace('"magpie"','"external"'),3425,3450,true).result,'disconnected');
});
