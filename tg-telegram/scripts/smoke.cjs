'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { WebSocket } = require('ws');

const root = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function jsonGet(port, route) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: route }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.once('error', reject);
    req.setTimeout(1500, () => req.destroy(new Error('HTTP timeout')));
  });
}

async function waitFor(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (e) { last = e; }
    await sleep(250);
  }
  throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`);
}

class Cdp {
  constructor(url) { this.url = url; this.ws = null; this.seq = 0; this.pending = new Map(); }
  async open() {
    this.ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', data => {
      const msg = JSON.parse(String(data));
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    });
  }
  call(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const result = await this.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'Runtime.evaluate failed');
    return result.result && result.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

async function telegramTarget(port) {
  const list = await jsonGet(port, '/json/list');
  return list.find(x => x.type === 'page' && /^https:\/\/web\.telegram\.org\/a(?:\/|\?|$)/.test(x.url));
}

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'twd-smoke-'));
  const smokeDownloads = path.join(profile, 'downloads');
  fs.mkdirSync(smokeDownloads, { recursive: true });
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
    proxy_mode: 'always', popup_notifications: true, notif_sound: false,
    minimize_to_tray: true, proxy_web_fallback: true, save_path: smokeDownloads,
    fps_active: 120, fps_inactive: 24, fps_background: 5,
  }));
  const port = await freePort();
  const electron = require('electron');
  let log = '';
  // TWD_SMOKE_EXE runs the same checks against a packaged build (dist/win-unpacked).
  const packagedExe = process.env.TWD_SMOKE_EXE || '';
  const child = spawn(packagedExe || electron, packagedExe ? [] : ['.'], {
    cwd: root,
    env: {
      ...process.env,
      TWD_DEV_PROFILE: profile,
      TWD_ALLOW_MULTI_INSTANCE: '1',
      TWD_SMOKE_HIDDEN: '1',
      TWD_CDP_PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let events = '';
  const collect = chunk => {
    const text = String(chunk);
    log = (log + text).slice(-30000);
    for (const line of text.split(/\r?\n/)) {
      if (/\[(?:TWD-CHAT|TWD-BADGE|TWD-NOTIF|TWD-MEMORY|TWD-COMPOSER|TWD-FORUM|TG-PROXY-BRIDGE)\]/.test(line)) events = (events + line + '\n').slice(-200000);
    }
  };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);

  let cdp;
  try {
    const target = await waitFor(() => telegramTarget(port), 45000, 'Telegram page');
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    await cdp.call('Runtime.enable');
    await waitFor(() => cdp.eval('location.href.startsWith("https://web.telegram.org/a")'), 20000, 'Telegram navigation commit');
    const ready = await waitFor(() => cdp.eval('document.readyState === "complete" || document.readyState === "interactive"'), 15000, 'document ready');
    assert.equal(ready, true);
    assert.match(await cdp.eval('location.href'), /^https:\/\/web\.telegram\.org\/a/);

    const proxy = await waitFor(
      () => cdp.eval('window.tgBridge && window.tgBridge.invoke("get_proxy_status")'),
      15000,
      'proxy status'
    );
    assert.equal(proxy.active, true);
    const proxyGlobals = await cdp.eval('({state:typeof window.__twdProxyState,router:typeof window.__twdProxyRouter,channel:typeof window.__twdProxyChannel})');
    assert.deepEqual(proxyGlobals, { state: 'undefined', router: 'undefined', channel: 'undefined' });

    await waitFor(() => /\[TWD-NOTIF\] Telegram notification hooks installed/.test(events), 30000, 'Telegram notification bundle patch');
    await waitFor(() => /\[TWD-MEMORY\] Telegram media cache LRU installed/.test(events), 30000, 'Telegram media cache bundle patch');
    await waitFor(() => /\[TG-PROXY-BRIDGE\] \S+ control route returned MTProto data/.test(events), 45000, 'MTProto through embedded proxy bridge');
    const bundleHooks = await waitFor(
      () => cdp.eval('typeof window.__twdMediaCacheStats==="function"&&typeof window.__twdConsumeSwNotification==="function"&&!!window.__twdTelegramRuntime&&typeof window.__twdTelegramRuntime.getGlobal()==="object"&&typeof window.__twdTelegramRuntime.setGlobal==="function"'),
      20000,
      'patched Telegram modules in page'
    );
    assert.equal(bundleHooks, true);
    await waitFor(() => cdp.eval('typeof window.__twdPageClock?.setCall === "function" && window.__twdVisualRate === 5'),
      5000, 'hidden window loads the saved background FPS on startup');
    await cdp.eval('window.tgBridge.invoke("save_settings",{settings:{fps_active:90,fps_inactive:30,fps_background:1}})');
    await waitFor(() => cdp.eval('window.__twdVisualRate === 1'), 5000, 'settings change updates the live frame rate');
    const saved = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
    assert.deepEqual([saved.fps_active, saved.fps_inactive, saved.fps_background], [90, 30, 1]);
    assert.match(await cdp.eval('String(window.__twdWebVersion)'), /^\d+\.\d+\.\d+$/);
    const cleanup = await cdp.eval(`(async()=>{
      const host=document.createElement('div');
      host.innerHTML='<div id="MiddleColumn"><canvas width="80"></canvas><canvas width="60"></canvas></div>';
      document.body.append(host);
      try {
        await new Promise(resolve=>setTimeout(resolve,650));
        const [retired,kept]=host.querySelectorAll('canvas');
        const next=document.createElement('div');
        next.id='MiddleColumn';
        host.firstChild.replaceWith(next);
        await Promise.resolve();
        next.append(kept);
        const added=document.createElement('canvas');
        next.append(added);
        added.remove();
        await new Promise(resolve=>setTimeout(resolve,1400));
        return [retired.width,kept.width,added.width];
      } finally {host.remove();}
    })()`);
    assert.deepEqual(cleanup,[0,60,0],'release retired canvases across column replacement and preserve reused media');
    assert.match(events, /\[TWD-CHAT\] stale history restriction responses guarded/);
    assert.match(events, /\[TWD-BADGE\] unread state listener installed/);
    if (process.platform === 'win32') assert.match(events, /\[TWD-BADGE\] desktop owns taskbar overlay/);

    const blocked = await cdp.eval('window.tgBridge.invoke("__smoke_unknown__").then(()=>"allowed",e=>"blocked:"+e.message)');
    assert.match(blocked, /^blocked:/);
    assert.equal(await cdp.eval('window.tgBridge.onSettingsChanged(()=>{})===undefined'), true, 'bridge listeners must not leak ipcRenderer internals');
    const foreignOrigin = await new Promise(resolve => {
      const bridgePort = (events.match(/\[TG-PROXY-BRIDGE\] listening on 127\.0\.0\.1:(\d+)/) || [])[1];
      if (!bridgePort) return resolve('no-port');
      const probe = new WebSocket(`ws://127.0.0.1:${bridgePort}/apiws?dc=2&token=x`, 'binary', { origin: 'https://evil.example' });
      probe.once('unexpected-response', (_req, res) => resolve('rejected:' + res.statusCode));
      probe.once('open', () => { probe.close(); resolve('accepted'); });
      probe.once('error', () => resolve('rejected'));
    });
    assert.match(foreignOrigin, /^rejected/, 'the proxy bridge refuses foreign origins');

    const addons = await cdp.eval('window.tgBridge.invoke("get_addons").then(x=>x.map(a=>a.key))');
    assert.ok(Array.isArray(addons));
    assert.equal(addons.some(k => /^embedded:desktop_like_/i.test(String(k))), false, 'built-in layouts must not appear as user add-ons');
    const standardLayout = await waitFor(
      () => cdp.eval('!!document.getElementById("twd-feature-desktop-standard")'),
      10000,
      'default built-in desktop layout'
    );
    assert.equal(standardLayout, true);

    // Supply the real chat button's base dimensions so login-page CSS cannot fill the test composer.
    // Real Web A stylesheets + a synthetic chat: the forward bar must not squeeze the input,
    // and inline media load/cancel must not open a save-to-disk card.
    const gpuPatch = await cdp.eval(`(async()=>{
      const html=await (await fetch('/a/')).text();
      let gpuWorker;
      const found=new Set([...html.matchAll(/assets\\/([\\w.-]+\\.css)/g)].map(m=>m[1]));
      for(const m of html.matchAll(/assets\\/([\\w.-]+\\.js)/g)){
        try{
          const asset=await (await fetch('/a/assets/'+m[1])).text();
          gpuWorker ||= asset.match(/gpuCanvas\\.worker-[\\w-]+\\.js/)?.[0];
          for(const c of asset.matchAll(/(?:useConnectionStatus|useLongPress|main)-[\\w-]+\\.css/g))found.add(c[0]);
        }catch(_){}
      }
      for(const f of found){const l=document.createElement('link');l.rel='stylesheet';l.href='/a/assets/'+f;document.head.appendChild(l);await new Promise(r=>{l.onload=l.onerror=r;});}
      const host=document.createElement('div');host.id='twd-smoke-chat';
      host.style.cssText='position:fixed;left:0;top:0;width:1200px;height:700px;z-index:2147483600;';
      host.innerHTML='<div id="MiddleColumn" style="position:relative;width:1200px;height:700px">'
        +'<div class="Message" data-message-id="11"><div class="media-inner interactive" id="smoke-m11"><i class="icon icon-download"></i>'
        +'<div class="media-loading"><div class="ProgressSpinner"><i class="icon icon-close"></i></div></div></div></div>'
         +'<div class="middle-column-footer"><div class="Composer is-chat-composer shown mounted" id="smoke-composer">'
        +'<div class="ComposerEmbeddedMessage open" style="flex:0 0 100%"><div class="ComposerEmbeddedMessage_inner"><div class="EmbeddedMessage"><div class="message-text">'
        +'<p class="embedded-text-wrapper">Forwarded channel post preview text</p></div></div></div></div>'
        +'<div class="composer-wrapper" style="flex:1 1 3rem;min-width:0"><div class="message-input-wrapper" style="display:flex">'
        +'<button class="Button composer-action-button round" style="width:3rem;height:3rem;flex-shrink:0"></button>'
        +'<div id="message-input-text" style="flex-grow:1;min-width:0"><div class="form-control" contenteditable="true">Message</div></div>'
        +'<button class="Button composer-action-button round" style="width:3rem;height:3rem;flex-shrink:0"></button></div></div>'
        +'<button class="Button main-button" style="width:3rem;height:3rem;flex:0 0 3rem"></button></div></div></div>';
      document.body.appendChild(host);
      if(!gpuWorker)return false;
      const shaderWorker=await (await fetch('/a/'+gpuWorker)).text();
      return shaderWorker.includes('__twdVisualClockReady') && shaderWorker.includes('function twdTileBounds(') && shaderWorker.includes('twdDrawTile(i,n,b,moving,now)');
    })()`);
    assert.equal(gpuPatch,true,'Web A loads the recognized spoiler worker with the adaptive clock and bounded particle pass');
    const composerLayout = await cdp.eval(`(()=>{
      const c=document.getElementById('smoke-composer'),w=c.querySelector('.composer-wrapper'),input=w.querySelector('#message-input-text');
      const withBar=w.getBoundingClientRect().width;
      const inputWithBar=input.getBoundingClientRect().width,wrapWithBar=getComputedStyle(c).flexWrap;
      c.querySelector('.ComposerEmbeddedMessage').remove();
      const plain=w.getBoundingClientRect().width;
      return {withBar:Math.round(withBar),plain:Math.round(plain),composer:Math.round(c.getBoundingClientRect().width),input:Math.round(input.getBoundingClientRect().width),inputWithBar:Math.round(inputWithBar),wrapWithBar,wrapWithoutBar:getComputedStyle(c).flexWrap};
    })()`);
    assert.ok(composerLayout.plain > composerLayout.composer * 0.8, `plain composer input is full width: ${JSON.stringify(composerLayout)}`);
    assert.equal(composerLayout.withBar, composerLayout.plain, 'forward/reply bar must not shrink the input');
    assert.ok(composerLayout.input > composerLayout.composer * 0.7, 'the editable field must have usable width');
    assert.equal(composerLayout.inputWithBar, composerLayout.input, 'the editable field must not shrink under the preview');
    assert.equal(composerLayout.wrapWithBar, 'wrap', 'the preview needs a separate row');
    assert.equal(composerLayout.wrapWithoutBar, 'wrap', 'a preview must be able to occupy a new row when added');
    const longUrlLayout = await cdp.eval(`(()=>{
      const c=document.getElementById('smoke-composer');
      const input=c.querySelector('#message-input-text'),plainInput=input.getBoundingClientRect().width;
      const preview=document.createElement('div');preview.className='twd-composer-link-preview';
      const a=document.createElement('a');a.href='https://example.com/'+('segment'.repeat(90));a.textContent=a.href;
      preview.appendChild(a);c.prepend(preview);
      const cr=c.getBoundingClientRect(),pr=preview.getBoundingClientRect(),ar=a.getBoundingClientRect();
      const ir=input.getBoundingClientRect();
      const result={composer:Math.round(cr.width),preview:Math.round(pr.width),anchor:Math.round(ar.width),previewScroll:preview.scrollWidth,previewClient:preview.clientWidth,
        sameInputWidth:Math.abs(plainInput-ir.width)<1,separateRow:pr.bottom<=ir.top,break:getComputedStyle(a).overflowWrap};
      preview.remove();return result;
    })()`);
    assert.ok(longUrlLayout.preview <= longUrlLayout.composer + 1, `long URL preview fits its composer: ${JSON.stringify(longUrlLayout)}`);
    assert.ok(longUrlLayout.sameInputWidth && longUrlLayout.separateRow, `link preview leaves the full editor row: ${JSON.stringify(longUrlLayout)}`);
    assert.ok(longUrlLayout.previewScroll <= longUrlLayout.previewClient + 1, `long URL has no intrinsic overflow: ${JSON.stringify(longUrlLayout)}`);
    assert.equal(longUrlLayout.break, 'anywhere');
    const longMessageUrl = await cdp.eval(`(()=>{
      const host=document.querySelector('#twd-smoke-chat #MiddleColumn');
      const message=document.createElement('div');message.className='Message';message.style.cssText='width:520px;max-width:100%;display:flex';
      message.innerHTML='<div class="message-content-wrapper" style="width:100%;min-width:0"><div class="message-content text" style="width:100%;min-width:0">'
        +'<div class="text-content"><a href="https://example.com/'+('unbroken'.repeat(100))+'">https://example.com/'+('unbroken'.repeat(100))+'</a></div></div></div>';
      host.appendChild(message);
      const bubble=message.querySelector('.message-content'),text=message.querySelector('.text-content'),link=text.querySelector('a');
      const result={message:message.clientWidth,bubble:bubble.clientWidth,bubbleScroll:bubble.scrollWidth,text:text.clientWidth,textScroll:text.scrollWidth,
        link:link.clientWidth,linkScroll:link.scrollWidth,break:getComputedStyle(link).overflowWrap};
      message.remove();return result;
    })()`);
    assert.ok(longMessageUrl.bubbleScroll <= longMessageUrl.bubble + 1, `message bubble stays within its column: ${JSON.stringify(longMessageUrl)}`);
    assert.ok(longMessageUrl.textScroll <= longMessageUrl.text + 1, `message text wraps an unbroken URL: ${JSON.stringify(longMessageUrl)}`);
    assert.equal(longMessageUrl.break, 'anywhere');

    const wideLayoutSource = fs.readFileSync(path.join(root, 'electron', 'features', 'desktop_like_wide.js'), 'utf8');
    const actions = await cdp.eval(`(()=>{
      const host=document.querySelector('#twd-smoke-chat #MiddleColumn');
      const standard=document.getElementById('twd-feature-desktop-standard');
      const list=document.createElement('div');
      list.innerHTML='<div class="messages-container"><div class="Message open"><div class="message-content-wrapper">'
        +'<div class="message-content text has-action-button"><div class="text-content">'+('wide message '.repeat(45))+'</div>'
        +'<div class="message-action-buttons-container"><div class="message-action-buttons message-action-buttons-shown">'
        +'<button class="Button round message-action-button"><i class="icon icon-share-filled"></i></button></div></div>'
        +'</div></div></div></div>';
      host.appendChild(list);
      const row=list.querySelector('.Message'),bubble=row.querySelector('.message-content'),button=row.querySelector('button');
      const samples=[];
      try{
        for(const mode of ['left','wide']){
          if(mode==='wide'){standard.sheet.disabled=true;(0,eval)(${JSON.stringify(wideLayoutSource)});}
          for(const panel of [0,360]){
            list.style.setProperty('--tgdl-rc',panel+'px');
            for(const chat of ['channel','group','own']){
              list.className='MessageList'+(chat==='channel'?' no-avatars':'');
              row.classList.toggle('own',chat==='own');
              for(const media of [false,true]){
                bubble.classList.toggle('media',media);
                bubble.style.width=media?'1400px':'';
                const r=list.getBoundingClientRect(),b=bubble.getBoundingClientRect(),a=button.getBoundingClientRect();
                samples.push({mode,panel,chat,media,width:a.width,gap:a.left-b.right,
                  clearance:r.left+list.clientWidth-a.right,viewport:list.clientWidth});
              }
            }
          }
        }
        return samples;
      }finally{
        document.getElementById('twd-feature-desktop-wide')?.remove();
        standard.sheet.disabled=false;
        list.remove();
      }
    })()`);
    for(const sample of actions){
      assert.ok(sample.width>=30 && sample.gap>=0 && sample.clearance>=0,
        `forward button must fit beside its bubble: ${JSON.stringify(sample)}`);
      if(sample.panel)assert.ok(sample.viewport<actions[0].viewport,'right panel narrows the list');
    }
    const mediaCaptions = await cdp.eval(`(()=>{
      const host=document.querySelector('#twd-smoke-chat #MiddleColumn'),standard=document.getElementById('twd-feature-desktop-standard');
      const legacy=document.createElement('style');
      // The pinned Web A build excludes captions from intrinsic sizing with this width pair.
      legacy.textContent='#smoke-adaptive-caption.legacy .has-adaptive-width > .content-inner > .text-content {width:0;min-width:100%}';
      document.head.appendChild(legacy);
      const list=document.createElement('div');list.id='smoke-adaptive-caption';list.className='MessageList';
      list.innerHTML='<div class="messages-container"><div class="Message"><div class="message-content-wrapper">'
        +'<div class="message-content media has-footer has-adaptive-width" style="width:480px"><div class="content-inner">'
        +'<div class="media-inner" style="height:120px"></div><div class="text-content">A caption on a video with a very long <a>https://example.com/'
        +'segment'.repeat(90)+'</a></div></div></div></div></div></div>';
      host.appendChild(list);
      try{
        const inner=list.querySelector('.content-inner'),caption=list.querySelector('.text-content');
        function measure(){
          const result={};
          for(const legacyMode of [false,true]){
            list.classList.toggle('legacy',legacyMode);
            const width=caption.getBoundingClientRect().width,innerWidth=inner.getBoundingClientRect().width;
            result[legacyMode?'legacy':'current']={width,innerWidth,scrollWidth:caption.scrollWidth,clientWidth:caption.clientWidth};
          }
          return result;
        }
        const left=measure();
        standard.sheet.disabled=true;
        (0,eval)(${JSON.stringify(wideLayoutSource)});
        return {left,wide:measure()};
      }finally{
        document.getElementById('twd-feature-desktop-wide')?.remove();
        standard.sheet.disabled=false;
        list.remove();
        legacy.remove();
      }
    })()`);
    for (const [layout, versions] of Object.entries(mediaCaptions)) {
      for (const [version, caption] of Object.entries(versions)) {
        assert.ok(caption.innerWidth > 200 && Math.abs(caption.width - caption.innerWidth) <= 1,
          `${layout}/${version}: the caption must use the media width: ${JSON.stringify(caption)}`);
        assert.ok(caption.scrollWidth <= caption.clientWidth + 1,
          `${layout}/${version}: a long caption link must fit the caption: ${JSON.stringify(caption)}`);
      }
    }

    const pasteLayout = await cdp.eval(`(async()=>{
      const host=document.createElement('div');host.id='twd-smoke-paste';
      host.style.cssText='position:fixed;left:0;top:0;width:720px;height:520px;z-index:2147483600;display:flex;flex-direction:column;background:#222';
      host.innerHTML='<div id="MiddleColumn" style="width:100%;height:100%;display:flex;flex-direction:column;min-height:0">'
        +'<div class="MessageList" style="flex:1 1 auto;min-height:0;overflow:auto;overflow-anchor:auto"><div id="twd-paste-history-top" style="height:100px"></div>'
        +Array.from({length:40},(_,i)=>'<div class="Message" data-message-id="'+i+'" style="height:58px">message '+i+'</div>').join('')+'</div>'
        +'<div class="middle-column-footer" style="flex:0 0 auto"><div class="Composer" style="display:flex;flex-direction:column">'
        +'<div class="composer-wrapper" style="min-width:0"><div id="editable-message-text" contenteditable="true" style="min-height:32px;white-space:pre-wrap">draft</div></div>'
        +'</div></div></div>';
      document.body.appendChild(host);
      const list=host.querySelector('.MessageList'),editor=host.querySelector('[contenteditable]');
      const footer=host.querySelector('.middle-column-footer');
      list.style.setProperty('position','relative','important');
      list.style.setProperty('height','auto','important');
      list.style.setProperty('flex','1 1 auto','important');
      list.style.setProperty('min-height','0','important');
      footer.style.setProperty('position','relative','important');
      footer.style.setProperty('flex','0 0 auto','important');
      list.scrollTop=720;const initial=list.scrollTop,initialHeight=list.clientHeight;
      const visible=()=>[...list.querySelectorAll('.Message[data-message-id]')].find(el=>el.getBoundingClientRect().bottom>list.getBoundingClientRect().top+1);
      const anchor=visible(),anchorId=anchor?.getAttribute('data-message-id'),anchorTop=anchor?.getBoundingClientRect().top;
      const samples=[
        'The sample scene uses three shared prefabs.\\n- [Post](D:/Example Project/Assets/Models/Fence/Prefabs/Post.prefab)\\n- [Straight fence](D:/Example Project/Assets/Models/Fence/Prefabs/Straight.prefab)\\n- [Corner fence](D:/Example Project/Assets/Models/Fence/Prefabs/Corner.prefab)\\nChanging a shared collider updates every instance.\\n\\nAll positions, rotations and scales are preserved.',
        '**Formatted text**\\n\\n- one\\n- two\\n- three\\n\\nhttps://example.com/'+('long-segment'.repeat(30)),
        'Repeated paste with multiple paragraphs\\n'.repeat(45)
      ];
      let caretAtEnd=true;
      for(const text of samples){
        editor.focus();editor.textContent=editor.textContent+'\\n'+text;
        editor.style.setProperty('height',Math.min(160,32+editor.textContent.split('\\n').length*20)+'px','important');
        editor.style.setProperty('max-height','160px','important');
        const range=document.createRange();range.selectNodeContents(editor);range.collapse(false);
        const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
        caretAtEnd=caretAtEnd&&selection.anchorOffset===editor.childNodes.length;
      }
      const top=document.getElementById('twd-paste-history-top');top.style.height='148px';
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const anchorAfter=visible(),anchorAfterTop=anchorAfter?.getBoundingClientRect().top;
      list.scrollTop=list.scrollHeight-list.clientHeight;
      const bottomGap=list.scrollHeight-list.clientHeight-list.scrollTop;
      return {initial,after:list.scrollTop,initialHeight,finalHeight:list.clientHeight,editorHeight:editor.getBoundingClientRect().height,
        anchor:getComputedStyle(list).overflowAnchor,anchorId,anchorAfterId:anchorAfter?.getAttribute('data-message-id'),anchorDelta:anchorAfterTop-anchorTop,
        bottomGap,caretAtEnd,passes:samples.length,content:editor.textContent.includes('All positions, rotations and scales are preserved.')};
    })()`);
    assert.equal(pasteLayout.anchor, 'auto', `the message list keeps browser scroll anchoring enabled: ${JSON.stringify(pasteLayout)}`);
    assert.equal(pasteLayout.anchorAfterId, pasteLayout.anchorId, `the same message remains the visible anchor after composer reflow: ${JSON.stringify(pasteLayout)}`);
    assert.ok(Math.abs(pasteLayout.anchorDelta) <= 1, `composer growth preserves the visible message position: ${JSON.stringify(pasteLayout)}`);
    assert.equal(pasteLayout.bottomGap, 0, `the list remains at the bottom when the reader was at the bottom: ${JSON.stringify(pasteLayout)}`);
    assert.ok(pasteLayout.editorHeight > 48, `the editor expands for multi-paragraph content: ${JSON.stringify(pasteLayout)}`);
    assert.equal(pasteLayout.passes, 3);
    assert.equal(pasteLayout.content, true, 'the sample with formatted paths survives a rich paste');
    await cdp.eval('document.getElementById("twd-smoke-paste").remove()');
    const reactions = await cdp.eval(`(()=>{
      const message=document.createElement('div');message.className='Message';
      message.innerHTML='<div class="message-content-wrapper"><div class="message-content media has-adaptive-width" style="width:255px;height:100px"></div>'
        +'<div class="Reactions is-outside" style="display:flex;flex-wrap:wrap;contain:inline-size;gap:4px">'
        +Array.from({length:12},()=>'<span style="flex:0 0 56px;height:28px"></span>').join('')+'</div></div>';
      document.querySelector('#twd-smoke-chat #MiddleColumn').appendChild(message);
      const media=message.querySelector('.media').getBoundingClientRect(),row=message.querySelector('.Reactions');
      const rect=row.getBoundingClientRect(),chips=[...row.children].map(el=>el.getBoundingClientRect().top);
      return {sameWidth:rect.width===media.width,below:rect.top>=media.bottom,rows:new Set(chips).size};
    })()`);
    assert.deepEqual(reactions, { sameWidth: true, below: true, rows: 3 }, 'outside reactions wrap across the adaptive media width');
    const inlineCards = await cdp.eval(`(async()=>{
      const count=()=>document.querySelectorAll('#_cnw_ .dl_card').length,before=count();
      for(const sel of ['#smoke-m11 .icon-download','#smoke-m11 .icon-close'])
        document.querySelector(sel).dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,button:0}));
      await new Promise(r=>setTimeout(r,150));
      const after=count();
      document.getElementById('twd-smoke-chat').remove();
      return after-before;
    })()`);
    assert.equal(inlineCards, 0, 'inline media load/cancel only fills the media cache');

    const hiddenLinks = await cdp.eval(`(()=>{
      const api=window.__twdMessageFilterApi,a=(href,text)=>'<div class="text-content">Текст <a class="text-entity-link" href="'+href+'">'+text+'</a></div>';
      return {
        bot:api.testHtml(a('https://t.me/promo_bot?start=ref1','жми сюда')),
        startParam:api.testHtml(a('https://t.me/shopname?start=abc','магазин')),
        visibleMention:api.testHtml(a('https://t.me/promo_bot','@promo_bot')),
        invite:api.testHtml(a('https://t.me/+AbCdEf123','канал')),
        postLink:api.testHtml(a('https://t.me/somechannel/9358','подвижки')),
        external:api.testHtml(a('https://store.steampowered.com/app/1','Стим')),
        footer:api.testMessages([a('https://t.me/news_bot','предложить новость'),a('https://t.me/news_bot','предложить новость'),a('https://t.me/news_bot','предложить новость'),a('https://t.me/other_bot?start=x','бонус')]),
      };
    })()`);
    const crossChat = await cdp.eval(`(async()=>{
      const host=document.createElement('div');host.id='twd-smoke-dl';host.style.cssText='position:fixed;left:0;top:0;width:10px;height:10px;overflow:hidden;';
      host.innerHTML='<div id="MiddleColumn"><div class="MiddleHeader"><div class="ChatInfo"><div class="Avatar" data-peer-id="-1002"></div></div></div>'
        +'<div class="Message" data-message-id="57"><div class="File"><div class="file-icon-container"></div><div class="file-title" title="a.pdf">a.pdf</div></div></div></div>';
      document.body.appendChild(host);
      const visual=window.__twdVisualActive;window.__twdVisualActive=true;
      window.__tgdl.registry['57']={mid:'57',peer:'-1001',id:777,filename:'a.pdf',status:'completed',recv:1,total:1};
      await new Promise(r=>setTimeout(r,900));
      const file=host.querySelector('.File'),otherChat=file.dataset.tgdlDone==='1';
      host.querySelector('.Avatar').setAttribute('data-peer-id','-1001');
      await new Promise(r=>setTimeout(r,900));
      const ownChat=file.dataset.tgdlDone==='1';
      delete window.__tgdl.registry['57'];host.remove();window.__twdVisualActive=visual;
      return {otherChat,ownChat};
    })()`);
    assert.deepEqual(crossChat, { otherChat: false, ownChat: true }, 'a download mark belongs to its own chat only');

    const phraseChecks = await cdp.eval(`(()=>{
      const api=window.__twdMessageFilterApi;
      return {
        microsoft:api.testText('Скачал обновление с microsoft.com и reddit.com'),
        shortLink:api.testText('подробнее: t.co/abc123'),
        cyrHashtag:api.testText('#реклама новый курс'),
        cyrHashtagEnd:api.testText('Новый курс #реклама'),
        insideWord:api.testText('Это антиреклама продукта'),
        adWord:api.testText('Реклама. ООО Ромашка'),
      };
    })()`);
    assert.deepEqual(phraseChecks, { microsoft: false, shortLink: true, cyrHashtag: true, cyrHashtagEnd: true, insideWord: false, adWord: false });
    assert.deepEqual(hiddenLinks, {
      bot: true, startParam: true, visibleMention: false, invite: true, postLink: false, external: false,
      footer: [false, false, false, true],
    });

    const historyRuntime = await waitFor(
      () => cdp.eval('!!window.__twdMessageHistoryApi'),
      10000,
      'message history runtime'
    );
    assert.equal(historyRuntime, true, 'history runtime must exist even when all history options start disabled');
    const historyDefaults = await cdp.eval('window.tgBridge.invoke("get_settings").then(s=>({savePublic:s.messages_save_public,scope:s.messages_history_scope}))');
    assert.deepEqual(historyDefaults, { savePublic: false, scope: 'client' });
    const historyToggle = await cdp.eval(`(()=>{
      const api=window.__twdMessageHistoryApi;
      const on=api.configure({showDeleted:true,savePublic:false});
      const liveOn=window.__twdMessageHistoryConfig&&window.__twdMessageHistoryConfig.showDeleted===true;
      window.dispatchEvent(new CustomEvent('__twd_history_update',{detail:{kind:'new',chatId:'-987654321',messageId:'1',text:'blocked public',timestamp:Date.now()}}));
      const publicBlocked=api.get('-987654321','1')===null;
      const publicOn=api.configure({savePublic:true});
      window.dispatchEvent(new CustomEvent('__twd_history_update',{detail:{kind:'new',chatId:'-987654321',messageId:'2',text:'allowed public',timestamp:Date.now()}}));
      const publicAllowed=!!api.get('-987654321','2');
      window.dispatchEvent(new CustomEvent('__twd_history_update',{detail:{kind:'delete',items:[{chatId:'123456789',messageId:'7.125',text:'cancelled local upload',outgoing:true,timestamp:Date.now()}],timestamp:Date.now()}}));
      const localIgnored=api.get('123456789','7.125')===null;
      const off=api.configure({showDeleted:false,savePublic:false});
      const liveOff=window.__twdMessageHistoryConfig&&window.__twdMessageHistoryConfig.showDeleted===false&&window.__twdMessageHistoryConfig.savePublic===false;
      return {on:on.showDeleted===true,liveOn,publicBlocked,publicOn:publicOn.savePublic===true,publicAllowed,localIgnored,off:off.showDeleted===false&&off.savePublic===false,liveOff};
    })()`);
    assert.deepEqual(historyToggle, { on: true, liveOn: true, publicBlocked: true, publicOn: true, publicAllowed: true, localIgnored: true, off: true, liveOff: true });

    const downloads = await cdp.eval('window.tgBridge.invoke("get_downloads")');
    assert.ok(Array.isArray(downloads));

    // Exercise the real blob streaming path: blob URL lives in the page, preload
    // reads it as a stream, main writes chunks to a .part file and atomically renames.
    // An unclicked save asks in the in-app modal, and a click faked by the page cannot confirm it.
    const unclicked = await cdp.eval(`(async()=>{
      const url=URL.createObjectURL(new Blob([new Uint8Array(16)]));
      const p=window.tgBridge.saveBlob(url,'smoke-unclicked.bin');
      let ok=null;for(let i=0;i<40&&!(ok=document.querySelector('._mo_ #_mo_ok_'));i++)await new Promise(r=>setTimeout(r,50));
      if(ok)ok.click();
      const r=await p;URL.revokeObjectURL(url);
      return {modal:!!ok,result:r&&r.error};
    })()`);
    assert.deepEqual(unclicked, { modal: true, result: 'cancelled' });
    // CDP input is trusted, like a real click on the download button.
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
    await cdp.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
    const blobSaved = await cdp.eval(`(async()=>{
      const viewer=document.createElement('dialog'); viewer.id='MediaViewer';
      viewer.style.cssText='position:fixed;inset:0;margin:0;width:100vw;height:100vh;max-width:none;max-height:none;background:#111';
      document.body.appendChild(viewer);viewer.showModal();
      const bytes=new Uint8Array(2*1024*1024); bytes.fill(0x5a);
      const url=URL.createObjectURL(new Blob([bytes],{type:'application/octet-stream'}));
      try{return await window.tgBridge.saveBlob(url,'smoke-stream.bin');}
      finally{URL.revokeObjectURL(url);}
    })()`);
    assert.equal(blobSaved && blobSaved.ok, true, 'streamed blob must save successfully');
    assert.ok(Number.isInteger(blobSaved.id) && blobSaved.id > 0);
    const viewerCard = await waitFor(() => cdp.eval(`(async()=>{
      const viewer=document.getElementById('MediaViewer'),wrap=document.getElementById('_cnw_');
      const cards=[...wrap.querySelectorAll('.dl_card')].filter(c=>c.textContent.includes('smoke-stream.bin'));
      const card=cards[0],notice=card?.querySelector('.Notification');
      if(!notice||wrap.parentNode!==viewer||!notice.querySelector('.icon-check'))return null;
      const rect=notice.getBoundingClientRect(),hit=document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2);
      if(!notice.contains(hit)||Number(getComputedStyle(card).opacity)<0.5)return null;
      viewer.close();await Promise.resolve();const afterClose=wrap.parentNode===document.body;
      viewer.showModal();await Promise.resolve();const afterReopen=wrap.parentNode===viewer;
      viewer.remove();await Promise.resolve();
      return {count:cards.length,afterClose,afterReopen,afterRemoval:wrap.parentNode===document.body&&wrap.contains(card)};
    })()`), 4000, 'saved download card is visible above the media dialog');
    assert.deepEqual(viewerCard, { count: 1, afterClose: true, afterReopen: true, afterRemoval: true });
    const streamed = await waitFor(async () => {
      const list = await cdp.eval('window.tgBridge.invoke("get_downloads")');
      return list.find(x => x.id === blobSaved.id && x.status === 'completed' && x.exists) || null;
    }, 10000, 'streamed blob registry entry');
    const streamedPath = path.join(smokeDownloads, streamed.filename);
    assert.equal(fs.statSync(streamedPath).size, 2 * 1024 * 1024);
    const fd = fs.openSync(streamedPath, 'r');
    const first = Buffer.alloc(1);
    try { fs.readSync(fd, first, 0, 1, 0); } finally { fs.closeSync(fd); }
    assert.equal(first[0], 0x5a);
    await cdp.eval(`window.tgBridge.invoke("delete_download",{id:${blobSaved.id}})`);
    assert.equal(fs.existsSync(streamedPath), false, 'smoke blob file must be deleted after verification');

    await waitFor(() => cdp.eval('window.__tgNotifIntercept === true'), 15000, 'notification interception');
    await cdp.eval(`window.tgBridge.invoke("preview_notification",{
      mode:"settings",title:"VISIBLE PREVIEW NAME",body:"VISIBLE PREVIEW BODY",peerId:"1",icon:"",
      previewSettings:{hideText:true,hideSender:true,hideAvatar:true,duration:2}
    }).then(()=>true)`);
    const popupTarget = await waitFor(async () => {
      const list = await jsonGet(port, '/json/list');
      return list.find(x => x.type === 'page' && x.url === 'twd-notification://popup/') || null;
    }, 10000, 'notification popup renderer');
    const popupCdp = new Cdp(popupTarget.webSocketDebuggerUrl);
    await popupCdp.open();
    try {
      const privacyPreview = await waitFor(async () => popupCdp.eval(`(()=>{
        const cards=[...document.querySelectorAll('.card')];const c=cards[cards.length-1];if(!c)return null;
        return {title:c.querySelector('.title')?.textContent||'',body:c.querySelector('.text')?.textContent||'',hasImage:!!c.querySelector('.avatar img'),avatar:c.querySelector('.avatar')?.textContent?.trim()||''};
      })()`), 5000, 'privacy notification preview');
      assert.notEqual(privacyPreview.title, 'VISIBLE PREVIEW NAME');
      assert.notEqual(privacyPreview.body, 'VISIBLE PREVIEW BODY');
      assert.equal(privacyPreview.hasImage, false);
      assert.equal(Array.from(privacyPreview.avatar).length, 1);
    } finally { popupCdp.close(); }
    await waitFor(async () => {
      const list = await jsonGet(port, '/json/list');
      return !list.some(x => x.id === popupTarget.id);
    }, 10000, 'empty notification popup is released');
    await cdp.eval('window.tgBridge.invoke("show_notification",{title:"TWD smoke",body:"notification pipeline",peerId:"1"}).then(()=>true)');
    // Same entry point the patched Web A notifier uses when no service-worker controller exists.
    await cdp.eval('window.__twdConsumeSwNotification({type:"showMessageNotification",payload:{title:"TWD sink",body:"no controller path",chatId:"1",messageId:"99"}})');
    const sinkPopup = await waitFor(async () => {
      const list = await jsonGet(port, '/json/list');
      const target = list.find(x => x.type === 'page' && x.url === 'twd-notification://popup/');
      if (!target) return null;
      assert.notEqual(target.id, popupTarget.id, 'the post-idle notification uses a fresh window');
      const c = new Cdp(target.webSocketDebuggerUrl);
      await c.open();
      try { return await c.eval('[...document.querySelectorAll(".card .title")].some(n=>n.textContent==="TWD sink")'); }
      finally { c.close(); }
    }, 10000, 'notification delivered through SW-less sink');
    assert.equal(sinkPopup, true);
    // Feed the desktop reader a reaction-only snapshot without changing Telegram's own store.
    const reactionStart = events.length;
    await cdp.eval(`(() => {
      const runtime = window.__tgRuntime, get = runtime.getGlobal;
      const snapshot = {
        chats: { listIds: { active: ['1'] } },
        messages: { byChatId: { 1: { threadsById: { '-1': { readState: { unreadCount: 0, unreadReactionsCount: 1 } } } } } }
      };
      window.restoreBadgeReader = () => { runtime.getGlobal = get; window.__twdUnreadChanged(snapshot, get()); };
      runtime.getGlobal = () => snapshot;
      window.__twdUnreadChanged(get(), snapshot);
      return true;
    })()`);
    try {
      await waitFor(() => events.slice(reactionStart).includes('[TWD-BADGE] applied 1'), 5000, 'reaction-only tray and taskbar badge');
    } finally {
      await cdp.eval('window.restoreBadgeReader(); delete window.restoreBadgeReader');
    }
    await waitFor(() => /applied 1[\s\S]*\[TWD-BADGE\] applied 0/.test(events.slice(reactionStart)), 5000, 'reaction badge clears');
    const badge = await cdp.eval(`(async()=>{
      const invoke=window.tgBridge.invoke;
      const missing=await invoke('set_notifications_count',{count:4});
      const dataURL=await invoke('get_tray_base');
      const trayOnly=await invoke('set_notifications_count',{count:4,dataURL});
      const applied=await invoke('set_notifications_count',{count:4,dataURL,overlay:dataURL});
      const cleared=await invoke('set_notifications_count',{count:0});
      return {missing:missing.ok,trayOnly:trayOnly.ok,applied:applied.ok,taskbar:applied.taskbarUpdated,cleared:cleared.ok};
    })()`);
    assert.deepEqual(badge, { missing: false, trayOnly: process.platform !== 'win32', applied: true, taskbar: true, cleared: true });

    // Force the Telegram renderer to crash. window.cjs must recover it in-place.
    try { await cdp.call('Page.crash'); } catch (_) {}
    cdp.close(); cdp = null;
    const recovered = await waitFor(() => telegramTarget(port), 20000, 'renderer crash recovery');
    assert.match(recovered.url, /^https:\/\/web\.telegram\.org\/a/);
    assert.equal(child.exitCode, null, 'browser process must survive renderer crash');

    if (process.env.TWD_SMOKE_VERBOSE === '1') console.log('--- Electron tail ---\n' + log);
    console.log('SMOKE PASS: launch, Telegram, proxy, IPC, addons, live history, downloads, notifications, crash recovery');
  } catch (e) {
    console.error('SMOKE FAIL:', e.stack || e.message || e);
    if (log) console.error('--- Electron tail ---\n' + log);
    process.exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else child.kill('SIGKILL');
    } catch (_) {}
    await sleep(300);
    // Electron helpers can hold profile files briefly after taskkill.
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch (_) {}
  }
})().catch(e => {
  console.error(e.stack || e);
  process.exitCode = 1;
});
