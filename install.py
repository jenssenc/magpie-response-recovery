#!/usr/bin/env python3
"""macOS local installation for the existing Magpie Codex provider."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
from urllib.parse import unquote

APP='/Applications/magpie.app/Contents/MacOS/magpie'
NODE='/Applications/ChatGPT.app/Contents/Resources/node'
SRC=Path(__file__).resolve().parent
NAME='magpie-response-recovery'
HOME=Path.home()
CFG=HOME/'.config/magpie'
CODEX=HOME/'.codex'
TOML=CODEX/'config.toml'
DEST=CFG/'local-plugins'/NAME
STAR='xingchiapi/gpt-6.1-sol'

def ensure(ok,message):
    if not ok: raise RuntimeError(message)

def read(path):
    return json.loads(path.read_text(encoding='utf-8'))

def cli(*args):
    p=subprocess.run([APP,*args],capture_output=True,text=True,timeout=40)
    ensure(p.returncode==0,'Magpie 未完成操作，请在插件列表检查状态。')
    return p.stdout

def entries():
    return read(CFG/'plugins.json').get('plugins',[]) if (CFG/'plugins.json').exists() else []

def mine():
    return next((p for p in entries() if p['spec']==str(DEST)),None)

def page():
    try:
        raw=(DEST/'page/state.css').read_text().split('"')[1]
        return json.loads(unquote(raw) or '{}')
    except (OSError,ValueError,IndexError): return {}

def listener():
    p=CFG/'response-recovery/worker.json'
    try:
        if abs(time.time()-p.stat().st_mtime)>18: return False
        s=read(p);os.kill(int(s['pid']),0)
        return s.get('port')==read(DEST/'install.json')['port']
    except (KeyError,ValueError,OSError): return False

def url(port):return 'http://127.0.0.1:'+str(port)+'/v1'

def conn(text):
    active=False
    for line in text.splitlines():
        if line.strip().startswith('['):active=line.split('#',1)[0].strip()=='[model_providers.magpie]'
        if active:
            m=re.fullmatch(r'''\s*base_url\s*=\s*["'](http://127\.0\.0\.1:\d+/v1)/?["']\s*(?:#.*)?''',line)
            if m:return m[1]

def status():
    p=mine();state=page();s={}
    if (DEST/'install.json').is_file():s=read(DEST/'install.json')
    print(json.dumps(dict(installed=bool(p),enabled=bool(p and not p.get('off')),running=listener(),
        connected=bool(s and conn(TOML.read_text())==url(s['port'])),originalPort=s.get('magpiePort'),localPort=s.get('port'),
        retryOutput=state.get('retryOutput'),limitImages=state.get('limitImages'),retryCompact=state.get('retryCompact'),fallback=state.get('selected'),
        eligibleModels=len(state.get('models') or []),warning=state.get('issue'),lastProtectedRequestAt=state.get('lastTraffic'),
        last=state.get('last',{})),ensure_ascii=False,indent=2))

def wait(predicate,seconds=16):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        if predicate():return True
        time.sleep(.32)
    return predicate()

def restore():
    if not (DEST/'install.json').exists():return
    s=read(DEST/'install.json')
    if conn(TOML.read_text())!=url(s['port']):return
    # Only replace the exact installed URL, even if unrelated settings changed.
    script="import {connect} from './local.mjs'; connect(process.argv[1],Number(process.argv[2]),Number(process.argv[3]),false);"
    subprocess.run([NODE,'--input-type=module','-e',script,str(TOML),str(s['port']),str(s['magpiePort'])],cwd=DEST,check=True,timeout=10)

def turn_off(remove=False):
    entry=mine()
    if entry and not entry.get('off'):cli('plugin','off',str(DEST))
    if (DEST/'install.json').exists():
        s=read(DEST/'install.json')
        if not wait(lambda:conn(TOML.read_text())!=url(s['port']),5):restore()
        ensure(conn(TOML.read_text())!=url(s['port']),'本地地址未还原，请核对 Magpie 连接。')
    if remove and mine():cli('plugin','rm',str(DEST))
    print('已还原插件管理的连接。已有客户端如果缓存了旧连接，请在任务结束后重新打开。')

def gateway_models(port):
    c=http.client.HTTPConnection('127.0.0.1',port,timeout=8)
    try:
        c.request('GET','/v1/models');r=c.getresponse();data=r.read(8*1024*1024)
        if r.status!=200:return (r.status,[])
        return (r.status,sorted(z['id'] for z in json.loads(data)['data']))
    finally:c.close()

def install():
    ensure(Path(NODE).exists() and Path(APP).exists(),'需要当前 macOS 版 Magpie 和 Codex 自带的 Node.js。')
    ensure(os.getenv('CODEX_HOME',str(CODEX))==str(CODEX),'本插件仅接入默认的本机 Codex 配置。')
    ensure(not DEST.exists() and not DEST.is_symlink() and not mine(),'已存在同名插件，请使用 --status 查看。未覆盖原文件。')
    ensure(not (CFG/'response-recovery/worker.json').exists(),'发现旧实例，请先检查 --status。')
    g=read(CFG/'gateway.json');m=re.fullmatch(r'127\.0\.0\.1:(\d+)',g['addr']);ensure(m,'需要已运行的本机 Magpie 网关。');mag=int(m[1]);os.kill(g['pid'],0)
    baseline=TOML.read_text();ensure(conn(baseline)==url(mag) and re.search(r'''(?m)^model_provider\s*=\s*["']magpie["']''',baseline),'保留现有连接，请先检查 Codex 的 Magpie 配置。')
    ensure(TOML.is_file() and not TOML.is_symlink() and TOML.stat().st_nlink==1,'不修改链接配置。')
    previous=entries();providers=read(CFG/'providers.json');settings=read(CFG/'settings.json') if (CFG/'settings.json').exists() else {}
    ensure(not settings.get('codexCompactModel'),'全局压缩模型已设置，不会修改。')
    ensure(all(any(p['id']==k and not p.get('disabled') and not p.get('nativeCompaction') for p in providers['providers']) for k in ('agentrouter','xingchiapi')),'需要 AgentRouter 和星驰使用 Magpie 的文字压缩。')
    ensure(any(m['slug']==STAR and m.get('visibility')=='list' for m in read(CODEX/'magpie-models.json')['models']),'星驰 GPT-6.1 Sol 当前没有列在 Codex 中。')
    before=gateway_models(mag);ensure(before[0] in (200,401,403),'Magpie 网关暂时不可用。')
    with socket.socket() as s:
        try:s.bind(('127.0.0.1',34375))
        except OSError:s.bind(('127.0.0.1',0))
        port=s.getsockname()[1]
    ensure(port!=mag,'地址冲突。')
    DEST.parent.mkdir(exist_ok=True,parents=True,mode=0o700);DEST.mkdir(mode=0o700)
    try:
        for file in ['package.json','server.js','local.mjs','recovery.mjs','worker.mjs','stream.mjs','transport.mjs','install.py','README.md']:
            if (SRC/file).is_file():shutil.copyfile(SRC/file,DEST/file)
        for part in ['tests','page']:shutil.copytree(SRC/part,DEST/part,ignore=shutil.ignore_patterns('state.css','.*','__pycache__'))
        (DEST/'page/state.css').write_text(':root{--recovery:""}\n')
        (DEST/'install.json').write_text(json.dumps(dict(port=port,magpiePort=mag,attach=True)))
        cli('plugin','add',str(DEST))
        ensure(wait(lambda:listener() and page().get('state')=='ready' and conn(TOML.read_text())==url(port),22),'插件未成功接入，准备回退。')
        after=page();ensure(after.get('selected')==STAR and after.get('retryOutput') and after.get('retryCompact') and not after.get('issue'),'备用设置不符合预期。')
        ensure(before==gateway_models(port),'网关模型清单前后不同。')
        ensure(read(CFG/'providers.json')==providers,'供应商配置发生其他变化。')
        ensure([v for v in entries() if v['spec']!=str(DEST)]==previous,'其他插件的设置发生变化。')
        current=TOML.read_text();print('确认仅连接地址有变化',current.replace(url(port),url(mag))==baseline)
        print('供应商、模型列表和其他插件一致。');status()
    except Exception:
        turn_off(remove=True)
        # Leave the installed source for review; never delete pre-existing files.
        raise

if __name__=='__main__':
    os.umask(0o077);args=argparse.ArgumentParser();group=args.add_mutually_exclusive_group()
    for name in ['status','disable','enable','remove']:group.add_argument('--'+name,action='store_true')
    opts=args.parse_args()
    try:
        if opts.status:status()
        elif opts.disable or opts.remove:turn_off(opts.remove)
        elif opts.enable:
            ensure((DEST/'install.json').is_file(),'尚未安装。')
            if not mine():cli('plugin','add',str(DEST))
            else:cli('plugin','on',str(DEST))
            ensure(wait(lambda:listener() and page().get('state')=='ready'),'等待服务超时。');status()
        else:install()
    except (OSError,RuntimeError,ValueError,subprocess.SubprocessError) as e:
        print('未完成。',str(e)[:180],file=sys.stderr);sys.exit(1)
