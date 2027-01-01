'use strict';
const el=id=>document.getElementById(id);
const choice=el('choice');
let state,connected=false,dirty=false,pending=null,loadPromise,version='';
const issues={model:'已保存的模型当前不可用。请选择其他备用模型。',global:'检测到 Magpie 全局压缩模型，已暂停备用重试，避免覆盖全局选择。',native:'AgentRouter 使用原生压缩，备用模型无法读取专用摘要，已暂停压缩重试。',catalog:'暂时无法读取 Magpie 的 Codex 模型列表。'};
const events={primary:'原模型已响应',retry:'重试中',recovered:'已恢复',unsafe:'已跳过工具调用',failed:'重试失败',duplicate:'已阻止重复重试',cancelled:'已取消'};
const format=t=>new Date(t).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
const label=m=>{
  if(!m)return '';
  const sep=m.name.lastIndexOf(' · ');
  return sep>0?m.name.slice(sep+3)+' · '+m.name.slice(0,sep):m.name;
};
function message(id,text='',warn=false){const node=el(id);node.textContent=text;node.hidden=!text;node.classList.toggle('warn',warn);}
function notice(text,warn=false){message('notice',text,warn);}
function badge(id,text,kind){el(id).textContent=text;el(id).className='badge '+kind;}
function displayEvent(kind,entry){
  if(kind==='images' && entry) {
    const trimmed=entry.state==='trimmed';
    badge('imagesState',trimmed?'已精简':'保留原图',trimmed && entry.status===200?'':'warn');
    const detail=trimmed?'原有 '+entry.total+' 张，省略旧截图 '+entry.omitted+' 张，发送 '+(entry.total-entry.omitted)+' 张':entry.total+' 张，旧截图不足，原样发送';
    const stage=entry.compact?'压缩首次请求':'普通请求';
    message('imagesTime',[format(entry.time),stage,detail,'HTTP '+entry.status].join(' · '));return;
  }
  const known=entry && events[entry.state];
  badge(kind+'State',known||'暂无记录',!known?'none':['primary','recovered'].includes(entry.state)?'':'warn');
  const model=state.models.find(m=>m.id===entry?.used);
  const name=model?label(model):entry?.used;
  const reasons={timeout:'等待重试结果超时',connection:'重试连接未完成',truncated:'再次达到上限',invalid:'未返回完整结果'};
  const result=entry?.state==='primary'?'精简后发送 '+(entry.total-entry.omitted)+' 张 · HTTP '+entry.status:
    reasons[entry?.reason] || (entry?.retryStatus?'重试 HTTP '+entry.retryStatus:'');
  const line=known?[format(entry.time),entry.state==='unsafe'||entry.state==='duplicate'?entry.model:name,result].filter(Boolean).join(' · '):'';
  message(kind+'Time',line);
}
const value=()=>({retryOutput:el('output').checked,limitImages:el('images').checked,retryCompact:el('compact').checked,fallback:choice.value});
const equal=(a,s)=>a.retryOutput===s.retryOutput && a.limitImages===s.limitImages && a.retryCompact===s.retryCompact && a.fallback===s.selected;
function redraw(){
  if(!state)return;
  const v=value();dirty=!equal(v,state);
  const locked=!!pending||!connected;
  el('output').disabled=locked;el('images').disabled=locked;el('compact').disabled=locked;choice.disabled=locked||!v.retryCompact;
  el('nested').hidden=!v.retryCompact;
  const listed=state.models.some(m=>m.id===choice.value);
  message('issue',!listed?issues.model:state.issue!=='model'?issues[state.issue]:'',true);
  el('save').disabled=locked||!dirty||(v.retryCompact&&!listed);
  el('reset').disabled=locked||!dirty;
  el('save').textContent=pending?'正在保存…':'保存设置';
  el('saved').textContent=dirty?'有未保存的更改':'每次失败最多自动重试一次';
}
function reset(){
  el('output').checked=state.retryOutput;el('images').checked=state.limitImages;el('compact').checked=state.retryCompact;choice.value=state.selected;
  redraw();
}
function render(next) {
  if(!next || next.state==='off' || !Array.isArray(next.models)) {
    el('pane').hidden=true;message('loading','本机服务尚未连接。请检查 Magpie 插件状态。');return;
  }
  const old=state;
  state=next;el('loading').hidden=true;el('pane').hidden=false;
  const active=state.state==='ready',seen=!!state.lastTraffic;
  badge('connected',active?(seen?'已接入':'等待 Codex 请求'):'尚未接入',active?'':'warn');
  el('traffic').textContent=seen?'最近请求 '+format(state.lastTraffic):'已打开的会话可能仍使用原连接';
  message('hint',active?'':state.state==='paused'?'检测到连接地址频繁变化，已暂停修改。':'Codex 当前未连接到本插件。请检查 Magpie 的 Codex 设置。',true);
  el('address').textContent='本机转发  127.0.0.1:'+state.port+'  →  Magpie '+state.magpiePort;
  const sig=JSON.stringify([state.models,state.selected]);
  if(sig!==version){
    const previous=choice.value;
    choice.replaceChildren();
    const list=state.models.slice().sort((a,b)=>label(a).localeCompare(label(b),'zh-CN'));
    for(const m of list)choice.add(new Option(label(m),m.id));
    if(!list.some(m=>m.id===state.selected))choice.add(new Option('暂不可用 · '+(state.selected||'请选择'),state.selected));
    choice.value=dirty&&list.some(m=>m.id===previous)?previous:state.selected;
    version=sig;
  }
  if(pending && equal(pending,state)){pending=null;reset();notice('设置已生效，将用于后续请求。');}
  else if(!dirty && !pending)reset();
  else if(old && !pending && !equal({...old,fallback:old.selected},state))notice('其他窗口已更新设置，请先撤销本次修改。',true);
  for(const kind of ['output','images','compact'])displayEvent(kind,state.last?.[kind]);
  redraw();
}
function getStatus(){
  if(loadPromise) return loadPromise;
  loadPromise=new Promise(resolve=>{
    const link=document.createElement('link');link.rel='stylesheet';link.href='state.css?t='+Date.now();
    const done=()=>{link.remove();resolve();};
    link.onload=()=>{
      try{const raw=getComputedStyle(document.documentElement).getPropertyValue('--recovery').trim().replace(/^"|"$/g,'');
        if(raw)render(JSON.parse(decodeURIComponent(raw)));
      }catch{notice('暂时无法读取插件状态。',true);}finally{done();}
    };
    link.onerror=done;document.head.append(link);
  }).finally(()=>{loadPromise=null;});
  return loadPromise;
}
el('save').addEventListener('click',async()=>{
  if(!connected||!dirty||pending||el('save').disabled) return;
  const update=value();pending=update;redraw();notice('正在核对设置…');
  try {
    const opts=(await magpie.options.get())||{};
    if(!equal({retryOutput:opts.retryOutput!==false,limitImages:opts.limitImages!==false,retryCompact:opts.retryCompact!==false,fallback:opts.fallback??'xingchiapi/gpt-6.1-sol'},state))throw Error('conflict');
    await magpie.options.set({...opts,...update});
    for(let i=0;pending && i<20;i++){await new Promise(r=>setTimeout(r,550));await getStatus();}
    if(pending)notice('已提交，尚未收到服务确认，请刷新核对。',true);
  } catch(e){notice(e.message==='conflict'?'设置已在别处修改，请刷新后重新选择。':'未能保存，请稍后重试。',true);}
  finally{pending=null;redraw();}
});
el('reset').addEventListener('click',()=>{reset();notice('');});
for(const id of ['output','images','compact','choice'])el(id).addEventListener('change',()=>{redraw();notice('');});
el('refresh').addEventListener('click',()=>getStatus());
(async()=>{
  try {await magpie.ready;connected=true;}catch{}
  await getStatus();
  if(!connected)notice('请从 Magpie 插件页面打开以修改设置。',true);
  setInterval(()=>{if(!document.hidden&&!pending)getStatus();},4000);
  setTimeout(()=>{if(!state)message('loading','本机服务还没启动，请检查插件是否已按说明安装。');},8500);
})();
