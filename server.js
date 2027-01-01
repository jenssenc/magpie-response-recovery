// Magpie's Bun host starts the local relay. It survives hot reloads so a page
// preference change cannot interrupt a running Codex stream. No credentials or
// arguments from a conversation are read by this launcher.
import {spawn} from 'node:child_process';
import {existsSync,readFileSync,statSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {homedir} from 'node:os';
const root=dirname(fileURLToPath(import.meta.url));
let timer,first;
export default async function recovery(input) {
  const config=input?.directory;
  if(!config || !existsSync(join(root,'install.json'))) return {};
  const start=()=>{
    try {
      // A loaded plugin does not get to reconfigure a different HOME or a
      // different Magpie instance. Local installs are bound to their path.
      if(root!==join(config,'local-plugins','magpie-response-recovery')) return;
      try {
        const p=join(config,'response-recovery','worker.json');
        if(Date.now()-statSync(p).mtimeMs<12500) {
          const {pid}=JSON.parse(readFileSync(p,'utf8'));
          if(Number.isSafeInteger(pid) && pid>0) {process.kill(pid,0);return;}
        }
      }catch{}
      const node='/Applications/ChatGPT.app/Contents/Resources/node';
      const home=homedir();
      if(!existsSync(node)) throw Error('node');
      const child=spawn(node,[join(root,'worker.mjs')],{
        cwd:root,detached:true,stdio:'ignore',
        env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:home,LANG:'en_US.UTF-8',CODEX_HOME:process.env.CODEX_HOME||join(home,'.codex')}
      });
      child.on('error',()=>console.error('[对话自动恢复] 本机服务启动失败'));
      child.unref();
    } catch {console.error('[对话自动恢复] 未找到 Codex 附带的 Node.js');}
  };
  clearTimeout(first);clearInterval(timer);
  first=setTimeout(start,550);first.unref?.();
  timer=setInterval(start,11000);timer.unref?.();
  return {};
}
