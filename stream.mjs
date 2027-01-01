import {incomplete, isTool, textOf, unfinishedText, retryResult, safeOutput, joinText} from './recovery.mjs';

// SSE framing must survive CRLF, split multi-byte characters and multi-line data fields.
export async function* frames(stream) {
  const decoder=new TextDecoder();
  let rest='';
  for await (const chunk of stream) {
    rest+=typeof chunk==='string'?chunk:decoder.decode(chunk,{stream:true});
    let boundary;
    while((boundary=/\r?\n\r?\n/.exec(rest))) {
      const end=boundary.index+boundary[0].length;
      yield rest.slice(0,end); rest=rest.slice(end);
    }
    if(rest.length>8*1024*1024) { yield rest; rest=''; }
  }
  rest+=decoder.decode();
  if(rest) yield rest;
}
export function eventOf(raw) {
  const data=raw.split(/\r?\n/).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
  if (!data || data==='[DONE]') return;
  try { return JSON.parse(data); } catch { return {type:'invalid'}; }
}
export function bodyOf(buffer, type) {
  const text=buffer.toString('utf8');
  if (!type?.includes('text/event-stream')) {
    try {return JSON.parse(text);} catch {return;}
  }
  let result;
  for(const frame of text.split(/\r?\n\r?\n/)) {
    const e=eventOf(frame);
    if (['response.completed','response.incomplete','response.failed'].includes(e?.type)) result=e.response;
    else if (e?.type==='error') result={error:e.error||e};
  }
  return result;
}
const wire = (type,obj,seq) => 'event: '+type+'\ndata: '+JSON.stringify({type,...obj,sequence_number:seq})+'\n\n';
export function combined(response, prefix) {
  if (!prefix) return response;
  const text=response.output.map(textOf).join('');
  const item=response.output.find(it=>textOf(it));
  return {...response,output:[{...item,content:[{type:'output_text',text:joinText(prefix,text),annotations:[]}]}]};
}

// The client receives progress and ordinary text immediately. Stage only argument
// fragments and the closing frames of an unfinished item. Once a callable item
// has been delivered or a hosted tool has started, a retry is never attempted.
export class OutputGate {
  constructor() {
    this.hold=[]; this.size=0; this.seq=0; this.visible=[]; this.partial=''; this.open=null;
    this.passthrough=false; this.sawAction=false; this.done=false;
  }
  flush(raw='') {
    const all=this.hold.join('')+raw;
    this.hold.length=0; this.size=0;
    return all;
  }
  // The Codex idle timer waits for an SSE data event. A comment is ignored.
  // This event has no item, arguments or sequence number from the held stream.
  progress() {
    return wire('response.in_progress',{response:{id:this.id,status:'in_progress'}});
  }
  buffer(raw) {
    this.size+=raw.length;
    if (this.size>48*1024*1024 || this.hold.length>=180000) {
      this.passthrough=true; return this.flush(raw);
    }
    this.hold.push(raw); return '';
  }
  onFrame(raw) {
    if(this.passthrough) return raw;
    const ev=eventOf(raw);
    if(!ev) return raw;
    const {type,item,response}=ev;
    this.seq=Math.max(this.seq,Number(ev.sequence_number)||0);
    if(type==='response.created') this.id=response?.id;
    if(type==='invalid' || type==='error' || type==='response.failed' || type==='response.completed') {
      this.passthrough=true;return this.flush(raw);
    }
    if(type==='response.incomplete') {
      this.done=true;
      const items=response?.output || [];
      if(!incomplete(response) || this.sawAction || !safeOutput(items) || this.passthrough) {
        this.skipped=incomplete(response);
        return this.flush(raw);
      }
      const message=items.find(i=>i.type==='message' && i.status==='incomplete');
      this.prefix=unfinishedText(items,this.partial,this.open?.item);
      // Multiple simultaneous content blocks are not safe to stitch.
      if ((this.partial && !this.prefix.startsWith(this.partial)) || (message?.content?.length||0)>1) {
        this.skipped=true;return this.flush(raw);
      }
      this.truncatedTool=isTool(this.open?.item) || isTool(items.at(-1)) || this.truncatedTool;
      this.failure=raw;this.wantRetry=true;return '';
    }
    if(type==='response.output_item.added') {
      if(this.open || !item) {this.passthrough=true;return this.flush(raw);}
      this.open={item,index:ev.output_index??this.visible.length};
      if(isTool(item)) return this.buffer(raw);
      if(!['message','reasoning'].includes(item.type)) this.sawAction=true;
    }
    if(type==='response.output_item.done') {
      if(isTool(item) && item.status==='incomplete') this.truncatedTool=true;
      if(!item || item.status==='incomplete') return this.buffer(raw);
      if(!['reasoning','message'].includes(item.type)) this.sawAction=true;
      if(item.type==='message') this.partial='';
      this.open=null; this.visible.push(item);
      return this.flush(raw);
    }
    if(/^response\.(web_search_call|computer_call|file_search_call|code_interpreter_call|image_generation_call|mcp_call|shell_call)/.test(type)) this.sawAction=true;
    if(type==='response.output_text.delta') {
      this.partial+=ev.delta||'';
      if(this.partial.length>2*1024*1024) {this.passthrough=true;return this.flush(raw);}
    }
    if(type==='response.content_part.added' && this.open) this.open.hasPart=true;
    if(this.hold.length || /^response\.(function_call_arguments|custom_tool_call_input)\./.test(type) ||
      type==='response.output_text.done' || type==='response.content_part.done') return this.buffer(raw);
    return raw;
  }
  // If a retry fails, propagate the original incomplete event. Never emit a
  // successful terminal event for an incomplete tool call or a failed retry.
  original() {
    // Some clients act on output_item.done even if its status is incomplete.
    // Preserve the original response.incomplete (including its partial output)
    // without releasing a staged, unexecutable tool as an actionable event.
    if(this.truncatedTool && this.failure) {this.hold.length=0;this.size=0;return this.failure;}
    return this.flush(this.failure||'');
  }
  recovered(r) {
    if(!retryResult(r,!!this.prefix)) return;
    const frame=(kind,data)=>wire(kind,data,++this.seq);
    let result='';
    const output=this.visible.slice();
    if(!this.id) {
      this.id=r.id;
      result+=frame('response.created',{response:{...r,status:'in_progress',output:[]}});
    }
    const openText=this.open?.item?.type==='message';
    const partial=this.partial;
    // A complete text item followed by an incomplete terminal event was already
    // delivered. Only append the continuation in that case.
    const completeText=!openText && !partial && this.visible.some(it=>it.type==='message');
    const parts=combined(r,this.prefix).output;
    for(let item of parts) {
      const index=output.length;
      if(item.type==='message') {
        let text=textOf(item);
        if(completeText && this.prefix) text=text.slice(this.prefix.length);
        if(!text) return;
        const original=openText?this.open.item:null;
        const part={type:'output_text',annotations:[],text};
        item={...item,id:original?.id||item.id,role:'assistant',content:[part],status:'completed'};
        if(original?.phase) item.phase=original.phase;
        const ref={output_index:index,content_index:0,item_id:item.id};
        if(!original) result+=frame('response.output_item.added',{output_index:index,item:{...item,content:[],status:'in_progress'}});
        if(!original || !this.open.hasPart) result+=frame('response.content_part.added',{...ref,part:{...part,text:''}});
        const delta=text.slice(partial.length);
        if(delta) result+=frame('response.output_text.delta',{...ref,delta});
        result+=frame('response.output_text.done',{...ref,text});
        result+=frame('response.content_part.done',{...ref,part});
      } else {
        result+=frame('response.output_item.added',{output_index:index,item:{...item,status:'in_progress',
          ...(item.type==='function_call'?{arguments:''}:item.type==='custom_tool_call'?{input:''}:{})}});
      }
      result+=frame('response.output_item.done',{output_index:index,item});
      output.push(item);
    }
    result+=frame('response.completed',{response:{...r,id:this.id,output}});
    return result;
  }
}
