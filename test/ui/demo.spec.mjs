import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test, expect, curated, ready, refresh } from './fixture.mjs';

async function scrollIntoView(page, selector) {
  // A refresh can replace the wait rows. Resolve the current row, scroll it,
  // and check its bounds together within a single browser task.
  await page.waitForFunction(selector => {
    const element = document.querySelector(selector);
    if (!element) return false;
    element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && bottom > 0 && top < window.innerHeight
      && right > 0 && left < window.innerWidth;
  }, selector, { timeout: 3000 });
}

const captions = [
  [0,8,'The client needs one decision. Builder can continue independent work while Reviewer checks.'],
  [8,20,'The shared board makes the request and its owner visible.'],
  [20,31,'Manual read-only CLI output from this synthetic board; agents normally check their task brief.'],
  [31,43,'Claimed means someone took the request. It is not an answer.'],
  [43,57,'A short answer gives the decision and a useful reference.'],
  [57,69,'The dependency is resolved, and the thread closes.'],
  [69,76,'The human can inspect and intervene without pretending to be an agent.'],
  [76,82,'Local files, Node 20+. For trusted agents sharing one OS user. Choose the guide for your role.']
];
test('82 second synthetic actual-product capture', async ({ browser, board }) => {
  await fs.mkdir(curated, { recursive: true });
  // Fixture opens the actual signed synthetic question as its fictional builder.
  const context = await browser.newContext({ viewport: { width:1280, height:720 },
    recordVideo: { dir:path.join(curated,'.video'), size:{width:1280,height:720} } });
  const page = await context.newPage();
  await ready(page, board);
  // These overlays caption the served actual product; they never replace/mock its app or API.
  await page.evaluate(() => {
    const label = document.createElement('div'); label.id = 'demo-label';
    label.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:#101820;color:white;padding:10px 16px;z-index:9999;font:16px system-ui';
    const watermark = document.createElement('strong');
    watermark.textContent = 'Scripted demo · synthetic data';
    const caption = document.createElement('div'); caption.id='demo-caption';
    label.append(watermark, caption); document.body.append(label);
  });
  const start = Date.now();
  const at = async seconds => { const remaining = start + seconds*1000-Date.now(); if (remaining>0) await page.waitForTimeout(remaining); };
  const caption = async n => page.locator('#demo-caption').evaluate((el,text) => el.textContent=text, captions[n][2]);
  await caption(0);
  await page.screenshot({path:path.join(curated,'first.png')});
  await page.screenshot({path:path.join(curated,'poster.png')});
  await at(8); await caption(1);
  const openWait = '.thread-waits .is-open';
  const claimedWait = '.thread-waits .is-claimed';
  const answeredWait = '.thread-waits .is-answered';
  await scrollIntoView(page, openWait);
  await expect(page.locator(openWait)).toContainText('reviewer');
  await expect(page.locator(openWait)).toContainText('unclaimed');
  await at(20); await caption(2);
  const output = await board.manualRead();
  await page.evaluate(text => {
    const terminal = document.createElement('pre'); terminal.id='manual-cli';
    terminal.textContent='Manual read-only CLI: iac show <synthetic-thread> --compact\n'+text;
    terminal.style.cssText='position:fixed;inset:80px 24px 120px;background:#101820;color:#fff;z-index:9000;overflow:auto;padding:20px;font:17px monospace;white-space:pre-wrap';
    document.body.append(terminal);
  }, output);
  await at(31); await page.locator('#manual-cli').evaluate(el => el.remove()); await caption(3);
  board.tick(); await board.a.post({ as:'reviewer', thread:board.main, kind:'ack', body:'I will check the synthetic demo contract.' });
  await refresh(page);
  await scrollIntoView(page, claimedWait);
  await expect(page.locator(claimedWait)).toBeInViewport();
  await expect(page.locator(claimedWait)).toContainText('reviewer');
  await expect(page.locator(claimedWait)).toContainText('not answered yet');
  await at(41); await page.screenshot({path:path.join(curated,'middle.png')});
  await at(43); await caption(4);
  board.tick(); await board.a.post({ as:'reviewer', thread:board.main, kind:'answer', body:'Use displayName, as shown in the demo contract.' });
  await refresh(page);
  await expect(page.locator('.body').filter({hasText:'Use displayName'})).toBeVisible();
  await scrollIntoView(page, answeredWait);
  await expect(page.locator(answeredWait)).toBeInViewport();
  await expect(page.locator(answeredWait)).toContainText('reviewer');
  await at(57); await caption(5);
  board.tick(); await board.a.post({ as:'builder', thread:board.main, kind:'resolution', body:'Synthetic demo client will use displayName. Decision resolved.' });
  await refresh(page); await expect(page.locator('#view')).toContainText('Closed thread');
  await at(69); await caption(6);
  await scrollIntoView(page, '#attention');
  await at(76); await caption(7);
  await page.evaluate(() => {
    const card=document.createElement('div'); card.textContent='Human: README.md · Agents: AGENT-GUIDE.md\nSynthetic walkthrough complete';
    card.style.cssText='position:fixed;inset:200px 150px 200px;background:#fff;color:#101820;padding:40px;z-index:9500;font:26px system-ui;white-space:pre-line';
    document.body.append(card);
  });
  await at(81); await page.screenshot({path:path.join(curated,'final.png')});
  await at(82);
  const ended = Date.now(), video = page.video();
  await context.close();
  await video.saveAs(path.join(curated,'demo.webm'));
  await fs.rm(path.join(curated,'.video'),{recursive:true,force:true});
  const stamp=n=>'00:'+String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0')+'.000';
  await fs.writeFile(path.join(curated,'transcript.txt'),
    'Scripted demo · synthetic data. Fictional alex, builder and reviewer. No independent live agents or harness attestation.\n'+
    captions.map(([s,e,t])=>s+'–'+e+'s '+t).join('\n')+
    '\nCLI was a real read-only subprocess over the isolated fixture. Automatic briefs remain unverified; consult README troubleshooting.\n');
  await fs.writeFile(path.join(curated,'captions.vtt'),'WEBVTT\n\n'+captions.map(([s,e,t])=>stamp(s)+' --> '+stamp(e)+'\nScripted demo · synthetic data\n'+t+'\n').join('\n'));
  const bytes=await fs.readFile(path.join(curated,'demo.webm'));
  expect(bytes.length, 'Bounded synthetic recording transfer').toBeLessThanOrEqual(32 * 1024 * 1024);
  // Read actual container duration in Chromium; no external renderer or decoder.
  const metadataContext = await browser.newContext();
  const metadataPage = await metadataContext.newPage();
  const media = await metadataPage.evaluate(async ({data,elapsed}) => {
    const video=document.createElement('video');
    video.src='data:video/webm;base64,'+data;
    const duration=await new Promise((resolve,reject) => {
      const timeout=setTimeout(()=>reject(new Error('WebM duration unavailable')),10000);
      const finish=()=>{ if(Number.isFinite(video.duration)&&video.duration>0) {clearTimeout(timeout);resolve(video.duration);} };
      video.onloadedmetadata=()=>{finish(); if(!Number.isFinite(video.duration)) video.currentTime=1e9;};
      video.ontimeupdate=finish; video.onerror=()=>reject(new Error('WebM metadata decode failed'));
    });
    video.ontimeupdate=null;
    const offset=duration-elapsed;
    const frames=[];
    for(const seconds of [1,41,81]) {
      await new Promise((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(new Error('Encoded frame seek failed')),10000);
        video.onseeked=()=>{clearTimeout(timeout);resolve();};
        video.currentTime=Math.min(duration-0.05,Math.max(0,offset+seconds));
      });
      const canvas=document.createElement('canvas');
      canvas.width=video.videoWidth;canvas.height=video.videoHeight;
      canvas.getContext('2d').drawImage(video,0,0);
      frames.push(canvas.toDataURL('image/png').split(',')[1]);
    }
    return {duration,width:video.videoWidth,height:video.videoHeight,frames};
  }, {data:bytes.toString('base64'),elapsed:(ended-start)/1000});
  const durationSeconds=media.duration;
  for(const [index,name] of ['first','middle','final'].entries())
    await fs.writeFile(path.join(curated,'encoded-video-'+name+'.png'),Buffer.from(media.frames[index],'base64'));
  await metadataContext.close();
  const timelineOffsetSeconds=durationSeconds-(ended-start)/1000;
  expect(timelineOffsetSeconds).toBeGreaterThanOrEqual(0);
  const vttStamp=n=>new Date(Math.round(n*1000)).toISOString().slice(11,23);
  await fs.writeFile(path.join(curated,'captions.vtt'),'WEBVTT\n\n'+
    (timelineOffsetSeconds>0 ? '00:00:00.000 --> '+vttStamp(timelineOffsetSeconds)+'\nScripted demo · synthetic data\nPreparing the actual served viewer.\n\n' : '')+
    captions.map(([s,e,t])=>vttStamp(s+timelineOffsetSeconds)+' --> '+vttStamp(e+timelineOffsetSeconds)+'\nScripted demo · synthetic data\n'+t+'\n').join('\n'));
  await fs.writeFile(path.join(curated,'capture.json'),JSON.stringify({
    sourceSHA:process.env.VIEWER_SOURCE_SHA, start:new Date(start).toISOString(), end:new Date(ended).toISOString(),
    timelineElapsedMs:ended-start, durationSeconds, timelineOffsetSeconds,
    offsetMethod:'End-anchored to measured WebM duration; includes recorder close tail in offset, review frame alignment',
    videoIncludesSetup:true, dimensions:{width:media.width,height:media.height},
    encodedFrameCheckpointsSeconds:[1,41,81], intendedCaptionToleranceSeconds:0.5,
    checkpointsSeconds:[0,41,81], bytes:bytes.length, sha256:createHash('sha256').update(bytes).digest('hex'),
    fixture:'new isolated signed synthetic board; explicit self identities; no live agents'
  },null,2));
});
