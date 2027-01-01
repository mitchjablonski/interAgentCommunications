import AxeBuilder from '@axe-core/playwright';
import { brief } from '../../src/format.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, curated, ready, refresh, recover, fixture } from './fixture.mjs';
import { registerAgentPilotIntervals } from './agent-pilot-intervals.mjs';

async function openThreadActions(page) {
  const actions = page.locator('details[data-disclosure="actions"]');
  await expect(actions).toHaveCount(1);
  if (!(await actions.evaluate(el => el.open))) await actions.locator('summary').first().click();
  await expect(actions).toHaveJSProperty('open', true);
}

async function pauseBoardClock(page) {
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 60_000);
}

// Simulate the API's placeholder, never filesystem permissions on the runner.
// The real read-error response shape is covered by test/unreadable-thread.test.js.
async function maskThread(page, id, reason = 'EACCES') {
  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const state = await response.json();
    state.waiting = state.waiting.filter(w => w.thread !== id);
    state.threads = state.threads.map(t => t.id !== id ? t : {
      id, status:'unreadable', title:'(unreadable thread)', project:'unscoped',
      created:null, opener:null, expiresAt:null, lastActivity:'1970-01-01T00:00:00.000Z',
      idle:false, closed:false, participants:[], posts:[], damagedLines:[{kind:'read-error', reason}],
    });
    await route.fulfill({ response, json:state });
  });
}

test('unavailable threads stay out of open counts and never discard a draft', async ({ page, board }) => {
  await pauseBoardClock(page);
  await page.setViewportSize({width:320,height:780});
  await ready(page,board);
  await page.locator('#body').fill('Keep this until access returns');
  await maskThread(page,board.main);
  await refresh(page);
  await expect(page.locator('#boardWarning')).toContainText('1 thread unavailable across all projects');
  await expect(page.locator('#meta')).toContainText('1 open');
  await expect(page.locator('#conversationStart')).toContainText(board.main);
  await expect(page.locator('#view')).toContainText('iac verify ' + board.main);
  await expect(page.locator('#view')).not.toContainText(/1970|Invalid Date|opened by/);
  await expect(page.locator('#view .compose,#view [data-act]')).toHaveCount(0);
  await expect(page.locator('#threads [data-t="'+board.main+'"] .sig')).toHaveCount(0);
  await page.locator('#proj').selectOption('example/other');
  await expect(page.locator('#boardWarning')).toContainText(board.main);
  await expect(page.locator('#threads [data-t="'+board.main+'"]')).toHaveCount(0);
  await expect(await recover(page)).toHaveValue(/Keep this until access returns/);
  await page.locator('#proj').selectOption('all');
  await page.locator('#search').fill(board.main);
  await expect(page.locator('#threads .thread-button')).toHaveCount(1);
  await expect(page.locator('#meta')).toContainText('0 open');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.unroute('**/api/state');
  await refresh(page);
  await expect(page.locator('#boardWarning')).toBeEmpty();
  await expect(page.locator('#body')).toHaveValue('Keep this until access returns');
});

test('an oversized placeholder cannot release an uncertain send', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await page.route('**/api/post', route => route.abort());
  await page.locator('#body').fill('Did this land?');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('unconfirmed');
  await maskThread(page,board.main,'ETHREADTOOBIG');
  await refresh(page);
  await expect(page.locator('#view')).toContainText('larger than the configured limit');
  await page.unroute('**/api/state');
  await page.clock.fastForward(4000);
  await expect(page.locator('#send')).toBeDisabled();
  await expect(page.locator('#body')).toHaveValue('Did this land?');
  await refresh(page);
  await expect(page.locator('#send')).toBeEnabled();
});

test('per-post Reply links context, preserves the draft and leaves another agent’s wait alone', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  const reply = page.getByRole('button',{name:/Reply to builder on p-/});
  const id = await reply.getAttribute('data-reply-post');
  await page.locator('#body').fill('A note for @builder');
  await reply.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#body')).toBeFocused();
  await expect(page.locator('#body')).toHaveValue('A note for @builder');
  await expect(page.locator('#re')).toHaveValue(id);
  await expect(page.locator('#replyEffect')).toContainText('Linked to ' + id);
  await expect(page.locator('#replyEffect')).toContainText('mention alone');
  await expect(page.locator('#replyEffect')).toContainText('add names in Ask for a response');
  await page.locator('#wo').fill('builder');
  await expect(page.locator('#replyEffect')).toContainText('requesting a reply');
  await page.locator('#wo').fill('');
  await refresh(page);
  await expect(page.locator('#re')).toHaveValue(id);
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Post sent');
  await expect(page.locator('.post a[href="#post-'+id+'"]')).toHaveText('re ' + id);
  await expect(page.locator('.thread-waits li')).toContainText('Open Next action: reviewer');
  await expect(page.locator('#replyEffect')).toHaveText('This reply leaves requests for other agents open.');
});

test('the preview distinguishes a claim, an answer by status and closing the thread', async ({page,board}) => {
  await ready(page,board);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  const effect = page.locator('#replyEffect');
  await expect(effect).toHaveText('If accepted, this answers 1 request for you.');
  await page.locator('#kind').selectOption('ack');
  await expect(effect).toContainText('1 request for you. An answer is still due.');
  await page.locator('#wo').fill('builder');
  await page.locator('#kind').selectOption('resolution');
  await expect(effect).toContainText('closes this thread');
  await expect(effect).toContainText('no active request');
  await page.locator('#wo').fill('');
  await page.locator('#kind').selectOption('status');
  await expect(effect).toContainText('this status counts as an answer to 1 request');
  await page.locator('#body').fill('Tuesday works.');
  await page.locator('#send').click();
  await expect(page.locator('.thread-waits li')).toContainText('Answered');
  await expect(effect).toBeEmpty();
});

test('recipient controls precede Send and a new thread explains how to ask', async ({page,board}) => {
  await pauseBoardClock(page);
  await page.setViewportSize({width:320,height:780});
  await ready(page,board);
  await page.locator('#body').focus();
  for (const selector of ['#kind','#wo','#send']) {
    await page.keyboard.press('Tab');
    await expect(page.locator(selector)).toBeFocused();
  }
  await page.locator('#newBtn').click();
  await page.locator('#body').fill('Please check this @reviewer');
  const effect = page.locator('#replyEffect');
  await expect(effect).toContainText('mention alone');
  await expect(effect).toContainText('add names in Ask for a response');
  await page.locator('#wo').fill('reviewer');
  await expect(effect).toHaveText('You are requesting a reply from the listed recipients.');
});

test('incomplete history keeps surviving requests visible without Clear or Reply', async ({page,board}) => {
  await ready(page,board);
  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const state = await response.json();
    const t = state.threads.find(t => t.id === board.other);
    Object.assign(t,{status:'damaged',verified:false,damagedLines:[{kind:'missing-open'}]});
    for (const w of state.waiting) if (w.thread === board.other) w.status = 'damaged';
    await route.fulfill({response,json:state});
  });
  await refresh(page);
  await expect(page.locator('#attention')).toContainText('Incomplete history');
  await expect(page.locator('#waiting [data-thread="'+board.other+'"][data-unwait]')).toHaveCount(0);
  await page.locator('#attention [data-t="'+board.other+'"]').click();
  await expect(page.locator('#view')).toContainText('opening event is missing');
  await expect(page.locator('#view .post')).toHaveCount(1);
  await expect(page.locator('.thread-waits li')).toContainText('Incomplete history');
  await expect(page.locator('#send,[data-reply-post]')).toHaveCount(0);
});

test('a lost create response stays on hold when its new thread cannot be read', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  let created;
  await page.route('**/api/open', async route => {
    const response = await route.fetch();
    created = (await response.json()).thread;
    await route.abort();
  });
  await page.locator('#newBtn').click();
  await page.locator('#title').fill('Synthetic lost response');
  await page.locator('#body').fill('Did this create a thread?');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('unconfirmed');
  expect(created).toBeTruthy();
  await maskThread(page,created);
  await refresh(page);
  await expect(page.locator('#refreshResult')).toContainText('remain on hold');
  await expect(page.locator('#send')).toBeDisabled();
  await page.unroute('**/api/state');
  await refresh(page);
  await expect(page.locator('#send')).toBeEnabled();
  await expect(page.locator('#threads [data-t="'+created+'"]')).toHaveCount(1);
});

test('an acknowledgment from this viewer still allows an answer from this viewer', async ({page,board}) => {
  await ready(page,board);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  await page.locator('#kind').selectOption('ack');
  await page.locator('#body').fill('Taking this.');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Post sent');
  await expect(page.locator('.thread-waits li')).toContainText('Claimed');
  await page.locator('#kind').selectOption('answer');
  await expect(page.locator('#replyEffect')).toContainText('answers 1 request');
});

test('a different claimant cannot be answered via the Reply link', async ({page,board}) => {
  await ready(page,board);
  await board.a.post({as:'alex',thread:board.other,kind:'ack',body:'Taking this.',instance:'alex-elsewhere'});
  await refresh(page);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  await page.getByRole('button',{name:/Reply to builder on p-/}).click();
  await expect(page.locator('#replyEffect')).toContainText('only be answered by their owner');
  await expect(page.locator('#replyEffect')).not.toContainText('answers 1 request');
});

test('another owner of the first request blocks ack even with a later open request', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  board.tick();
  await board.a.post({as:'alex',thread:board.other,kind:'ack',body:'I own this.',instance:'alex-elsewhere'});
  board.tick();
  await board.a.post({as:'reviewer',thread:board.other,kind:'question',body:'A second request.',waitingOn:['alex']});
  await refresh(page);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  await expect(page.locator('.thread-waits li')).toHaveCount(2);
  const effect = page.locator('#replyEffect');
  await expect(effect).toContainText('answers 1 request');
  await page.locator('#kind').selectOption('ack');
  await page.locator('#body').fill('I can take this.');
  await expect(effect).toContainText('acknowledgment would be refused');
  await expect(effect).not.toContainText('claims or keeps');
  await page.locator('#send').click();
  await expect(page.locator('#err')).toContainText('REJECTED (claimed)');
  await expect(page.locator('#body')).toHaveValue('I can take this.');
});

test('a paused composer retires the old count until refreshed and retains the draft', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  const effect = page.locator('#replyEffect');
  await expect(effect).toContainText('answers 1 request');
  await page.locator('#body').fill('Still composing');
  board.tick();
  await board.a.post({as:'reviewer',thread:board.other,kind:'question',body:'Another question.',waitingOn:['alex']});
  await page.clock.fastForward(16000);
  await expect(effect).toContainText('Wait status is uncertain');
  await expect(effect).not.toContainText('answers 1 request');
  await refresh(page);
  await expect(effect).toContainText('answers 2 requests');
  await expect(page.locator('#body')).toHaveValue('Still composing');
  await page.locator('[data-disclosure="reply-options"] summary').click();
  await page.locator('#re').fill('p-unknown');
  await expect(effect).toContainText('Post ID not found');
  await expect(effect).not.toContainText('Linked to');
});

test('exact IDs find the right request without searching bodies or dropping drafts', async ({ page, board }) => {
  await pauseBoardClock(page);
  await page.setViewportSize({width:320,height:480});
  await ready(page,board);
  const post = board.a.thread(board.other).posts[0].id;
  const search = page.locator('#search');
  const result = page.locator('#threads button');
  await page.locator('#body').fill('Unsent main draft');
  await search.fill('Synthetic fixture question');
  await expect(result).toHaveCount(0);
  await search.fill(board.idle);
  await expect(result).toHaveCount(0);
  const quiet = page.locator('#showidle');
  const headerHeight = await page.locator('#freshness').evaluate(el => el.offsetHeight);
  await quiet.check();
  await expect(quiet).toBeChecked();
  expect(await page.locator('#freshness').evaluate(el => el.offsetHeight)).toBe(headerHeight);
  await expect(result).toHaveAttribute('data-t',board.idle);
  await page.locator('#proj').selectOption('example/widget-demo');
  await search.fill(post);
  await expect(result).toHaveCount(0);
  await page.locator('#proj').selectOption('all');
  await search.fill('  ' + post.toUpperCase() + '  ');
  await expect(result).toHaveCount(1);
  await expect(result).toContainText(post);
  await expect(page.locator('#body')).toHaveValue('Unsent main draft');
  await result.focus();
  await page.keyboard.press('Enter');
  const article = page.locator('#post-' + post);
  await expect(article).toBeFocused();
  await expect(article).toBeInViewport();
  await expect(page.locator('#body')).toHaveValue('');
  await page.locator('[data-back-results]').click();
  await search.fill(board.main);
  await result.click();
  await expect(page.locator('#body')).toHaveValue('Unsent main draft');
  expect(new URL(page.url()).hash).toBe('');
});

test('exact IDs win within filters and partial IDs or title mentions still find threads', async ({page,board}) => {
  await pauseBoardClock(page);
  const post = board.a.thread(board.other).posts[0].id;
  board.tick();
  const {thread} = await board.a.open({as:'builder',project:'example/widget-demo',kind:'question',
    title:'Related ' + board.other + ' and ' + post,body:'Review the other request.'});
  await page.goto(board.url);
  await expect(page.locator('#newBtn')).toBeEnabled();
  const search = page.locator('#search');
  const results = page.locator('#threads button');
  for (const id of [board.other,post]) {
    await page.locator('#proj').selectOption('all');
    await search.fill(id);
    await expect(results).toHaveAttribute('data-t',board.other);
    for (const length of [8,9]) {
      await search.fill(id.slice(0,length));
      await expect(results).toHaveCount(2);
      await expect(page.locator('#threads [data-match]')).toHaveCount(0);
    }
    await page.locator('#proj').selectOption('example/widget-demo');
    await search.fill(id);
    await expect(results).toHaveAttribute('data-t',thread);
    await expect(results).not.toHaveAttribute('data-match',id);
  }
});

test('local thread link opens outside filters without taking over the source draft', async ({page, board, context}) => {
  await ready(page,board);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  await page.locator('#body').fill('Keep this in the first tab');
  await page.locator('#proj').selectOption('example/widget-demo');
  const link = page.getByRole('link',{name:'Open local thread ' + board.other + ' in a new tab'});
  await expect(link).toHaveAttribute('href','/#thread=' + board.other);
  const [tab] = await Promise.all([context.waitForEvent('page'),link.click()]);
  try {
    await expect(tab.locator('#conversationStart')).toHaveText('Other project decision');
    await expect(tab.locator('#results')).toContainText('selected thread outside filters');
    await expect(tab.locator('#body')).toHaveValue('');
    await tab.reload();
    await expect(tab.locator('#conversationStart')).toHaveText('Other project decision');
    await tab.locator('#threads [data-t="'+board.main+'"]').click();
    await refresh(tab);
    await expect(tab.locator('#conversationStart')).toHaveText('Display name decision');
    expect(new URL(tab.url()).hash).toBe('');
  } finally { await tab.close(); }
  await expect(page.locator('#body')).toHaveValue('Keep this in the first tab');
});

test('missing and invalid links never select the first conversation or offer its composer', async ({page, board}) => {
  for (const id of ['t-0000000000000000','%ZZ','body']) {
    await page.goto('about:blank');
    await page.goto(board.url + '/#thread=' + id);
    await expect(page.locator('#view')).toContainText('Linked thread not found');
    await expect(page.locator('#send')).toHaveCount(0);
    await page.locator('#threads [data-t="'+board.main+'"]').click();
    await expect(page.locator('#conversationStart')).toHaveText('Display name decision');
  }
});

test('thread link survives initial read failure and respects a read-only placeholder', async ({page,board}) => {
  await maskThread(page,board.other);
  await page.route('**/api/state', route => route.fulfill({status:503,body:'Synthetic outage'}), {times:1});
  await page.goto(board.url + '/#thread=' + board.other);
  await expect(page.locator('#freshness')).toContainText('Board not loaded');
  await refresh(page);
  await expect(page.locator('#conversationStart')).toContainText('Thread unavailable');
  await expect(page.locator('#conversationStart')).toContainText(board.other);
  await expect(page.locator('#send')).toHaveCount(0);
  await page.unroute('**/api/state');
  await refresh(page);
  await expect(page.locator('#conversationStart')).toHaveText('Other project decision');
  await page.locator('#body').fill('Keep this draft');
  await page.evaluate(id => { location.hash = 'thread=' + id; }, board.main);
  await refresh(page);
  await expect(page.locator('#conversationStart')).toHaveText('Other project decision');
  await expect(page.locator('#body')).toHaveValue('Keep this draft');
});

test('loading, failure, retry; project/search scope and idle visibility', async ({ page, board }) => {
  let release; const gate = new Promise(r => release = r);
  await page.route('**/api/state', async route => { await gate; await route.fulfill({ status: 503, body: 'Synthetic outage' }); });
  await page.goto(board.url);
  await expect(page.locator('#meta')).toContainText('Loading');
  await expect(page.locator('#newBtn')).toBeDisabled();
  release();
  await expect(page.locator('#freshness')).toContainText('Board not loaded');
  await page.unroute('**/api/state'); await refresh(page);
  await expect(page.locator('#newBtn')).toBeEnabled();
  await page.locator('#proj').selectOption('example/widget-demo');
  await page.locator('#search').fill('no matching title');
  await expect(page.locator('#threads')).toContainText('No matching threads');
  await expect(page.locator('#attention')).toContainText('example/other');
  await expect(page.locator('#waiting')).toContainText('reviewer');
  await expect(page.locator('#conversationStart')).toHaveText('Display name decision');
  await page.locator('#search').fill('');
  await page.locator('#showidle').check();
  await expect(page.locator('#threads')).toContainText('Quiet archive');
});

test('keyboard jump/back, polling focus and draft ownership', async ({ page, board }) => {
  await page.clock.install();
  await ready(page, board);
  await page.locator('#jumpConversation').focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#conversationStart')).toBeFocused();
  const polled=page.waitForResponse(r=>r.url().endsWith('/api/state'));
  await page.clock.fastForward(4000);
  await polled;
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
  await expect(page.locator('#conversationStart')).toBeFocused();
  await page.locator('[data-back-results]').focus(); await page.keyboard.press('Enter');
  await expect(page.locator('#results')).toBeFocused();
  await page.locator('#body').fill('Keep this draft');
  await page.locator('#body').evaluate(el => el.setSelectionRange(4, 8));
  await page.clock.fastForward(4000);
  await expect(page.locator('#body')).toHaveValue('Keep this draft');
  await expect(page.locator('#body')).toBeFocused();
  expect(await page.locator('#body').evaluate(el => [el.selectionStart, el.selectionEnd])).toEqual([4,8]);
  await expect(page.locator('#freshness')).toContainText('paused');
  await refresh(page);
  await expect(page.locator('#refreshBtn')).toBeFocused();
  await page.locator('#threads [data-t="' + board.other + '"]').click();
  await page.locator('#body').fill('Other draft');
  await page.locator('#threads [data-t="' + board.main + '"]').click();
  await expect(page.locator('#body')).toHaveValue('Keep this draft');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Post sent');
  await expect(page.locator('.body').filter({ hasText: 'Keep this draft' })).toHaveCount(1);
  await expect(page.locator('#body')).toHaveValue('');
});

for(const width of [320,1280]) test('keyboard jump and results targets are unobscured at '+width,async({page,board})=>{
  await page.setViewportSize({width,height:900});
  await ready(page,board);
  await fs.mkdir(curated,{recursive:true});
  for(const [action,target] of [['jumpConversation','conversationStart'],['back','results']]) {
    const link=action==='back'?page.locator('[data-back-results]'):page.locator('#'+action);
    await link.focus();await page.keyboard.press('Enter');
    await expect(page.locator('#'+target)).toBeFocused();
    const geometry=await page.locator('#'+target).evaluate(el=>{
      const r=el.getBoundingClientRect(),header=document.querySelector('header').getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;
      const inside=x>=0&&x<innerWidth&&y>=0&&y<innerHeight;
      const hit=inside?document.elementFromPoint(x,y):null;
      const rect=value=>({left:value.left,top:value.top,right:value.right,bottom:value.bottom,
        width:value.width,height:value.height});
      return {target:el.id,viewport:{width:innerWidth,height:innerHeight},rect:rect(r),header:rect(header),
        sample:{x,y},insideViewport:inside,unobscured:!!hit&&(hit===el||el.contains(hit)),
        hit:hit?{tag:hit.tagName,id:hit.id||null}:null};
    });
    const name='keyboard-target-'+width+'-'+target;
    await fs.writeFile(path.join(curated,name+'.json'),
      JSON.stringify({sourceSHA:process.env.VIEWER_SOURCE_SHA,...geometry},null,2));
    await page.screenshot({path:path.join(curated,name+'.png')});
    expect.soft(geometry.insideViewport,'Focused target center must be inside the viewport').toBe(true);
    expect.soft(geometry.unobscured,'Focused target must remain unobscured').toBe(true);
  }
});

for (const width of [900, 1280]) test('board status and linked posts clear the toolbar at ' + width, async ({page, board}) => {
  await page.setViewportSize({width, height:420});
  await pauseBoardClock(page);
  await ready(page, board);
  // Follow an actual wait link. Native fragment jumps bypass revealFocused().
  const link = page.locator('.thread-waits a').first();
  const target = await link.getAttribute('href');
  expect(target).toMatch(/^#post-p-/);
  await link.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => new URL(page.url()).hash).toBe(target);
  await expect(page.locator(target + ' .h')).toBeInViewport({ratio:1});
  const post = await page.locator(target + ' .h').boundingBox();
  const toolbar = await page.locator('header').boundingBox();
  expect(post.y).toBeGreaterThanOrEqual(toolbar.y + toolbar.height);

  await page.locator('#newBtn').click();
  await expect(page.locator('#conversationStart')).toBeFocused();
  await recover(page);
  await expect(page.locator('#draftExport')).toBeFocused();
  // Scroll back to the actual board status, as a user checking the refresh time would.
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.locator('#meta').evaluate(el => el.scrollIntoView({block:'start'}));
  const header = await page.locator('header').boundingBox();
  for (const id of ['meta', 'freshness']) {
    await expect(page.locator('#' + id)).toBeInViewport();
    const status = await page.locator('#' + id).boundingBox();
    expect(status.y, id).toBeGreaterThanOrEqual(header.y + header.height);
  }
});

// Model one changed API field per case. The signed, successful continuation
// path below exercises a real board. Here the message must stay readable.
for (const reason of ['different project','missing','malformed ID','later post','wrong kind',
  'unverified target','unverified opening post','unverified thread','unscoped','self','unavailable']) {
  test('handoff reference stays plain text for ' + reason, async ({page,board}) => {
    await pauseBoardClock(page);
    const id = reason === 'self' ? board.main : board.other;
    const reference = reason === 'malformed ID' ? id + '" data-extra="unexpected' : id;
    const body = 'Continues ' + reference + '\n\nSynthetic handoff';
    await page.route('**/api/state', async route => {
      const response = await route.fetch(), state = await response.json();
      const t = state.threads.find(t=>t.id===board.main);
      const target = state.threads.find(t=>t.id===board.other);
      if (reason !== 'different project') target.project = t.project;
      const p = {...t.posts[0],kind:'handoff',body};
      if (reason === 'later post') t.posts.push({...p,id:'p-000000000000'});
      else t.posts[0] = p;
      if (reason === 'wrong kind') p.kind = 'status';
      if (reason === 'unverified target') target.verified = false;
      if (reason === 'unverified opening post') p.verified = false;
      if (reason === 'unverified thread') t.verified = false;
      if (reason === 'unscoped') target.project = t.project = 'unscoped';
      if (reason === 'unavailable') target.status = 'unreadable';
      if (reason === 'missing') state.threads = state.threads.filter(x=>x!==target);
      await route.fulfill({response,json:state});
    });
    await ready(page,board);
    const article = page.locator('.post').filter({hasText:'Synthetic handoff'});
    await expect(article.locator('.body')).toHaveText(body);
    await expect(article.locator('a[href^="/#thread="], [data-extra]')).toHaveCount(0);
  });
}

async function cappedBoard(page,board) {
  await pauseBoardClock(page);
  const config = board.a.config();
  board.a.store.saveConfig({...config,limits:{...config.limits,threadPostCap:2}});
  board.tick();
  await board.a.post({as:'reviewer',thread:board.main,kind:'ack',body:'I will review'});
  const source = board.a.threadWithVerification(board.main);
  expect(source.autoLocked).toBe(true);
  expect(source.waits[0].state).toBe('claimed');
  await ready(page,board);
  return source;
}

test('a capped handoff signs only the new message and local reference, leaving the source untouched', async ({page,board,context}) => {
  await page.setViewportSize({width:320,height:640});
  const source = await cappedBoard(page,board);
  const writes = [];
  page.on('request', r => { if (r.method() === 'POST') writes.push(new URL(r.url()).pathname); });
  await page.locator('#body').fill('Keep this source draft');
  await page.locator('#proj').selectOption('example/other');
  await page.locator('#continueThread').click();
  await expect(page.locator('#handoffInfo')).toContainText('Continues ' + board.main);
  await expect(page.locator('#project')).toHaveValue('example/widget-demo');
  await expect(page.locator('#project')).toHaveJSProperty('readOnly',true);
  await expect(page.locator('#kind')).toHaveValue('handoff');
  await expect(page.locator('#wo')).toHaveValue('');
  await expect(page.locator('#title')).toHaveValue('');
  await expect(page.locator('#body')).toHaveValue('');
  await page.locator('#title').fill('Next decision');
  await page.locator('#body').fill('Review this new question.');
  await refresh(page);
  await expect(page.locator('#kind')).toBeDisabled();
  await expect(page.locator('#body')).toHaveValue('Review this new question.');
  await expect(await recover(page)).toHaveValue(/Keep this source draft/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  expect(writes).toEqual([]);
  board.tick();
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Board refreshed.');
  expect(writes).toEqual(['/api/open']);
  await expect(page.locator('#conversationStart')).toHaveText('Next decision');
  const link = page.getByRole('link',{name:'Open referenced thread ' + board.main + ' in a new tab'});
  await expect(link).toHaveAttribute('href','/#thread=' + board.main);
  const [tab] = await Promise.all([context.waitForEvent('page'),link.click()]);
  try { await expect(tab.locator('#conversationStart')).toHaveText(source.title); }
  finally { await tab.close(); }
  const current = board.a.threadWithVerification(board.main);
  expect(current.autoLocked).toBe(true);
  expect(current.posts).toEqual(source.posts);
  expect(current.waits).toEqual(source.waits);
  const next = board.a.threadsWithVerification().find(t=>t.title === 'Next decision');
  expect(next.verified).toBe(true);
  expect(next.project).toBe(source.project);
  expect(next.posts).toMatchObject([{kind:'handoff',author:'alex',body:'Continues ' + board.main + '\n\nReview this new question.'}]);
  expect(next.waits).toEqual([]);
});

test('a capped handoff cannot overwrite another new draft or escape a manual lock', async ({page,board}) => {
  await cappedBoard(page,board);
  const writes = [];
  page.on('request', r => { if (r.method() === 'POST') writes.push(r.url()); });
  await page.locator('#newBtn').click();
  await page.locator('#title').fill('Existing new thread');
  await page.locator('#threads [data-t="'+board.main+'"]').click();
  await page.locator('#continueThread').click();
  await expect(page.locator('#actionResult')).toContainText('existing new thread');
  await page.locator('#newBtn').click();
  await expect(page.locator('#title')).toHaveValue('Existing new thread');
  await page.locator('#cancel').click();
  await page.locator('#continueThread').click();
  await page.locator('#title').fill('Proposed follow-up');
  await page.locator('#body').fill('Still unsent');
  board.tick();
  await board.a.lock({as:'alex',thread:board.main,reason:'Wait for a decision'});
  await page.locator('#send').click();
  await expect(page.locator('#err')).toContainText('Nothing sent');
  await expect(page.locator('#body')).toHaveValue('Still unsent');
  await page.locator('#cancel').click();
  await expect(page.locator('#view')).toContainText('Wait for a decision');
  await expect(page.locator('#continueThread')).toHaveCount(0);
  await page.locator('#newBtn').click();
  await expect(page.locator('#handoffInfo')).toHaveCount(0);
  await expect(page.locator('#kind')).toBeEnabled();
  expect(writes).toEqual([]);
});

test('a delayed handoff check cannot replace a different draft or send after a failed read', async ({page,board}) => {
  await cappedBoard(page,board);
  await page.locator('#continueThread').click();
  await page.locator('#title').fill('Check the source');
  await page.locator('#body').fill('Keep the draft');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let writes = 0;
  page.on('request', r => { if (r.method() === 'POST') writes++; });
  await page.route('**/api/state', async route => {
    await gate;
    await route.fulfill({status:503,body:'Synthetic failure'});
  }, {times:1});
  const checking = page.waitForRequest('**/api/state');
  await page.locator('#send').click();
  await checking;
  try {
    await expect(page.locator('#cancel')).toBeDisabled();
    await page.locator('#threads [data-t="'+board.other+'"]').click();
    await page.locator('#body').fill('Separate reply');
  } finally { release(); }
  await expect(page.locator('#sendResult')).toContainText('Nothing sent');
  await expect(page.locator('#body')).toHaveValue('Separate reply');
  await page.locator('#newBtn').click();
  await expect(page.locator('#body')).toHaveValue('Keep the draft');
  await expect(page.locator('#cancel')).toBeEnabled();
  expect(writes).toBe(0);
});

test('an uncertain handoff stays held through navigation and cannot be opened twice', async ({page,board}) => {
  await cappedBoard(page,board);
  let attempts = 0;
  await page.route('**/api/open', route => { attempts++; return route.abort(); });
  await page.locator('#continueThread').click();
  await page.locator('#title').fill('Uncertain proposal');
  await page.locator('#body').fill('Check before retry');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Send unconfirmed');
  await page.locator('#threads [data-t="'+board.main+'"]').click();
  await page.locator('#continueThread').click();
  await page.locator('#newBtn').click();
  await expect(page.locator('#send')).toHaveAttribute('aria-disabled','true');
  await expect(page.locator('#body')).toHaveValue('Check before retry');
  await expect(page.locator('#handoffInfo')).toContainText(board.main);
  await page.locator('#send').press('Enter');
  expect(attempts).toBe(1);
});

test('single new draft; canonical create survives unrelated activity and navigation', async ({ page, board }) => {
  await ready(page, board);
  await page.locator('#newBtn').click();
  await page.locator('#title').fill('Canonical created title');
  await page.locator('#body').fill('Create only once');
  await page.locator('#project').fill('example/widget-demo');
  await page.locator('#newBtn').click();
  await expect(page.locator('#title')).toHaveValue('Canonical created title');
  let release; const gate = new Promise(r => release = r);
  await page.route('**/api/open', async route => { await gate; await route.continue(); });
  await page.locator('#send').click();
  await expect(page.locator('#send')).toBeDisabled();
  await page.locator('#threads [data-t="' + board.other + '"]').click();
  await page.locator('#body').fill('Independent draft');
  await page.route('**/api/state', async route => {
    board.tick();
    await board.a.post({ as:'reviewer', thread:board.main, kind:'ack', body:'Later unrelated activity' });
    await route.continue();
    await page.unroute('**/api/state');
  }, { times:1 });
  release();
  await expect(page.locator('#createdTarget')).toBeVisible();
  await expect(page.locator('#body')).toHaveValue('Independent draft');
  await page.locator('#createdTarget').click();
  await expect(page.locator('#conversationStart')).toHaveText('Canonical created title');
  expect(board.a.threads().filter(t => t.title === 'Canonical created title')).toHaveLength(1);
});

test('send announces one settled outcome in a persistent status and keeps keyboard focus', async ({ page, board }) => {
  await page.clock.install();
  await ready(page, board);
  const status = page.locator('#sendResult');
  const send = page.locator('#send');
  await expect(status).toHaveAttribute('role', 'status');
  await expect(status).toHaveAttribute('aria-atomic', 'true');
  await expect(status).toHaveCSS('display', 'block');
  await expect(page.locator('#freshness')).not.toHaveAttribute('role', 'status');
  await status.evaluate(el => {
    globalThis.sendStatusNode = el;
    globalThis.sendStatusUpdates = [];
    new MutationObserver(() => {
      if (el.textContent) globalThis.sendStatusUpdates.push(el.textContent);
    }).observe(el, { childList:true, characterData:true, subtree:true });
  });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let writes = 0;
  await page.route('**/api/post', async route => { writes++; await gate; await route.continue(); });
  await page.locator('#body').fill('Fictional keyboard reply');
  await send.focus();
  await send.evaluate(el => { globalThis.originalSend = el; });
  await page.keyboard.press('Enter');
  await expect(send).toBeDisabled();
  await expect(send).toBeFocused();
  await page.keyboard.press('Enter');
  release();
  await expect(status).toHaveText('Post sent to ' + board.main + '. Board refreshed.');
  await expect(send).toBeFocused();
  expect(await send.evaluate(el => el === globalThis.originalSend)).toBe(true);
  await expect(page.locator('#body')).toHaveValue('');
  expect(writes).toBe(1);
  const observed = await status.evaluate(el => ({ same:el === globalThis.sendStatusNode, updates:globalThis.sendStatusUpdates }));
  expect(observed).toEqual({ same:true, updates:['Post sent to ' + board.main + '. Board refreshed.'] });
});

test('rejection, uncertain delivery and plaintext stale nonce preserve manual recovery', async ({ page, board }) => {
  await ready(page, board);
  await page.locator('#kind').selectOption('objection');
  await page.locator('#body').fill('Missing referenced post');
  await page.locator('#send').click();
  await expect(page.locator('#err')).toContainText('REJECTED');
  await expect(page.locator('#body')).toHaveValue('Missing referenced post');
  await page.locator('#kind').selectOption('answer');
  await page.route('**/api/post', async route => {
    await route.fetch(); await route.fulfill({ status: 200, body: 'Unreadable synthetic response' });
  });
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('unconfirmed');
  expect(board.a.thread(board.main).posts.filter(p => p.body === 'Missing referenced post')).toHaveLength(1);
  await page.unroute('**/api/post');
  await refresh(page); // A successful deliberate check releases the uncertain-send hold.
  await board.restart();
  await page.locator('#body').fill('Stale page draft');
  await page.locator('#send').click();
  await expect(page.locator('#err')).toContainText('HTTP 403');
  await expect(page.locator('#err')).toContainText('manual-copy');
  await expect(await recover(page)).toHaveValue(/Stale page draft/);
});

test('canonical returned create ID wins newer activity and excluded filters',async({page,board})=>{
  await ready(page,board);
  await page.locator('#proj').selectOption('example/other');
  await page.locator('#newBtn').click();
  await page.locator('#title').fill('Canonical automatic selection');
  await page.locator('#project').fill('example/widget-demo');
  await page.locator('#body').fill('Synthetic canonical create');
  await page.route('**/api/state',async route=>{
    board.tick();
    await board.a.post({as:'reviewer',thread:board.main,kind:'ack',body:'Newer competing activity'});
    await route.continue();
  },{times:1});
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Board refreshed');
  await expect(page.locator('#conversationStart')).toHaveText('Canonical automatic selection');
  await expect(page.locator('#results')).toContainText('outside filters');
  const created=board.a.threads().find(t=>t.title==='Canonical automatic selection');
  await expect(page.locator('#createdTarget')).toContainText(created.id);
  expect(board.a.thread(board.main).lastActivity > created.lastActivity).toBe(true);
});

test('pending A refusal preserves B edits and prevents duplicate A send',async({page,board})=>{
  await ready(page,board);
  await page.locator('#body').fill('A rejected draft');
  let release;const gate=new Promise(r=>release=r);let requests=0;
  await page.route('**/api/post',async route=>{
    requests++;await gate;await route.fulfill({status:422,contentType:'application/json',
      body:JSON.stringify({rejected:true,code:'synthetic',message:'Synthetic rejection'})});
  });
  await page.locator('#send').click();
  await expect(page.locator('#send')).toBeDisabled();
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  await page.locator('#body').fill('B edit during A refusal');
  release();
  await expect(page.locator('#sendResult')).toContainText('Send refused');
  await expect(page.locator('#body')).toHaveValue('B edit during A refusal');
  expect(requests).toBe(1);
  await page.locator('#threads [data-t="'+board.main+'"]').click();
  await expect(page.locator('#body')).toHaveValue('A rejected draft');
  await expect(page.locator('#err')).toContainText('REJECTED');
  await expect(page.locator('#send')).toBeEnabled();
});

for(const creating of [false,true]) test('uncertain '+(creating?'open':'post')+' stays held through polling until manual check',async({page,board})=>{
  await page.clock.install();await ready(page,board);
  if(creating) {
    await page.locator('#newBtn').click();
    await page.locator('#title').fill('Uncertain create');
  }
  await page.locator('#body').fill('Synthetic uncertain write');
  const endpoint=creating?'**/api/open':'**/api/post';let writes=0;
  await page.route(endpoint,async route=>{
    writes++;await route.fetch();await route.fulfill({status:200,body:'Unreadable accepted response'});
  });
  const send = page.locator('#send');
  await send.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#sendResult')).toContainText('unconfirmed');
  await expect(send).toBeDisabled();
  await expect(send).toBeFocused();
  await expect(send).toHaveAttribute('aria-describedby', 'err');
  await page.keyboard.press('Enter');
  await page.locator('#jumpConversation').focus();
  await page.clock.fastForward(8000);
  await expect(page.locator('#send')).toBeDisabled();expect(writes).toBe(1);
  await page.unroute(endpoint);await refresh(page);
  await expect(send).toBeEnabled();
  await expect(send).not.toHaveAttribute('aria-describedby', 'err');
});

test('cancel discards unsent new draft and untouched project follows filter; browsing exports no draft',async({page,board})=>{
  await ready(page,board);
  await page.locator('#threads [data-t="'+board.other+'"]').click();
  await page.locator('#threads [data-t="'+board.main+'"]').click();
  await expect(await recover(page)).toHaveValue('No in-memory unsent drafts.');
  await page.locator('#newBtn').click();
  await page.locator('#proj').selectOption('example/other');
  await expect(page.locator('#project')).toHaveValue('example/other');
  await page.locator('#body').fill('Cancel this synthetic draft');
  await page.locator('#title').fill('Cancel title');
  await page.locator('#cancel').click();await page.locator('#newBtn').click();
  await expect(page.locator('#body')).toHaveValue('');
  await expect(page.locator('#title')).toHaveValue('');
});

for(const operation of ['post','open','action']) test('older manual snapshot cannot release newer uncertain '+operation,async({page,board})=>{
  await page.clock.install();
  await ready(page,board);
  if(operation==='open') {
    await page.locator('#newBtn').click();
    await page.locator('#title').fill('New uncertainty after old read');
  }
  if(operation!=='action') await page.locator('#body').fill('Synthetic uncertainty after snapshot');
  let releaseRead, snapshotCaptured;
  const snapshotReady=new Promise(r=>snapshotCaptured=r);
  const held=new Promise(r=>releaseRead=r);
  let firstCaptured=false;
  await page.route('**/api/state',async route=>{
    if(firstCaptured) { await route.continue(); return; }
    firstCaptured=true;
    // Capture the actual backend's OLD board before the later write commits.
    const oldResponse=await route.fetch();
    const oldBody=await oldResponse.body();
    snapshotCaptured();
    await held;
    await route.fulfill({response:oldResponse,body:oldBody});
  });
  const endpoint='**/api/'+(operation==='action'?'action':operation);
  let committed=0;
  await page.route(endpoint,async route=>{
    const response=await route.fetch();
    expect(response.ok()).toBe(true);
    committed++;
    await route.fulfill({status:200,body:'Unreadable accepted response after old snapshot'});
  });
  // Register every persistent handler before holding a request. Changing routing
  // configuration while a route is held can auto-handle that request.
  await page.locator('#refreshBtn').click();
  await snapshotReady;
  if(operation==='action') {
    await openThreadActions(page);
    page.once('dialog',d=>d.accept('Synthetic lock after old snapshot'));
    await page.locator('[data-act=lock]').click();
    await expect(page.locator('#actionResult')).toContainText('delivery unconfirmed');
  } else {
    await page.locator('#send').click();
    await expect(page.locator('#sendResult')).toContainText('unconfirmed');
  }
  expect(committed).toBe(1);
  releaseRead();
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
  const heldControl=operation==='action'?page.locator('[data-act=lock]'):page.locator('#send');
  await expect(heldControl).toBeDisabled();
  // A later deliberate read sees the committed write and may release its hold.
  await refresh(page);
  if(operation==='action') await expect(page.locator('[data-act=unlock]')).toBeEnabled();
  else await expect(page.locator('#send')).toBeEnabled();
  expect(committed).toBe(1);
});

test('explicit project survives matching filter, later filter, navigation and refresh',async({page,board})=>{
  await ready(page,board);
  await page.locator('#proj').selectOption('example/other'); // A
  await page.locator('#newBtn').click();
  await expect(page.locator('#project')).toHaveValue('example/other');
  await page.locator('#project').fill('example/widget-demo'); // authored B
  await page.locator('#proj').selectOption('example/widget-demo'); // filter B
  await expect(page.locator('#project')).toHaveValue('example/widget-demo');
  await page.locator('#proj').selectOption('all'); // C; default project would be global
  await expect(page.locator('#project')).toHaveValue('example/widget-demo');
  await refresh(page);
  await expect(page.locator('#project')).toHaveValue('example/widget-demo');
  await page.locator('#threads [data-t="'+board.main+'"]').click();
  await page.locator('#newBtn').click();
  await expect(page.locator('#project')).toHaveValue('example/widget-demo');
});

test('recovery includes authored project-only draft but excludes untouched defaults',async({page,board})=>{
  await ready(page,board);
  await page.locator('#newBtn').click();
  await expect(await recover(page)).toHaveValue('No in-memory unsent drafts.');
  await page.locator('#project').fill('global');
  await page.locator('#project').fill('example/other');
  await page.locator('#threads [data-t="'+board.main+'"]').click();
  const output=await recover(page);
  const drafts=JSON.parse(await output.inputValue());
  const authored=drafts.find(d=>d.composer==='new');
  expect(authored.project).toBe('example/other');
  expect(authored.title||'').toBe('');
  expect(authored.body||'').toBe('');
});

test('closed and expired draft recovery', async ({ page, board }) => {
  await ready(page, board);
  await page.locator('#body').fill('Closed unsent draft');
  board.tick(); await board.a.close({ as: 'alex', thread: board.main, body: 'Synthetic closure' });
  await refresh(page);
  await expect(page.locator('#view')).toContainText('Closed thread');
  await refresh(page);
  await page.locator('#threads [data-t="' + board.other + '"]').click();
  await page.locator('#threads [data-t="' + board.main + '"]').click();
  await refresh(page);
  await expect(await recover(page)).toHaveValue(/Closed unsent draft/);
  await page.locator('#threads [data-t="' + board.other + '"]').click();
  await page.locator('#body').fill('Expired unsent draft');
  board.tick(100 * 86400000); await board.a.gcAsync();
  await refresh(page);
  await expect(await recover(page)).toHaveValue(/Expired unsent draft/);
});

test('action pending, refusal, accepted read failure; cleanup cancel and confirm', async ({ page, board }) => {
  await ready(page, board);
  await openThreadActions(page);
  let release; const gate = new Promise(r => release = r);
  await page.route('**/api/action', async route => { await gate; await route.fulfill({ status: 422,
    contentType: 'application/json', body: JSON.stringify({ rejected: true, code: 'synthetic', message: 'Synthetic refusal' }) }); });
  page.once('dialog', d => d.accept('Synthetic reason'));
  await page.locator('[data-act=lock]').click();
  await expect(page.locator('[data-act=lock]')).toBeDisabled();
  release(); await expect(page.locator('#actionResult')).toContainText('refused');
  await expect(page.locator('[data-act=lock]')).toBeEnabled();
  await page.unroute('**/api/action');
  await page.route('**/api/state', route => route.fulfill({ status: 503, body: 'Synthetic read failure' }));
  await openThreadActions(page);
  page.once('dialog', d => d.accept('Synthetic reason'));
  await page.locator('[data-act=lock]').click();
  await expect(page.locator('#actionResult')).toContainText('this action succeeded');
  expect(board.a.thread(board.main).locked).toBe(true);
  await expect(page.locator('[data-act=lock]')).toBeDisabled();
  await page.unroute('**/api/state'); await refresh(page);
  await page.getByText('Maintenance', { exact: true }).click();
  await expect(page.locator('#gcBtn')).toHaveText('Archive expired threads…');
  await expect(page.locator('details.maintenance:has(#gcBtn) p').first()).toContainText('moves expired threads to the archive');
  const before = board.a.store.threadIds().length;
  let asked = '';
  page.once('dialog', d => { asked = d.message(); d.dismiss(); }); await page.locator('#gcBtn').click();
  expect(asked).toContain('Archive all expired threads across all projects');
  expect(asked).toContain('permanently delete archived threads older than 30 days');
  expect(asked).toContain('Project and search filters do not limit cleanup');
  expect(board.a.store.threadIds().length).toBe(before);
  // expired threads are archived, not deleted; nothing is past retention yet
  board.tick(100 * 86400000);
  page.once('dialog', d => d.accept()); await page.locator('#gcBtn').click();
  const result = page.locator('#actionResult');
  await expect(result).toHaveAttribute('role', 'status');
  await expect(result).toHaveAttribute('aria-atomic', 'true');
  await expect(result).toContainText('confirmed');
  const archived = board.a.store.archiveIds().length;
  expect(archived).toBeGreaterThan(0);
  expect(board.a.store.threadIds().length).toBe(before - archived);
  await expect(result).toContainText(`Archived ${archived} expired thread(s)`);
  await expect(result).toContainText('Permanently deleted 0 archived thread(s) past the 30-day retention.');
  await expect(result).not.toContainText('Deferred');
  // past retention: the archived threads are permanently deleted, and the result says so
  board.tick(31 * 86400000);
  page.once('dialog', d => d.accept()); await page.locator('#gcBtn').click();
  await expect(result).toContainText(`Archived 0 expired thread(s). Permanently deleted ${archived} archived thread(s) past the 30-day retention`);
  expect(board.a.store.archiveIds().length).toBe(0);
});

async function captureAccessibility(page, width, state) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  const results = await new AxeBuilder({ page }).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze();
  await fs.mkdir(curated, { recursive: true });
  await fs.writeFile(path.join(curated, 'axe-' + width + '-' + state + '.json'),
    JSON.stringify({ sourceSHA:process.env.VIEWER_SOURCE_SHA, state, width, overflow, violations: results.violations, incomplete: results.incomplete }, null, 2));
  await page.screenshot({ path: path.join(curated, 'viewer-' + width + '-' + state + '.png'), fullPage: true });
  return { overflow, results };
}

for (const width of [320, 1280]) test('keyboard handoff draft and cancellation at ' + width, async ({ page, board }) => {
  await page.setViewportSize({ width, height: 900 });
  await cappedBoard(page,board);
  const start = page.locator('#continueThread');
  await start.focus();
  await page.keyboard.press('Enter');
  const heading = page.locator('#conversationStart');
  await expect(heading).toBeFocused();
  await expect(heading).toHaveAccessibleDescription(new RegExp('Continues ' + board.main));
  await page.keyboard.press('Tab');
  await expect(page.locator('#title')).toBeFocused();
  // cappedBoard pauses polling for keyboard assertions. Axe needs browser timers.
  await page.clock.resume();
  const { overflow, results } = await captureAccessibility(page, width, 'handoff');
  expect(results.violations).toEqual([]);
  expect(overflow).toBe(false);
  await page.locator('#cancel').focus();
  await page.keyboard.press('Enter');
  await expect(start).toBeFocused();
  await expect(start).toBeInViewport();
  await expect(heading).not.toHaveAttribute('aria-describedby','handoffInfo');
  expect(board.a.threadWithVerification(board.main).waits[0].state).toBe('claimed');
});

for (const width of [320, 768, 1280]) test('accessibility and overflow at ' + width, async ({ page, board }) => {
  await page.setViewportSize({ width, height: 900 }); await ready(page, board);
  const states = ['conversation', 'close-review', 'new-draft', 'recovery'];
  const violations = [];
  const overflows = [];
  for (const state of states) {
    if (state === 'close-review') {
      await openThreadActions(page);
      await page.locator('[data-act=close]').click();
      await expect(page.locator('#reviewTitle')).toBeFocused();
      await expect(page.locator('details.actions-menu')).toHaveJSProperty('open', false);
    }
    if (state === 'new-draft') {
      await page.locator('#reviewCancel').click();
      await page.locator('#newBtn').click();
    }
    if (state === 'recovery') await recover(page);
    const { overflow, results } = await captureAccessibility(page, width, state);
    overflows.push({ state, overflow });
    violations.push(...results.violations.map(v => ({ state, ...v })));
    if (state === 'close-review') {
      const obscuredSignatures = results.incomplete.filter(rule => rule.id === 'color-contrast')
        .flatMap(rule => rule.nodes).filter(node => node.target.some(selector => String(selector).includes('.sig')));
      expect.soft(obscuredSignatures, 'Signature contrast must be measurable during review').toEqual([]);
    }
    const obscuredStatus = results.incomplete
      .filter(rule => rule.id === 'color-contrast')
      .flatMap(rule => rule.nodes)
      .filter(node => node.target.some(selector => selector === '#meta' || selector === '#freshness'));
    expect.soft(obscuredStatus, state + ': status contrast must be measurable').toEqual([]);
  }
  expect(violations, 'Exact violations retained; this is not a compliance claim').toEqual([]);
  expect(overflows.filter(v=>v.overflow)).toEqual([]);
});

test('created target synchronously removes unrelated composer during delayed refresh', async ({ page, board }) => {
  await ready(page, board);
  await page.locator('#newBtn').click();
  await page.locator('#title').fill('Created target');
  await page.locator('#body').fill('Synthetic creation');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Board refreshed');
  await page.locator('#threads [data-t="' + board.other + '"]').click();
  await page.locator('#body').fill('Unrelated draft before created jump');
  let release; const gate=new Promise(r=>release=r);
  await page.route('**/api/state',async route=>{await gate;await route.continue();},{times:1});
  await page.locator('#createdTarget').click();
  await expect(page.locator('#conversationStart')).toHaveText('Created target');
  await expect(page.locator('#body')).toHaveValue('');
  await page.locator('#body').fill('Created draft while refresh pending');
  await page.locator('#threads [data-t="' + board.other + '"]').click();
  await expect(page.locator('#body')).toHaveValue('Unrelated draft before created jump');
  release();
  await expect(page.locator('#conversationStart')).toHaveText('Other project decision');
  await page.locator('#threads [data-t]').filter({hasText:'Created target'}).click();
  await expect(page.locator('#body')).toHaveValue('Created draft while refresh pending');
});

test('stale age and paused versus automatic refresh', async ({ page, board }) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await page.locator('#body').focus();
  await page.clock.fastForward(32000);
  await expect(page.locator('#freshness')).toContainText('32s ago');
  await expect(page.locator('#freshness')).toContainText('paused');
  await page.route('**/api/state',route=>route.fulfill({status:503,body:'Synthetic outage'}));
  await page.locator('#jumpConversation').focus();
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/state') && r.status() === 503),
    page.clock.fastForward(4000),
  ]);
  await expect(page.locator('#freshness')).toContainText('Showing stale board');
  await expect(page.locator('#freshness')).not.toContainText('paused');
  await page.unroute('**/api/state');
  await Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/state') && r.ok()),
    page.clock.fastForward(4000),
  ]);
  await expect(page.locator('#freshness')).not.toContainText('Showing stale board');
});

test('uncertain action keeps keyboard focus through polling and requires an explicit check', async ({ page,board })=>{
  await pauseBoardClock(page);
  await ready(page,board);
  await openThreadActions(page);
  const lock = page.locator('[data-act=lock]');
  const unlock = page.locator('[data-act=unlock]');
  const poll = () => Promise.all([
    page.waitForResponse(r => r.url().endsWith('/api/state') && r.ok()),
    page.clock.fastForward(4000),
  ]);
  let writes=0, prompts=0, release;
  const responseGate = new Promise(resolve => release = resolve);
  await page.route('**/api/action',async route=>{
    writes++;
    await route.fetch();
    await responseGate;
    await route.fulfill({status:200,body:'Unreadable accepted response'});
  });
  page.on('dialog',async dialog=>{
    if (++prompts === 1) await dialog.accept('Synthetic lock');
    else await dialog.dismiss();
  });
  await lock.focus();
  try {
    await page.keyboard.press('Enter');
    await expect(lock).toHaveAttribute('aria-busy','true');
    await expect(lock).toBeFocused();
    await page.keyboard.press('Enter');
    expect(prompts).toBe(1);
  } finally {
    release();
  }
  await expect(page.locator('#actionResult')).toContainText('delivery unconfirmed');
  await expect(lock).toBeDisabled();
  await expect(lock).toBeFocused();
  expect(writes).toBe(1); expect(board.a.thread(board.main).locked).toBe(true);

  await poll();
  await expect(unlock).toBeFocused();
  expect(await unlock.evaluate(el => el.matches(':focus-visible'))).toBe(true);
  await expect(unlock).toBeEnabled();
  await expect(page.locator('#actionResult')).toContainText('delivery unconfirmed');

  // An external change returns the original action. Its hold must survive the timer.
  await board.a.unlock({as:'alex',thread:board.main,reason:'Synthetic external unlock'});
  await poll();
  await expect(lock).toBeFocused();
  await expect(lock).toBeDisabled();
  await page.keyboard.press('Enter');
  expect(prompts).toBe(1);
  expect(writes).toBe(1);
  await refresh(page);
  await expect(lock).toBeEnabled();
  expect(writes).toBe(1);
});

for(const colorScheme of ['light','dark']) test('keyboard traversal and long-content reflow '+colorScheme,async({page,board})=>{
  // A background render replaces controls and invalidates the tab stop snapshot.
  await pauseBoardClock(page);
  await page.emulateMedia({colorScheme});
  board.tick();
  await board.a.post({as:'reviewer',thread:board.main,kind:'answer',
    body:'Long synthetic content '+('identifier'.repeat(40))});
  await ready(page,board);
  for(const disclosureState of ['collapsed','expanded']) {
    if(disclosureState==='expanded') {
      // Exercise disclosure controls through their real keyboard interactions,
      // then include their now-visible children in a separate complete cycle.
      const recovery=page.getByText('Recover unsent drafts before reloading',{exact:true});
      await recovery.focus();await page.keyboard.press('Enter');
      await page.locator('#exportDrafts').focus();await page.keyboard.press('Enter');
      const maintenance=page.getByText('Maintenance',{exact:true});
      await maintenance.focus();await page.keyboard.press('Enter');
      for (const key of ['waits', 'actions', 'signatures', 'reply-options']) {
        const disclosure = page.locator('details[data-disclosure="' + key + '"]');
        const summary = disclosure.locator('summary').first();
        await summary.focus(); await page.keyboard.press('Enter');
        await expect(disclosure).toHaveJSProperty('open', true);
      }
      await expect(page.locator('#draftExport')).toBeVisible();
      await expect(page.locator('#gcBtn')).toBeVisible();
    }
  const intended=await page.evaluate(()=>{
    document.querySelectorAll('[data-harness-tab]').forEach(el=>delete el.dataset.harnessTab);
    const nodes=[...document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]')]
      .filter(el=>{
        if(el.tabIndex<0||el.matches(':disabled')||el.closest('[hidden]')||
          !el.getClientRects().length||getComputedStyle(el).visibility!=='visible'||
          !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) return false;
        // Closed details can report nonempty child rects. Only the disclosure's
        // own first summary remains a tab stop; nested outer disclosures count.
        for(let parent=el.parentElement;parent;parent=parent.parentElement) {
          if(parent.tagName==='DETAILS'&&!parent.open) {
            const summary=[...parent.children].find(child=>child.tagName==='SUMMARY');
            if(!summary?.contains(el)) return false;
          }
        }
        return true;
      });
    return nodes.map((el,index)=>{
      const key=String(index);el.dataset.harnessTab=key;
      return {key,tag:el.tagName,id:el.id||null};
    });
  });
  expect.soft(intended.length).toBeGreaterThan(0);
  const sequence=[];
  if(intended.length) {
    // Start just before the document boundary. Browser chrome may receive focus
    // once before Tab returns to the first document control.
    await page.locator('[data-harness-tab="'+intended.at(-1).key+'"]').focus();
    for(let i=0;i<intended.length+1;i++) {
      await page.keyboard.press('Tab');
      sequence.push(await page.evaluate(()=>{
        const el=document.activeElement;
        if(el===document.body||el===document.documentElement)
          return {boundary:true,documentFocused:document.hasFocus()};
        const css=getComputedStyle(el);
        return {key:el.dataset.harnessTab||null,tag:el.tagName,id:el.id||null,
          focusVisible:el.matches(':focus-visible'),
          visibleIndicator:(css.outlineStyle!=='none'&&parseFloat(css.outlineWidth)>0&&
            css.outlineColor!=='rgba(0, 0, 0, 0)')||css.boxShadow!=='none'};
      }));
    }
  }
  await fs.mkdir(curated,{recursive:true});
  await fs.writeFile(path.join(curated,'keyboard-'+colorScheme+'-'+disclosureState+'.json'),
    JSON.stringify({sourceSHA:process.env.VIEWER_SOURCE_SHA,colorScheme,disclosureState,intended,sequence},null,2));
  const reached=new Set(sequence.filter(x=>x.key!==undefined).map(x=>x.key));
  expect.soft(intended.filter(x=>!reached.has(x.key)),'Every visible enabled tab stop must be reachable').toEqual([]);
  expect.soft(sequence.filter(x=>x.boundary).length,'At most one normal browser boundary exit').toBeLessThanOrEqual(1);
  expect.soft(sequence.filter(x=>!x.boundary&&(!x.key||!x.focusVisible||!x.visibleIndicator)),
    'Keyboard focus requires a visible indicator on each reached control').toEqual([]);
  }
  await page.clock.resume();
  // CSS viewport reductions model the reflow width at desktop 200% and 400% zoom.
  // Actual browser zoom/AT remain separate manual checks.
  for(const width of [640,320]) {
    await page.setViewportSize({width,height:900});
    const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth);
    const result=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze();
    await fs.mkdir(curated,{recursive:true});
    await fs.writeFile(path.join(curated,'axe-'+colorScheme+'-reflow-'+width+'.json'),
      JSON.stringify({sourceSHA:process.env.VIEWER_SOURCE_SHA,colorScheme,width,overflow,violations:result.violations,incomplete:result.incomplete},null,2));
    await page.screenshot({path:path.join(curated,'reflow-'+colorScheme+'-'+width+'.png'),fullPage:true});
    expect.soft(result.violations).toEqual([]);
    expect.soft(overflow).toBe(false);
  }
});

test('walkthrough preview serves the synthetic board and deletes it on Ctrl+C', async ({ page }) => {
  const { spawn } = await import('node:child_process');
  const os = await import('node:os');
  const script = fileURLToPath(new URL('./preview.mjs', import.meta.url));
  // A test-owned temp root: the preview's board is created inside it, and only it is removed.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iac-preview-test-'));
  const child = spawn(process.execPath, [script, '18411'], {
    env: { PATH: process.env.PATH, TMPDIR: root, TMP: root, TEMP: root }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(r => child.on('exit', (code, signal) => r({ code, signal })));
  const within = (ms, p) => Promise.race([p, new Promise(r => setTimeout(() => r('timeout'), ms))]);
  let out = '';
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('preview did not start')), 15000);
      child.stdout.on('data', d => { out += d; if (out.includes('SYNTHETIC PREVIEW')) { clearTimeout(timer); resolve(); } });
      child.stderr.on('data', d => { out += d; });
      child.on('exit', () => { clearTimeout(timer); reject(new Error('preview exited early')); });
    });
    const home = out.match(/^inter-agent-comms viewer: [^\r\n]*; store ([^\r\n]+)\)\r?$/m)?.[1];
    expect(typeof home).toBe('string');
    expect(path.relative(root, home).startsWith('iac-synthetic-')).toBe(true);
    await fs.access(home);
    const state = await (await fetch('http://127.0.0.1:18411/api/state')).json();
    expect(state.human).toBe('alex');
    await page.goto('http://127.0.0.1:18411/');
    await expect(page.locator('#conversationStart')).toHaveText('Display name decision');
    child.kill('SIGINT');
    expect(await within(10000, exited)).toEqual({ code: 0, signal: null });
    expect(await fs.readdir(root)).toEqual([]);
  } finally {
    // Reap only this tracked child, within a bounded deadline, then remove only the owned root.
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGINT');
      if (await within(5000, exited) === 'timeout') {
        child.kill('SIGKILL');
        if (await within(2000, exited) === 'timeout') {
          throw new Error('preview termination unconfirmed; preserving owned temporary root');
        }
      }
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('a wait on an agent in a locked thread says why no answer can come there', async ({ page, board }) => {
  await ready(page, board);
  await expect(page.locator('.owes-line')).not.toContainText('locked');
  await board.a.lock({ as: 'alex', thread: board.main, reason: 'pause' });
  await refresh(page);
  await expect(page.locator('.owes-line')).toContainText('The thread is locked: unlock it, or look for the answer in a new thread.');
  await page.locator('#waiting summary').click();
  const row = page.locator('#waiting .wait', { has: page.locator('[data-t="' + board.main + '"]') }).filter({ hasText: 'Next action: reviewer' });
  await expect(row).toContainText('thread locked: unlock it, or look for the answer in a new thread');
  await expect(page.locator('#waiting .wait').filter({ hasText: 'Next action: You (alex)' }).first()).not.toContainText('thread locked');
});

test('reply controls and next action stay visible in a very narrow short viewport', async ({ page, board }) => {
  // Reflow regression only. The operator still checks actual browser zoom.
  await page.setViewportSize({ width: 240, height: 180 });
  await ready(page, board);
  await expect(page.locator('.owes-line')).toContainText('Next action: reviewer · Requested by: builder');
  await expect(page.locator('.compose')).toHaveCSS('padding-inline-start', '14px');
  await expect(page.locator('.compose')).toHaveCSS('padding-inline-end', '14px');
  await expect(page.locator('#threads [aria-current="true"] .owes').first()).toContainText('Next action:', { timeout: 5000 });
  await expect(page.locator('#attention .attention-card').first()).toContainText('Next action: You (alex)');
  await expect(page.locator('.actions-menu summary')).toBeVisible();
  await page.locator('.actions-menu summary').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.actions-menu')).toHaveJSProperty('open', true);
  for (const selector of ['#body', '#kind', '#wo', '#send']) {
    const control = page.locator(selector);
    await control.focus();
    await expect(control).toBeFocused();
    await expect(control).toBeInViewport({ ratio: 0.3 });
  }
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
  expect(overflow).toBe(false);
});

test('waits in this thread show each request and its state now', async ({ page, board }) => {
  await ready(page, board);
  const waits = page.locator('.thread-waits');
  await expect(waits.locator('h2')).toHaveText('Waits in this thread · 1');
  await expect(waits.locator('li')).toContainText('Open Next action: reviewer · Requested by: builder');
  await expect(waits.locator('li')).toContainText('unclaimed');
  board.tick();
  await board.a.post({ as: 'reviewer', thread: board.main, kind: 'ack', body: 'Taking this.' });
  await refresh(page);
  await expect(waits.locator('li')).toContainText('Claimed Next action: reviewer · Requested by: builder');
  await expect(waits.locator('li')).toContainText('not answered yet');
  board.tick();
  await board.a.post({ as: 'reviewer', thread: board.main, kind: 'answer', body: 'Use the preferred name field.' });
  await refresh(page);
  await expect(waits.locator('li')).toContainText('Answered · Requested from: reviewer · Requested by: builder');
  const results = await new AxeBuilder({ page }).include('.thread-waits').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(results.violations).toEqual([]);
});

test('manual refresh failure has a dedicated live status; a timer failure stays quiet', async ({ page, board }) => {
  await page.clock.install();
  await ready(page, board);
  const status = page.locator('#refreshResult');
  await expect(status).toHaveAttribute('role', 'status');
  await page.route('**/api/state', route => route.fulfill({ status:503, body:'Synthetic refresh failure' }));
  await page.clock.fastForward(4500);
  await expect(page.locator('#meta')).toHaveText('Refresh failed; showing last loaded board.');
  await expect(page.locator('#meta')).not.toHaveAttribute('role', 'status');
  await expect(status).toBeEmpty();
  await page.locator('#refreshBtn').click();
  await expect(status).toHaveText('Refresh failed; showing last loaded board.');
  await page.unroute('**/api/state');
  await refresh(page);
  await expect(status).toBeEmpty();
});

test('identity labels: the human is not flagged; agents say how they were identified', async ({ page, board }) => {
  await ready(page, board);
  const opener = page.locator('.post').first();
  await expect(opener.locator('.idlabel')).toHaveText('self-declared');
  board.tick();
  await board.a.post({ as: 'alex', thread: board.main, kind: 'answer', body: 'Human reply.' });
  await refresh(page);
  const human = page.locator('.post').filter({ hasText: 'Human reply.' });
  await expect(human.locator('.idlabel')).toHaveText('human');
  await expect(human.locator('.id-self')).toHaveCount(0);
  const rendered = await page.evaluate(() => [
    identityBadges({ author: 'builder', idSource: 'harness', instance: 'builder-sess-1/agent-9' }, { project: 'example/widget-demo' }),
    identityBadges({ author: 'builder', idSource: 'harness', instance: 'builder-sess-1' }, { project: 'example/widget-demo' }),
    identityBadges({ author: 'builder', idSource: 'launcher', instance: 'builder@example/widget-demo' }, { project: 'example/widget-demo' }),
    identityBadges({ author: 'builder', idSource: 'self', instance: 'builder-<b>x</b>' }, { project: 'example/widget-demo' }),
  ]);
  expect(rendered[0]).toContain('harness-attested');
  expect(rendered[0]).toContain('subagent agent-9 of session sess-1');
  expect(rendered[1]).toContain('session sess-1');
  expect(rendered[2]).toContain('launcher');
  expect(rendered[2]).not.toContain('<code');
  expect(rendered[3]).toContain('self-declared');
  expect(rendered[3]).toContain('&lt;b&gt;');
  expect(rendered[3]).not.toContain('session');
  const results = await new AxeBuilder({ page }).include('.post').withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(results.violations).toEqual([]);
});

test('narrow screens collapse the thread list after picking a thread; desktop never does', async ({ page, board }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 375, height: 740 });
  await ready(page, board);
  const list = page.locator('#threads'), toggle = page.locator('#listToggle');
  await expect(list).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await list.locator('[data-t]').first().click();
  await expect(list).toBeHidden();
  await expect(toggle).toHaveText('Show thread list');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#conversationStart')).toBeVisible();
  const polled = page.waitForResponse(r => r.url().endsWith('/api/state'));
  await page.clock.fastForward(4000); await polled;
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
  await expect(list).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#conversationStart')).toBeFocused();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(list).toBeVisible();
  await expect(toggle).toBeHidden();
  await page.setViewportSize({ width: 375, height: 740 });
  await expect(list).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(list).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await list.locator('[data-t]').first().click();
  await expect(list).toBeHidden();
  await page.locator('[data-back-results]').first().click();
  await expect(list).toBeVisible();
  await expect(page.locator('#results')).toBeFocused();
  const narrow = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']).analyze();
  expect(narrow.violations).toEqual([]);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(toggle).toBeHidden();
  await list.locator('[data-t]').first().click();
  await expect(list).toBeVisible();
});

test('signature explanation keeps disclosure and keyboard focus through refresh', async ({ page, board }) => {
  await page.clock.install();
  await ready(page, board);
  const signatures = page.locator('details[data-disclosure="signatures"]');
  const summary = signatures.locator('summary').first();
  await expect(signatures).toHaveJSProperty('open', false);
  await summary.focus(); await page.keyboard.press('Enter');
  await expect(signatures).toHaveJSProperty('open', true);
  const polled = page.waitForResponse(r => r.url().endsWith('/api/state'));
  await page.clock.fastForward(4000); await polled;
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
  await expect(signatures).toHaveJSProperty('open', true);
  await expect(summary).toBeFocused();
  const headerRefresh = page.locator('header #refreshBtn');
  await expect(headerRefresh).toHaveAccessibleName(/refresh/i);
  await expect(headerRefresh).toBeVisible();
  await refresh(page);
  await expect(signatures).toHaveJSProperty('open', true);
  await expect(headerRefresh).toBeFocused();
  await expect(page.locator('#kind')).toHaveAccessibleName(/message type|post kind/i);
});

test('close names the target and consequence, cancels by keyboard and preserves an unsent reply', async ({page,board}) => {
  await ready(page,board);
  const writes = [];
  page.on('request', r => { if (r.url().endsWith('/api/action')) writes.push(r.postDataJSON()); });
  await page.locator('#body').fill('Unsent reply survives close');
  await openThreadActions(page);
  const close = page.locator('[data-act=close]');
  await close.click();
  await expect(page.locator('#reviewTitle')).toBeFocused();
  await expect(page.locator('#reviewScope')).toContainText('example/widget-demo');
  await expect(page.locator('#reviewScope')).toContainText(board.main);
  await expect(page.locator('#reviewEffect')).toContainText('All outstanding waits will be withdrawn (1 currently listed)');
  await page.keyboard.press('Escape');
  await expect(page.locator('details.actions-menu summary')).toBeFocused();
  await expect(page.locator('#body')).toHaveValue('Unsent reply survives close');
  await openThreadActions(page);
  await close.click();
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#reviewText')).toBeFocused();
  expect(writes).toEqual([]);
  await page.locator('#reviewText').fill('Synthetic decision');
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#actionResult')).toContainText('Board refreshed.');
  expect(writes).toEqual([{action:'close',thread:board.main,body:'Synthetic decision'}]);
  await expect(page.locator('#conversationStart')).toBeFocused();
  await expect(page.locator('#send')).toHaveCount(0);
  await expect(await recover(page)).toHaveValue(/Unsent reply survives close/);
});

test('resolution names the selected thread even outside the project filter', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await page.locator('#proj').selectOption('example/other');
  await page.locator('#kind').selectOption('resolution');
  const send = page.locator('#send');
  await expect(send).toHaveAccessibleName('Send and close');
  await expect(send).toHaveAccessibleDescription(/closes this thread and clears outstanding waits/);
  const effect = page.locator('#replyEffect');
  await expect(effect).toContainText('example/widget-demo · ' + board.main + ' · Display name decision');
  await expect(effect).toContainText('Outstanding waits at last refresh: 1');
  await page.locator('#body').fill('Pending decision.');
  await page.clock.fastForward(16000);
  await expect(effect).toContainText('Wait status is uncertain');
  await expect(effect).not.toContainText('Outstanding waits at last refresh');
  await refreshSignals(page);
  await expect(effect).toContainText('Outstanding waits at last refresh: 1');
  await page.locator('#kind').selectOption('answer');
  await expect(send).toHaveAccessibleName('Send');
  await expect(effect).not.toContainText('closes this thread');
  expect(board.a.thread(board.main).closed).toBe(false);
});

test('a plain post invalidates a close review without changing the wait', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await openThreadActions(page);
  await page.locator('[data-act=close]').click();
  await page.locator('#reviewText').fill('Keep my decision');
  const before = board.a.threadWithVerification(board.main);
  board.tick();
  await board.a.post({as:'alex',thread:board.main,kind:'status',body:'More context from a bystander.'});
  expect(board.a.threadWithVerification(board.main).waits).toEqual(before.waits);
  const writes = [];
  page.on('request', r => { if (r.method() === 'POST') writes.push(r.url()); });
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#reviewWarning')).toContainText('Nothing sent');
  await expect(page.locator('#reviewText')).toHaveValue('Keep my decision');
  expect(writes).toEqual([]);
});

test('Clear selects one recipient when a single post asks two people', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  board.tick();
  const {thread,post} = await board.a.open({as:'builder',project:'example/other',kind:'question',
    title:'Two recipients',body:'Please both review.',waitingOn:['reviewer','alex']});
  await refreshSignals(page);
  await page.locator('details[data-disclosure="waits"] summary').click();
  await page.locator('[data-unwait][data-post="'+post+'"][data-on="alex"]').click();
  await expect(page.locator('#reviewEffect')).toContainText('from builder to alex on ' + post);
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#actionResult')).toContainText('confirmed.');
  const result = board.a.threadWithVerification(thread);
  expect(result.verified).toBe(true);
  expect(result.waits).toHaveLength(2);
  expect(result.waits).toContainEqual(expect.objectContaining({post,on:'alex',state:'cleared'}));
  expect(result.waits).toContainEqual(expect.objectContaining({post,on:'reviewer',state:'open'}));
});

for (const change of ['verification', 'damage']) test('close detects changed ' + change + ' with identical post and wait IDs', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await openThreadActions(page);
  await page.locator('[data-act=close]').click();
  await page.locator('#reviewText').fill('Review before closing');
  await page.route('**/api/state', async route => {
    const response = await route.fetch(), state = await response.json();
    const t = state.threads.find(t => t.id === board.main);
    if (change === 'verification') t.verified = false;
    else t.damagedLines = [{line:3,reason:'invalid-json'}];
    await route.fulfill({response,json:state});
  }, {times:1});
  let writes = 0;
  page.on('request', r => { if (r.method() === 'POST') writes++; });
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#reviewWarning')).toContainText('Nothing sent');
  await expect(page.locator('#reviewText')).toHaveValue('Review before closing');
  await expect(page.locator('#reviewCommit')).toBeDisabled();
  expect(writes).toBe(0);
});

test('a new claim or failed read blocks close without sending or discarding the resolution', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  let writes = 0;
  page.on('request', r => { if (r.url().endsWith('/api/action')) writes++; });
  for (const changed of [false,true]) {
    await openThreadActions(page);
    await page.locator('[data-act=close]').click();
    await page.locator('#reviewText').fill('Pending review');
    if (changed) {
      board.tick();
      await board.a.post({thread:board.main,as:'reviewer',kind:'ack',body:'Claim before confirmation'});
    } else {
      await page.route('**/api/state', route => route.fulfill({status:503,body:'Unavailable'}), {times:1});
    }
    await page.locator('#reviewCommit').click();
    await expect(page.locator('#reviewWarning')).toContainText('Nothing sent');
    await expect(page.locator('#reviewText')).toHaveValue('Pending review');
    await expect(page.locator('#reviewCommit')).toBeDisabled();
    await page.locator('#reviewCancel').click();
  }
  expect(writes).toBe(0);
});

for (const status of [400,422,503]) test('unconfirmed or refused close keeps a copyable note at HTTP ' + status, async ({page,board}) => {
  await ready(page,board);
  let writes = 0;
  await page.route('**/api/action', route => {
    writes++;
    return route.fulfill({status,contentType:'application/json',body:'{"error":"Synthetic failure"}'});
  });
  await openThreadActions(page);
  await page.locator('[data-act=close]').click();
  await page.locator('#reviewText').fill('Preserve this resolution');
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#reviewWarning')).toContainText(status === 503 ? 'No confirmation. Copy your note' : 'Action refused. Copy your note');
  await expect(page.locator('#actionResult')).toContainText(status === 503 ? 'delivery unconfirmed' : 'refused');
  await expect(page.locator('#reviewText')).toHaveValue('Preserve this resolution');
  await expect(page.locator('#reviewCommit')).toBeDisabled();
  await page.locator('#reviewCancel').click();
  await expect(page.locator('[data-act=close]')).toHaveAttribute('aria-disabled', String(status === 503));
  expect(writes).toBe(1);
});

test('cancelling during the confirmation read prevents a late write', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  await openThreadActions(page);
  await page.locator('[data-act=close]').click();
  await page.locator('#reviewText').fill('Do not send');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let writes = 0;
  page.on('request', r => { if (r.url().endsWith('/api/action')) writes++; });
  await page.route('**/api/state', async route => { await gate; await route.continue(); }, {times:1});
  const pending = page.waitForRequest('**/api/state');
  await page.locator('#reviewCommit').click();
  await pending;
  try { await page.locator('#reviewCancel').click(); }
  finally { release(); }
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
  await expect(page.locator('#reviewAction')).toBeHidden();
  await expect(page.locator('#send')).toBeVisible();
  expect(writes).toBe(0);
});

test('fresh wait disclosure and quiet default preserve a visible cross-project clear', async ({ page, board }) => {
  await page.clock.install();
  await ready(page, board);
  const allWaits = page.locator('details[data-disclosure="waits"]');
  const summary = allWaits.locator('summary').first();
  await expect(page.locator('#showidle')).not.toBeChecked();
  await expect(page.locator('#threads [data-t="' + board.idle + '"]')).toHaveCount(0);
  await expect(allWaits).toHaveJSProperty('open', false);
  await expect(summary).toBeVisible();
  const clear = page.locator('[data-unwait][data-thread="' + board.other + '"][data-on="alex"]');
  await expect(clear).toBeHidden();
  await page.locator('#proj').selectOption('example/widget-demo');
  await page.locator('#search').fill('no matching synthetic title');
  await expect(page.locator('#threads [data-t]')).toHaveCount(0);
  await expect(page.locator('#attention [data-t="' + board.other + '"]')).toBeVisible();
  await summary.focus(); await page.keyboard.press('Enter');
  await expect(clear).toBeVisible();
  const polled = page.waitForResponse(r => r.url().endsWith('/api/state'));
  await page.clock.fastForward(4000); await polled;
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
  await expect(allWaits).toHaveJSProperty('open', true);
  await expect(summary).toBeFocused();
  await refresh(page);
  await expect(allWaits).toHaveJSProperty('open', true);
  await expect(clear).toBeVisible();
  await expect(clear).toHaveAccessibleName(/^Clear wait: Next action: You \(alex\) · Requested by: builder · on p-[0-9a-f]+$/);
  const post = await clear.getAttribute('data-post');
  expect(post).toBeTruthy();
  await clear.click();
  await expect(page.locator('#reviewScope')).toContainText('example/other');
  await expect(page.locator('#reviewScope')).toContainText(board.other);
  await expect(page.locator('#reviewEffect')).toContainText('from builder to alex on ' + post);
  await page.locator('#reviewText').fill('Synthetic cross-project request is no longer needed.');
  await refresh(page);
  await expect(page.locator('#reviewText')).toHaveValue('Synthetic cross-project request is no longer needed.');
  await page.locator('#reviewCommit').click();
  await expect(page.locator('#actionResult')).toContainText('Clear wait ' + board.other + '/' + post + ' on alex: confirmed.');
  await expect(clear).toHaveCount(0);
  await expect(page.locator('#attention [data-t="' + board.other + '"]')).toHaveCount(0);
  const response = await page.request.get(board.url + '/api/state');
  expect(response.ok()).toBe(true);
  const state = await response.json();
  expect(state.waiting.some(w => w.thread === board.other && w.post === post && w.on === 'alex')).toBe(false);
  await expect(page.locator('#conversationStart')).toHaveText('Display name decision');
  await expect(page.locator('#search')).toHaveValue('no matching synthetic title');
});

// Permission and OS notifications are mocked; board requests use the fixture server.
async function mockNotifications(page, permission = 'default', outcome = 'granted', enabled = false) {
  await page.addInitScript(({permission, outcome, enabled}) => {
    window.notificationProbe = {requests:0, shown:[]};
    class SyntheticNotification {
      static permission = permission;
      static async requestPermission() { window.notificationProbe.requests++; this.permission = outcome; return outcome; }
      constructor(title, options) { window.notificationProbe.shown.push({title, ...options}); window.notificationProbe.last = this; }
    }
    Object.defineProperty(window, 'Notification', {value:SyntheticNotification, configurable:true});
    if (enabled && !sessionStorage.getItem('iac.notifications.seeded')) {
      localStorage.setItem('iac.notifications.enabled', '1');
      sessionStorage.setItem('iac.notifications.seeded', '1');
    }
  }, {permission,outcome,enabled});
}
async function notificationSettings(page) {
  await page.getByText('Browser notifications', {exact:true}).click();
}
async function addAttentionWait(board) {
  board.tick();
  await board.a.open({as:'reviewer',project:'example/widget-demo',kind:'question',title:'Notification test wait',body:'Synthetic notification body',waitingOn:['alex']});
}

// Browser notifications are mocked. Requests and signatures come from the
// isolated fixture server, with explicit response overrides for read failures.
async function refreshSignals(page) {
  await refresh(page);
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
}
const agentSignal = {
  title: 'iac',
  body: 'A new agent request needs attention. Open the local viewer.',
  tag: 'iac-agent-request'
};
let sequence = 0;
async function syntheticRequest(board) {
  board.tick();
  const instance = 'builder-' + ++sequence;
  const request = await board.a.open({as:'builder',instance,project:'example/other',kind:'question',
    title:'Synthetic title ' + sequence,body:'Synthetic request',waitingOn:['reviewer']});
  return {...request,instance};
}
async function signals(page) {
  return page.evaluate(() => window.notificationProbe.shown);
}
// Manual fixture brief, not a client hook. Two registered agents use the real
// signed board while the human viewer observes without answering on their behalf.
test('first wait: find the exact post, claim, verify a linked answer, then close', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  const project = 'example/other';
  board.tick();
  const {thread,post} = await board.a.open({as:'builder',project,kind:'question',
    title:'Review the name field',body:'Which name field should we use?',waitingOn:['reviewer']});
  expect(brief(board.a,'reviewer',{project})).toContain('builder ' + thread);
  expect(board.a.waitingBoard({on:'reviewer',project})).toContainEqual(expect.objectContaining({thread,post}));
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);

  await page.locator('#search').fill(post);
  const result = page.locator('#threads button');
  await expect(result).toHaveAttribute('data-t',thread);
  await result.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#post-' + post)).toBeFocused();
  const row = page.locator('.thread-waits li');
  await expect(row).toHaveClass(/is-open/);

  board.tick();
  const ack = await board.a.post({as:'reviewer',thread,kind:'ack',body:'Checking the field.'});
  await refreshSignals(page);
  await expect(row).toHaveClass(/is-claimed/);
  await expect(row).toContainText('not answered yet');
  board.tick();
  const answer = await board.a.post({as:'reviewer',thread,kind:'answer',re:post,body:'Use the preferred name.'});
  await refreshSignals(page);
  await expect(row).toHaveClass(/is-answered/);
  await expect(row.locator('a[href="#post-' + answer.post + '"]')).toHaveText(answer.post);
  const before = board.a.threadWithVerification(thread);
  expect(before.waits).toMatchObject([{post,on:'reviewer',state:'answered',claimPost:ack.post,answerPost:answer.post}]);
  expect(before.posts.find(p=>p.id===answer.post)).toMatchObject({author:'reviewer',re:post,verified:true});
  expect(before.verified).toBe(true);

  board.tick();
  await board.a.close({as:'builder',thread,body:'Preferred name accepted.'});
  await refreshSignals(page);
  await expect(row).toHaveClass(/is-answered/);
  expect(board.a.threadWithVerification(thread)).toMatchObject({closed:true,verified:true,waits:before.waits});
  expect(await signals(page)).toEqual([agentSignal]);
});

async function prepareSyntheticTab(page, board, installClock = true) {
  // The Playwright clock is shared by all pages in the browser context.
  if (installClock) await pauseBoardClock(page);
  await mockNotifications(page,'granted','granted',true);
  await ready(page,board);
  await notificationSettings(page);
}
registerAgentPilotIntervals({ test, expect, curated, ready, refreshSignals, notificationSettings });

async function optIntoAgentSignals(page) {
  await expect(page.locator('#notifyAgents')).not.toBeChecked();
  await page.locator('#notifyAgents').check();
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','baseline');
  await refreshSignals(page);
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','listening');
  expect(await signals(page)).toEqual([]);
}
test('agent signals require their own opt-in, suppress backlog and aggregate across filters', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await syntheticRequest(board);
  await refreshSignals(page);
  await optIntoAgentSignals(page);
  await page.locator('#proj').selectOption('example/widget-demo');
  await syntheticRequest(board);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);
  await refreshSignals(page);
  await page.locator('#search').fill('no results');
  expect(await signals(page)).toEqual([agentSignal]);
  expect(await page.evaluate(()=>window.notificationProbe.requests)).toBe(0);
  await addAttentionWait(board);
  await refreshSignals(page);
  await expect.poll(()=>page.evaluate(()=>window.notificationProbe.shown.length)).toBe(2);
  expect((await signals(page))[1].title).toBe('iac: a wait needs attention');
});
test('a server restart and toggling the master switch both start silently', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  await page.route('**/api/state', async route => {
    const response = await route.fetch(), state = await response.json();
    state.server.startedAt = '2020-01-01T00:00:00.000Z';
    await route.fulfill({response,json:state});
  });
  await syntheticRequest(board);
  await refreshSignals(page);
  expect(await signals(page)).toEqual([]);
  await page.locator('#notifyEnabled').uncheck();
  await expect(page.locator('#notifyAgents')).toBeDisabled();
  await expect(page.locator('#notifyAgents')).toBeChecked();
  await expect(page.locator('#agentNotifyStatus')).toContainText('Selected but inactive.');
  await syntheticRequest(board);
  await page.locator('#notifyEnabled').check();
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','baseline');
  await refreshSignals(page);
  expect(await signals(page)).toEqual([]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);
});
test('answered or claimed before observation, failed reads and recovery cannot backfill', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  for (const kind of ['ack','answer']) {
    const {thread} = await syntheticRequest(board);
    board.tick();
    await board.a.post({as:'reviewer',thread,kind,body:'Synthetic response'});
  }
  await refreshSignals(page);
  expect(await signals(page)).toEqual([]);
  await page.route('**/api/state',route=>route.fulfill({status:503,body:'Synthetic outage'}));
  await refreshSignals(page);
  await expect(page.locator('#meta')).toContainText('Refresh failed');
  await syntheticRequest(board);
  await page.unroute('**/api/state');
  await refreshSignals(page);
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','listening');
  expect(await signals(page)).toEqual([]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);
});
test('reopening the last viewer keeps the preference but never replays work from its absence', async ({page,board,context}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  await page.close();
  expect(context.pages()).toHaveLength(0);
  const missed = await syntheticRequest(board);
  const reopened = await context.newPage();
  try {
    // Do not seed preferences in the replacement tab.
    await mockNotifications(reopened,'granted');
    await reopened.goto(board.url);
    await expect(reopened.locator('#newBtn')).toBeEnabled();
    await expect(reopened.locator('#conversationStart')).toContainText('Synthetic title');
    await notificationSettings(reopened);
    await expect(reopened.locator('#notifyAgents')).toBeChecked();
    await expect(reopened.locator('#threads [data-t="' + missed.thread + '"]')).toHaveCount(1);
    const status = reopened.locator('#agentNotifyStatus');
    await expect(status).toHaveAttribute('data-state',/^(baseline|listening)$/);
    await refreshSignals(reopened);
    await expect(status).toHaveAttribute('data-state','listening');
    expect(await signals(reopened)).toEqual([]);
    await syntheticRequest(board);
    await refreshSignals(reopened);
    await refreshSignals(reopened);
    expect(await signals(reopened)).toEqual([agentSignal]);
    expect(await reopened.evaluate(() => notificationProbe.requests)).toBe(0);
  } finally { await reopened.close(); }
});

test('revoking permission while listening drops leadership and restoring it baselines silently', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  const status = page.locator('#agentNotifyStatus');
  await page.evaluate(() => { Notification.permission = 'denied'; });
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect(status).toHaveAttribute('data-state','blocked');
  await expect(page.locator('#notifyAgents')).toBeDisabled();
  await expect(page.locator('#notifyAgents')).toBeChecked();
  expect(await signals(page)).toEqual([]);
  await page.evaluate(() => { Notification.permission = 'granted'; });
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect(status).toHaveAttribute('data-state','baseline');
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect(status).toHaveAttribute('data-state','listening');
  expect(await signals(page)).toEqual([]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await refreshSignals(page);
  expect(await signals(page)).toEqual([agentSignal]);
  expect(await page.evaluate(() => notificationProbe.requests)).toBe(0);
});

test('a signed withdrawal between reads never generates a handoff alert', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  const {thread,post,instance} = await syntheticRequest(board);
  board.tick();
  await board.a.clearWait({as:'builder',thread,post,on:'reviewer',instance,reason:'Synthetic withdrawal'});
  await refreshSignals(page);
  const current = board.a.threadWithVerification(thread);
  expect(current.verified).toBe(true);
  expect(current.waits).toMatchObject([{post,on:'reviewer',state:'cleared'}]);
  expect(await signals(page)).toEqual([]);
  await syntheticRequest(board);
  await refreshSignals(page);
  expect(await signals(page)).toEqual([agentSignal]);
});

test('unverified and damaged requests stay silent even after verification recovers', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  const unverified = await syntheticRequest(board);
  const damaged = await syntheticRequest(board);
  await page.route('**/api/state',async route => {
    const response = await route.fetch(), state = await response.json();
    for (const t of state.threads) {
      if (t.id === unverified.thread) t.posts[0].verified = t.verified = false;
      if (t.id === damaged.thread) t.status = 'damaged';
    }
    for (const w of state.waiting) if (w.thread === damaged.thread) w.status = 'damaged';
    await route.fulfill({response,json:state});
  });
  await refreshSignals(page);
  const summary = page.locator('#threads [data-t="'+damaged.thread+'"] .m');
  await expect(summary).toHaveText('Unavailable · ' + damaged.thread);
  expect(await signals(page)).toEqual([]);
  await page.unroute('**/api/state');
  await refreshSignals(page);
  await expect(summary).toContainText('1 post');
  expect(await signals(page)).toEqual([]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);
});
for (const mode of ['denied','no-locks']) {
  test(mode + ' never requests access or emits', async ({page:tab,board}) => {
    if (mode === 'no-locks') await tab.addInitScript(() =>
      Object.defineProperty(navigator,'locks',{value:undefined,configurable:true}));
    await pauseBoardClock(tab);
    await mockNotifications(tab,mode === 'denied' ? 'denied' : 'granted','denied',true);
    await ready(tab,board);
    await notificationSettings(tab);
    await expect(tab.locator('#notifyAgents')).toBeDisabled();
    await expect(tab.locator('#agentNotifyStatus')).toContainText(mode === 'denied' ? 'blocked' : 'cannot coordinate');
    await syntheticRequest(board);
    await refreshSignals(tab);
    expect(await tab.evaluate(()=>window.notificationProbe)).toEqual({requests:0,shown:[]});
  });
}
test('two same-origin tabs issue one signal and fail over without replay', async ({page,board,context}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  // Keep the initial owner eligible until close. A separate test exercises voluntary yield.
  await page.evaluate(()=>Object.defineProperty(document,'hidden',{value:false,configurable:true}));
  const follower = await context.newPage();
  try {
    await prepareSyntheticTab(follower,board,false);
    await expect(follower.locator('#notifyAgents')).toBeChecked();
    await expect(follower.locator('#agentNotifyStatus')).toHaveAttribute('data-state','standby');
    await expect(follower.locator('#agentNotifyStatus')).toContainText('on standby');
    await syntheticRequest(board);
    await Promise.all([refreshSignals(page),refreshSignals(follower)]);
    await expect.poll(()=>signals(page)).toEqual([agentSignal]);
    expect(await signals(follower)).toEqual([]);
    await page.close();
    await expect(follower.locator('#agentNotifyStatus')).toHaveAttribute('data-state','baseline');
    await refreshSignals(follower);
    await expect(follower.locator('#agentNotifyStatus')).toHaveAttribute('data-state','listening');
    expect(await signals(follower)).toEqual([]);
    await syntheticRequest(board);
    await refreshSignals(follower);
    await expect.poll(()=>signals(follower)).toEqual([agentSignal]);
  } finally { await follower.close(); }
});

async function agentOnly(page) {
  return (await signals(page)).filter(x => x.tag === agentSignal.tag);
}
test('do not notify the human about their own outgoing request', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  await page.locator('#body').fill('Synthetic human request');
  await page.locator('#wo').fill('builder');
  await page.locator('#send').click();
  await expect(page.locator('#sendResult')).toContainText('Post sent');
  await refreshSignals(page);
  expect(await signals(page)).toEqual([]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);
});
test('a verified agent reissue has its own request key without re-alerting on the old claim', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  const {thread,post,instance} = await syntheticRequest(board);
  board.tick();
  await board.a.post({as:'reviewer',thread,kind:'ack',body:'Synthetic acknowledgment'});
  board.tick(4 * 60 * 60 * 1000 + 60000);
  await refreshSignals(page);
  expect(await agentOnly(page)).toEqual([]);
  const result = await board.a.reissue({as:'builder',instance,thread,post,on:'reviewer'});
  expect(result.replacement).toBeTruthy();
  expect(result.replacement).not.toBe(post);
  await refreshSignals(page);
  await expect.poll(()=>agentOnly(page)).toEqual([agentSignal]);
  await refreshSignals(page);
  expect(await agentOnly(page)).toEqual([agentSignal]);
});
test('one unavailable thread does not hide unrelated handoffs or replay on recovery', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  const missing = await syntheticRequest(board);
  await page.route('**/api/state', async route => {
    const response = await route.fetch(), state = await response.json();
    const t = state.threads.find(t => t.id === missing.thread);
    Object.assign(t,{status:'unreadable',verified:false,posts:[],waits:[],title:'(unreadable thread)'});
    state.waiting = state.waiting.filter(w => w.thread !== missing.thread);
    await route.fulfill({response,json:state});
  });
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect(page.locator('#threads [data-t="'+missing.thread+'"]')).toContainText('unreadable');
  await expect.poll(()=>agentOnly(page)).toEqual([agentSignal]);
  await page.unroute('**/api/state');
  await refreshSignals(page);
  await expect(page.locator('#threads [data-t="'+missing.thread+'"]')).not.toContainText('unreadable');
  expect(await agentOnly(page)).toEqual([agentSignal]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>agentOnly(page)).toEqual([agentSignal,agentSignal]);
});
test('two boards on different ports elect independently without leaking state', async ({page,board,context}) => {
  const second = await fixture();
  const other = await context.newPage();
  try {
    expect(second.url).not.toBe(board.url);
    await prepareSyntheticTab(page,board);
    await optIntoAgentSignals(page);
    await prepareSyntheticTab(other,second,false);
    await optIntoAgentSignals(other);
    await syntheticRequest(board);
    await Promise.all([refreshSignals(page),refreshSignals(other)]);
    await expect.poll(()=>agentOnly(page)).toEqual([agentSignal]);
    expect(await agentOnly(other)).toEqual([]);
    await syntheticRequest(second);
    await Promise.all([refreshSignals(page),refreshSignals(other)]);
    await expect.poll(()=>agentOnly(other)).toEqual([agentSignal]);
    expect(await agentOnly(page)).toEqual([agentSignal]);
  } finally {
    await other.close();
    await second.close();
  }
});

async function advanceAgentPoll(page, ms) {
  const polled = page.waitForResponse(r => r.url().endsWith('/api/state'));
  await page.clock.fastForward(ms);
  await polled;
  await expect(page.locator('#freshness')).not.toContainText('Refreshing');
}
test('checkbox focus and minute-spaced background polls still deliver fresh requests', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  const box = page.locator('#notifyAgents');
  await box.check();
  await expect(box).toBeFocused();
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','baseline');
  // No manual refresh, blur or other click after opt-in.
  await advanceAgentPoll(page,4000);
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','listening');
  await syntheticRequest(board);
  await advanceAgentPoll(page,4000);
  expect(await agentOnly(page)).toEqual([agentSignal]);
  await page.evaluate(()=>Object.defineProperty(document,'hidden',{value:true,configurable:true}));
  for (let i = 0; i < 2; i++) {
    await syntheticRequest(board);
    board.tick(59000);
    await advanceAgentPoll(page,60000);
    expect(await agentOnly(page)).toHaveLength(i + 2);
  }
  await expect(box).toBeFocused();
  await syntheticRequest(board);
  await advanceAgentPoll(page,96000); // long sleep, even with a young request
  expect(await agentOnly(page)).toHaveLength(3);
  await syntheticRequest(board);
  board.tick(91000); // old request even though the browser polled promptly
  await advanceAgentPoll(page,4000);
  expect(await agentOnly(page)).toHaveLength(3);
  await syntheticRequest(board);
  await advanceAgentPoll(page,60000);
  expect(await agentOnly(page)).toHaveLength(4);
});

test('signed requests tolerate bounded clock skew without replay outside the window', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  for (const [offset,count] of [[-5000,1],[-90000,2],[90000,3],[-90001,3],[90001,3],[0,4]]) {
    const {thread} = await syntheticRequest(board);
    await page.route('**/api/state',async route => {
      const response = await route.fetch(), state = await response.json();
      const wait = state.waiting.find(w=>w.thread===thread);
      // Offset only the viewer clock. The original post and signature stay intact.
      state.now = new Date(Date.parse(wait.since) + offset).toISOString();
      await route.fulfill({response,json:state});
    });
    await refreshSignals(page);
    await page.unroute('**/api/state');
    expect(await agentOnly(page)).toHaveLength(count);
    await refreshSignals(page);
    expect(await agentOnly(page)).toHaveLength(count);
  }
});

test('separate eligibility guards reject inconsistent snapshots without replay', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  for (const mutate of [
    (s,t,w) => { w.stalled = true; },
    (s,t,w) => { delete s.registry[w.on]; },
    (s,t) => { t.closed = true; },
    (s,t) => { t.posts[0].verified = false; },
    (s,t) => { t.waits[0].state = 'claimed'; },
  ]) {
    const {thread} = await syntheticRequest(board);
    await page.route('**/api/state',async route => {
      const response = await route.fetch(), state = await response.json();
      mutate(state,state.threads.find(t=>t.id===thread),state.waiting.find(w=>w.thread===thread));
      await route.fulfill({response,json:state});
    });
    await refreshSignals(page);
    await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','listening');
    await page.unroute('**/api/state');
    await refreshSignals(page);
    expect(await agentOnly(page)).toEqual([]);
  }
  await syntheticRequest(board);
  await refreshSignals(page);
  expect(await agentOnly(page)).toEqual([agentSignal]);
});

test('the next automatic poll signals once and a long editing pause silently resets', async ({page,board}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  await page.locator('#refreshBtn').focus();
  await syntheticRequest(board);
  const polled = page.waitForResponse(r => r.url().endsWith('/api/state'));
  await page.clock.fastForward(4000);
  await polled;
  await expect.poll(()=>signals(page)).toEqual([agentSignal]);
  await page.locator('#body').fill('Keep this draft');
  await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','paused');
  await page.evaluate(() => window.notificationProbe.last.onclick());
  await expect(page.locator('#body')).toBeFocused();
  await syntheticRequest(board);
  await page.clock.fastForward(20000);
  await refreshSignals(page);
  await expect(page.locator('#body')).toHaveValue('Keep this draft');
  expect(await signals(page)).toEqual([agentSignal]);
  await syntheticRequest(board);
  await refreshSignals(page);
  await expect.poll(()=>signals(page)).toEqual([agentSignal,agentSignal]);
});

test('a visible idle tab can take over from a paused editor without replaying old work', async ({page,board,context}) => {
  await prepareSyntheticTab(page,board);
  await optIntoAgentSignals(page);
  await page.locator('#body').fill('Keep focus and draft');
  const other = await context.newPage();
  try {
    await prepareSyntheticTab(other,board,false);
    await other.bringToFront();
    await other.locator('#refreshBtn').focus();
    await other.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','standby');
    await expect(other.locator('#agentNotifyStatus')).toHaveAttribute('data-state',/baseline|listening/);
    await refreshSignals(other);
    expect(await signals(other)).toEqual([]);
    await syntheticRequest(board);
    await refreshSignals(other);
    await expect.poll(()=>signals(other)).toEqual([agentSignal]);
    await expect(page.locator('#body')).toHaveValue('Keep focus and draft');
    expect(await signals(page)).toEqual([]);
    // The original owner never polled this request. On hand-back it must
    // take a new baseline even though the browser clock has not advanced.
    await other.locator('#body').focus();
    await page.bringToFront();
    await page.locator('#refreshBtn').focus();
    await page.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#agentNotifyStatus')).toHaveAttribute('data-state','baseline');
    await expect(other.locator('#agentNotifyStatus')).toHaveAttribute('data-state','standby');
    await refreshSignals(page);
    expect(await signals(page)).toEqual([]);
    await expect(page.locator('#body')).toHaveValue('Keep focus and draft');
    await other.locator('#notifyAgents').uncheck();
    await expect(page.locator('#notifyAgents')).not.toBeChecked();
    await refreshSignals(page);
    expect(await signals(page)).toEqual([]);
  } finally { await other.close(); }
});

test('attention title counts unique human OR stalled waits across filters and clears to iac', async ({page,board}) => {
  // Declared response mutation isolates overlap/dedup and zero-count presentation.
  let empty = false;
  await page.route('**/api/state',async route => {
    const response = await route.fetch(), state = await response.json();
    const w = {...state.waiting[0],on:state.human,stalled:true};
    const stalled = { ...w, post: w.post + '-stalled', on: 'reviewer' };
    const unclaimed = { ...w, post: w.post + '-unclaimed', on: 'reviewer', stalled: false };
    state.waiting = empty ? [] : [w, { ...w }, stalled, unclaimed];
    await route.fulfill({response,json:state});
  });
  await ready(page,board); await expect(page).toHaveTitle('(2) iac');
  await page.locator('#search').fill('no results');
  await expect(page).toHaveTitle('(2) iac');
  empty = true; await refresh(page); await expect(page).toHaveTitle('iac');
});

test('notifications suppress first state, notify once for new wait, and persist opt-in', async ({page,board}) => {
  await mockNotifications(page,'granted','granted',true);
  await ready(page,board);
  expect(await page.evaluate(()=>notificationProbe)).toEqual({requests:0,shown:[]});
  await notificationSettings(page);
  await expect(page.getByLabel('Enable browser notifications')).toBeChecked();
  await expect(page.locator('#notifyStatus')).toHaveText('Browser notifications are on.');
  // Duplicate transport rows must still yield only one notification per wait.
  await page.route('**/api/state',async route => {
    const response = await route.fetch(), state = await response.json();
    state.waiting = [...state.waiting,...state.waiting];
    await route.fulfill({response,json:state});
  });
  await addAttentionWait(board); await refresh(page);
  await expect.poll(()=>page.evaluate(()=>notificationProbe.shown.length)).toBe(1);
  await refresh(page); await page.locator('#search').fill('rerender');
  expect(await page.evaluate(()=>notificationProbe.shown.length)).toBe(1);
  expect(JSON.stringify(await page.evaluate(()=>notificationProbe.shown))).not.toContain('Synthetic notification body');
  await page.reload(); await expect(page.locator('#newBtn')).toBeEnabled();
  expect(await page.evaluate(()=>notificationProbe)).toEqual({requests:0,shown:[]});
  await notificationSettings(page); await expect(page.getByLabel('Enable browser notifications')).toBeChecked();
});

test('the agent option explains a pending permission request without asking again', async ({page,board}) => {
  await mockNotifications(page);
  await ready(page,board);
  await notificationSettings(page);
  await page.evaluate(() => {
    const request = Notification.requestPermission.bind(Notification);
    Notification.requestPermission = () => new Promise(resolve => {
      window.finishPermission = () => resolve(request());
    });
  });
  await page.locator('#notifyEnabled').check();
  await expect(page.locator('#agentNotifyStatus')).toContainText('Waiting for browser permission');
  await expect(page.locator('#notifyAgents')).toBeDisabled();
  await page.evaluate(()=>window.finishPermission());
  await expect(page.locator('#notifyAgents')).toBeEnabled();
  await expect(page.locator('#notifyAgents')).not.toBeChecked();
  expect(await page.evaluate(()=>notificationProbe.requests)).toBe(1);
});

test('notification permission requires explicit opt-in and disabled waits never backlog', async ({page,board}) => {
  await mockNotifications(page);
  await ready(page,board); await notificationSettings(page);
  await expect(page.getByLabel('Enable browser notifications')).not.toBeChecked();
  expect(await page.evaluate(()=>notificationProbe.requests)).toBe(0);
  await addAttentionWait(board); await refresh(page);
  await page.getByLabel('Enable browser notifications').check();
  expect(await page.evaluate(()=>notificationProbe.requests)).toBe(1);
  await refresh(page); expect(await page.evaluate(()=>notificationProbe.shown)).toEqual([]);
  await page.getByLabel('Enable browser notifications').uncheck();
  await page.reload(); await expect(page.locator('#newBtn')).toBeEnabled();
  await notificationSettings(page); await expect(page.getByLabel('Enable browser notifications')).not.toBeChecked();
});

for (const permission of ['default','denied']) test('notification denial is explained without automatic permission requests: '+permission, async ({page,board}) => {
  await mockNotifications(page,permission,'denied');
  await ready(page,board); await notificationSettings(page);
  if (permission === 'default') await page.getByLabel('Enable browser notifications').check();
  await expect(page.locator('#notifyStatus')).toContainText('blocked');
  await addAttentionWait(board); await refresh(page);
  expect(await page.evaluate(()=>notificationProbe.shown)).toEqual([]);
  expect(await page.evaluate(()=>notificationProbe.requests)).toBe(permission === 'default' ? 1 : 0);
});

test('missing Notification API remains usable with accessible unavailable status', async ({page,board}) => {
  await page.addInitScript(()=>Object.defineProperty(window,'Notification',{value:undefined,configurable:true}));
  await ready(page,board); await notificationSettings(page);
  await expect(page.getByLabel('Enable browser notifications')).toBeDisabled();
  await expect(page.locator('#notifyStatus')).toHaveAttribute('role','status');
  await expect(page.locator('#notifyStatus')).toContainText('unavailable');
  await expect(page.locator('#agentNotifyStatus')).toContainText('unavailable');
  await refresh(page); await expect(page.locator('#newBtn')).toBeEnabled();
});

for (const width of [320,768,1280]) test('notification setting accessibility and reflow at '+width,async({page,board}) => {
  await mockNotifications(page); await page.setViewportSize({width,height:900});
  await ready(page,board); await notificationSettings(page);
  const control = page.getByLabel('Enable browser notifications');
  await control.focus(); await expect(control).toBeFocused();
  await expect(control).toHaveAttribute('aria-describedby','notifyStatus');
  await page.keyboard.press('Space'); await expect(control).toBeChecked();
  const results = await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze();
  expect(results.violations).toEqual([]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth > innerWidth)).toBe(false);
});


test('stale claims need attention but retain original owner and claimed wording', async ({ page, board }) => {
  await page.route('**/api/state', async route => {
    const response = await route.fetch();
    const state = await response.json();
    const wait = state.waiting.find(w => w.on !== state.human) || state.waiting[0];
    state.waiting = [{ ...wait, claimedBy: 'original-owner', staleClaim: true, stalled: false }];
    await route.fulfill({ response, json: state });
  });
  await ready(page, board);
  await expect(page.getByRole('region', { name: 'Stale claims', exact: true })).toContainText('stale claim, owned by original-owner');
  const waits = page.locator('#waiting details');
  if (!(await waits.evaluate(el => el.open))) await waits.locator('summary').click();
  await expect(page.locator('#waiting .wait')).toContainText('claimed by original-owner');
  await expect(page.locator('#waiting .wait')).toContainText('stale claim, owner unchanged');
  await expect(page.locator('#waiting .wait')).not.toContainText('unclaimed');
  await expect(page.locator('#waiting .wait')).not.toContainText('takeable');
});

test('viewer body isolates unmatched bidi overrides so adjacent posts stay readable and in order', async ({ page, board }) => {
  await ready(page, board);
  board.tick();
  const { thread } = await board.a.open({
    as: 'builder',
    project: 'example/widget-demo',
    title: 'Bidi isolation check',
    kind: 'question',
    body: 'lead \u202Ereversed-tail\nnext line ok',
  });
  board.tick();
  await board.a.post({
    as: 'reviewer',
    thread,
    kind: 'answer',
    body: 'alpha beta 123',
  });
  await refresh(page);
  await page.locator('#threads [data-t="' + thread + '"]').click();
  const bodies = page.locator('.post .body');
  await expect(bodies).toHaveCount(2);

  const info = await bodies.evaluateAll((els) => {
    const rectOf = (el, word) => {
      const node = el.firstChild;
      const idx = node.textContent.indexOf(word);
      if (idx < 0) throw new Error('Missing word: ' + word);
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + word.length);
      const r = range.getBoundingClientRect();
      return { left: r.left, top: r.top, bottom: r.bottom };
    };
    const b0 = els[0].getBoundingClientRect();
    const b1 = els[1].getBoundingClientRect();
    // Inline <span class="body"> lacks UA block/div isolation, so this probe depends on .body CSS isolation.
    const probe = document.createElement('div');
    const s0 = document.createElement('span');
    s0.className = 'body';
    s0.textContent = 'lead \u202Ereversed ';
    const s1 = document.createElement('span');
    s1.className = 'body';
    s1.textContent = 'alpha beta 123';
    probe.append(s0, s1);
    document.body.appendChild(probe);
    try {
      return {
        bidi: els.map((el) => getComputedStyle(el).unicodeBidi),
        text1: els[1].textContent,
        box0: { top: b0.top, bottom: b0.bottom },
        box1: { top: b1.top, bottom: b1.bottom },
        next: rectOf(els[0], 'next'),
        ok: rectOf(els[0], 'ok'),
        alpha: rectOf(els[1], 'alpha'),
        beta: rectOf(els[1], 'beta'),
        num: rectOf(els[1], '123'),
        probeBidi: [getComputedStyle(s0).unicodeBidi, getComputedStyle(s1).unicodeBidi],
        probeAlpha: rectOf(s1, 'alpha'),
        probeBeta: rectOf(s1, 'beta'),
        probeNum: rectOf(s1, '123'),
      };
    } finally {
      probe.remove();
    }
  });

  expect(info.bidi).toEqual(['isolate', 'isolate']);
  expect(info.text1).toBe('alpha beta 123');
  expect(info.box1.top).toBeGreaterThanOrEqual(info.box0.bottom - 1);
  expect(info.next.left).toBeLessThan(info.ok.left);
  expect(info.alpha.left).toBeLessThan(info.beta.left);
  expect(info.beta.left).toBeLessThan(info.num.left);
  expect(info.probeBidi).toEqual(['isolate', 'isolate']);
  expect(info.probeAlpha.left).toBeLessThan(info.probeBeta.left);
  expect(info.probeBeta.left).toBeLessThan(info.probeNum.left);
});

for (const status of ['unreadable','damaged']) {
  test(status + ' thread view is one accessible block with accurate wording', async ({page,board}) => {
    await page.route('**/api/state', async route => {
      const response = await route.fetch();
      const state = await response.json();
      const t = state.threads.find(x => x.id === board.main);
      Object.assign(t, status === 'damaged'
        ? {status,verified:false,damagedLines:[{kind:'missing-open'}]}
        : {status,verified:false,posts:[],waits:[],title:'(unreadable thread)',damagedLines:[{kind:'read-error',reason:'EACCES'}]});
      await route.fulfill({response,json:state});
    });
    await page.goto(board.url);
    await page.locator('#threads [data-t="' + board.main + '"]').click();
    await expect(page.locator('#conversationStart')).toContainText('Thread unavailable');
    await expect(page.locator('.conv-body')).toHaveCount(1);
    await expect(page.locator('.conv-body .banner').first()).toContainText(status === 'damaged'
      ? 'Any visible history or waits may be incomplete.' : 'Its history and waits could not be loaded.');
    await expect(page.locator('.post')).toHaveCount(status === 'damaged' ? board.a.thread(board.main).posts.length : 0);
    await expect(page.locator('#boardWarning')).not.toBeEmpty();
    const results = await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21aa','wcag22aa']).analyze();
    expect(results.violations).toEqual([]);
  });
}

test('clearing a wait by keyboard restores focus on cancel and stays with the waits after confirming', async ({page,board}) => {
  await pauseBoardClock(page);
  await ready(page,board);
  board.tick();
  const {post} = await board.a.open({as:'builder',project:'example/other',kind:'question',
    title:'Focus target',body:'Please review.',waitingOn:['reviewer']});
  await refreshSignals(page);
  const summary = page.locator('details[data-disclosure="waits"] > summary');
  await summary.click();
  const clear = page.locator('[data-unwait][data-post="' + post + '"]');
  await clear.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#reviewTitle')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(clear).toBeFocused();
  await page.keyboard.press('Enter');
  await page.locator('#reviewCommit').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#actionResult')).toContainText('Board refreshed.');
  await expect(clear).toHaveCount(0);
  await expect(summary).toBeFocused();
});

test('clearing the last wait on the selected thread keeps focus in its conversation', async ({page,board}) => {
  await ready(page,board);
  await page.locator('details[data-disclosure="waits"] > summary').click();
  while (await page.locator('[data-unwait]:not([data-thread="' + board.main + '"])').count()) {
    const before = await page.locator('[data-unwait]').count();
    await page.locator('[data-unwait]:not([data-thread="' + board.main + '"])').first().click();
    await page.locator('#reviewCommit').click();
    await expect(page.locator('[data-unwait]')).toHaveCount(before - 1);
    await expect(page.locator('#reviewAction')).toBeHidden();
  }
  await expect(page.locator('[data-unwait]')).toHaveCount(1);
  await page.locator('[data-unwait]').click();
  await page.locator('#reviewCommit').click();
  await expect(page.locator('[data-unwait]')).toHaveCount(0);
  await expect(page.locator('#conversationStart')).toBeFocused();
});

test('status landmark, gcResult live region, and control border contrast in both themes', async ({ page, board }) => {
  await ready(page, board);
  await expect(page.locator('.status-lines')).toHaveAttribute('role', 'region');
  await expect(page.locator('.status-lines')).toHaveAttribute('aria-label', 'Board status');
  await expect(page.locator('#gcResult')).toHaveAttribute('aria-atomic', 'true');
  const parseHex = (h) => {
    const x = h.trim().replace(/^#/, '');
    return [parseInt(x.slice(0, 2), 16), parseInt(x.slice(2, 4), 16), parseInt(x.slice(4, 6), 16)];
  };
  const lum = (h) => {
    const [r, g, b] = parseHex(h).map((c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme });
    const vars = await page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      return { bg: cs.getPropertyValue('--bg'), panel: cs.getPropertyValue('--panel'), field: cs.getPropertyValue('--field'), firm: cs.getPropertyValue('--firm') };
    });
    expect(ratio(vars.field, vars.bg), colorScheme + ' --field on --bg').toBeGreaterThanOrEqual(3);
    expect(ratio(vars.field, vars.panel), colorScheme + ' --field on --panel').toBeGreaterThanOrEqual(3);
    expect(ratio(vars.firm, vars.bg), colorScheme + ' --firm on --bg').toBeGreaterThanOrEqual(3);
    expect(ratio(vars.firm, vars.panel), colorScheme + ' --firm on --panel').toBeGreaterThanOrEqual(3);
  }
});

test('actions menu and controls stay within viewport at 200% zoom (640x360 @ 2x) and 320 px', async ({ browser, board }) => {
  for (const vp of [
    { name: '200pct-zoom', width: 640, height: 360, deviceScaleFactor: 2 },
    { name: '320px', width: 320, height: 640, deviceScaleFactor: 1 },
  ]) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      deviceScaleFactor: vp.deviceScaleFactor,
    });
    const page = await context.newPage();
    try {
      await ready(page, board);
      const checkBounds = async (phase) => {
        const res = await page.evaluate(() => {
          const vw = document.documentElement.clientWidth;
          const sw = document.documentElement.scrollWidth;
          const clipped = [];
          for (const el of document.querySelectorAll('.actions, .actions button, button, summary, a')) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.left < -1 || r.right > vw + 1) {
              clipped.push({ tag: el.tagName, cls: el.className, left: Math.round(r.left), right: Math.round(r.right), vw });
            }
          }
          return { sw, vw, clipped };
        });
        expect(res.sw, vp.name + ' ' + phase + ' scrollWidth').toBeLessThanOrEqual(res.vw);
        expect(res.clipped, vp.name + ' ' + phase + ' clipped').toEqual([]);
      };
      await checkBounds('default-closed');
      await page.click('details.actions-menu > summary');
      await checkBounds('default-open');
      await page.keyboard.press('Escape');
      await page.click('#newBtn');
      await checkBounds('new-composer');
    } finally {
      await context.close();
    }
  }
});
