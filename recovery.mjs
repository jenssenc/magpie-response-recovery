// Pure matching and retry policy. Only a client V2 trigger can move to another provider.
export const DEFAULT_SUMMARY = 'xingchiapi/gpt-6.1-sol';
export const isModel = s => typeof s === 'string' && s.length <= 155 &&
  /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s) && !s.startsWith('group/');
export const isProtected = model => isModel(model) && model.startsWith('agentrouter/');
export function listModels(models, providers) {
  const enabled = new Set(providers.filter(p => !p.disabled && !p.nativeCompaction).map(p => p.id));
  const found = new Map();
  for (const m of models) {
    const id = m.slug;
    if (!isModel(id) || isProtected(id) || m.visibility !== 'list' || !enabled.has(id.split('/')[0]) || found.has(id)) continue;
    const window = Number(m.context_window);
    if (!Number.isSafeInteger(window) || window < 272000) continue;
    found.set(id, {id, name: String(m.display_name || id).replace(/[\r\n\t]/g,' ').slice(0,110), window});
  }
  return [...found.values()];
}
export function requestKind(body, options) {
  if (!isProtected(body?.model) || !Array.isArray(body.input) || body.previous_response_id || body.background || body.store === true) return '';
  const triggers = body.input.filter(item => item?.type === 'compaction_trigger');
  if (triggers.length) {
    if (!options.retryCompact || !options.fallback || triggers.length !== 1 || body.input.at(-1)?.type !== 'compaction_trigger') return '';
    // A provider-sealed summary is not portable. Only Magpie's plain text envelope is.
    if (body.input.some(it => ['compaction','compaction_summary'].includes(it?.type) &&
      !String(it.encrypted_content || '').startsWith('magpie1:'))) return '';
    return 'compact';
  }
  return options.retryOutput ? 'output' : '';
}
export const incomplete = r => r?.status === 'incomplete' && r.incomplete_details?.reason === 'max_output_tokens';
export function compactError(status, obj) {
  if (status === 200) return incomplete(obj);
  if (![400, 502].includes(status)) return false;
  const e = obj?.error || {}, msg = String(e.message || '');
  // Do not redirect policy, permission, login, quota or safety refusals.
  if (/content[_ -]?filter|policy|unauthori[sz]ed|forbidden|quota|rate[_ -]?limit|safety|permission|not allowed|billing|余额|限流|安全|权限|违规/i.test([e.type, e.code, msg].join(' '))) return false;
  return (status === 400 && (String(e.code) === '30000' || /\bcode[=: ]+30000\b/i.test(msg))) ||
    (/compac(t|tion)/i.test(msg) && /max_output_tokens/.test(msg));
}
export function compactRetry(body, fallback) {
  if (!isModel(fallback) || isProtected(fallback)) throw Error('fallback');
  const next = {...body, model:fallback, reasoning:{...body.reasoning, effort:'medium'}};
  // Session continuity remains with the original client. Per-model billing tiers do not transfer.
  delete next.service_tier;
  return next;
}
const note = '上一轮生成触及输出上限，未完成的工具调用已丢弃。请根据现有记录先核对进度，保留已完成的操作，不得重跑已执行的命令。只给出下一小步或简短结论，长文件和命令分段处理，每个工具调用的参数控制在 3000 字以内。';
const more = '请紧接上一段已输出的正文完成本次回答。只写缺失的后续文字，不要重述前文、调用工具或声称已经执行新的操作。保持原语言，简明收尾。';
export function replyRetry(body, prefix = '') {
  const next = {...body, input:body.input.slice()};
  if (prefix) {
    // Use the tail for continuity; do not put a 128k-token answer back into the request.
    next.input.push({type:'message',role:'assistant',content:[{type:'output_text',text:prefix.slice(-4800)}]});
    next.tools=[]; next.tool_choice='none'; next.parallel_tool_calls=false;
  }
  next.input.push({type:'message',role:'developer',content:[{type:'input_text',text:prefix ? more : note}]});
  if (['high','xhigh','max'].includes(body.reasoning?.effort)) next.reasoning={...body.reasoning,effort:'medium'};
  return next;
}
export const validSummary = r => r?.status === 'completed' && !r.error && Array.isArray(r.output) && r.output.length === 1 &&
  r.output[0]?.type === 'compaction' && /^magpie1:[A-Za-z0-9+/_-]+={0,2}$/.test(r.output[0].encrypted_content || '');
export const isTool = item => ['function_call','custom_tool_call','local_shell_call'].includes(item?.type);
export function textOf(item) {
  if (item?.type !== 'message' || !Array.isArray(item.content)) return '';
  return item.content.filter(i=>i?.type==='output_text').map(i=>i.text||'').join('');
}
export function unfinishedText(items, partial='', current) {
  // A progress message before a truncated tool step is not a partial final
  // answer. In that case retain tools and ask for a smaller next step.
  const last=items.at(-1);
  if(isTool(current) || current?.type==='reasoning' || isTool(last) || last?.type==='reasoning') return '';
  if(last?.status==='incomplete') return textOf(last) || partial;
  if(partial) return partial;
  return last?.phase==='commentary' ? '' : textOf(last);
}
export function safeOutput(items) {
  // A server-side action may already have run. A completed client tool must never be sent twice.
  return Array.isArray(items) && items.every(i => i?.type === 'reasoning' ||
    (i?.type === 'message' && Array.isArray(i.content) && i.content.every(p => p.type === 'output_text')) ||
    (isTool(i) && i.status === 'incomplete'));
}
export function retryResult(r, textOnly) {
  if (r?.status !== 'completed' || !Array.isArray(r.output) || !r.output.length || r.error) return false;
  let useful=false;
  for(const item of r.output) {
    if(!item || item.status === 'incomplete' || item.status === 'failed') return false;
    if(item.type === 'reasoning') continue;
    if(item.type === 'message' && textOf(item).trim()) { useful=true; continue; }
    if(textOnly || !isTool(item) || !item.call_id) return false;
    if(item.type === 'function_call') {
      if(!item.name || typeof item.arguments !== 'string') return false;
      try { if (!JSON.parse(item.arguments)) return false; } catch { return false; }
    } else if (item.type !== 'custom_tool_call' || !item.name || !item.input) return false;
    useful=true;
  }
  return useful;
}
// Some models repeat the final sentence before continuing. Keep a short overlap once.
export function joinText(prefix, more) {
  for (let i = Math.min(prefix.length, more.length, 1600); i >= 12; --i)
    if (prefix.endsWith(more.slice(0,i))) return prefix + more.slice(i);
  return prefix + more;
}
