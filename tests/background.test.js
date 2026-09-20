import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {ScoreCache} from '../extension/score-cache.js';

const event = () => ({addListener() {}});
const storage = initial => {
  let data = structuredClone(initial);
  return {
    async setAccessLevel() {},
    async get(keys) {
      if (typeof keys === 'string') return {[keys]: structuredClone(data[keys])};
      return Object.fromEntries(keys.filter(key => key in data).map(key => [key, structuredClone(data[key])]));
    },
    async set(values) { data = {...data, ...structuredClone(values)}; },
    snapshot() { return structuredClone(data); }
  };
};
const passage = suffix => `This is a sufficiently long passage containing specific details about the library opening hours and book returns. ${suffix}`;
const sender = {id: 'test-extension', tab: {id: 1}, documentId: 'document', url: 'https://example.com/feed'};
const trusted = {id: 'test-extension', url: 'chrome-extension://test-extension/popup.html'};
const filter = {id: 'a'.repeat(64), instruction: 'No travel content', summary: 'Hide travel',
  question: {type: 'noul', instructions: 'Block travel content.', criteria: {true: 'Discusses travel', false: 'Unrelated to travel'}}};
const compiledResponse = instruction => Response.json({status: 'completed', output: [{type: 'message', content: [{type: 'output_text',
  text: JSON.stringify({summary: instruction, instructions: `Does the passage violate this preference: ${instruction}?`,
    block: `Violates ${instruction}`, allow: `Does not violate ${instruction} or matches an exception.`})}]}]});
const visionResponse = description => Response.json({status: 'completed', output: [{type: 'message', content: [{type: 'output_text',
  text: JSON.stringify({description})}]}]});
const scoreResponse = score => Response.json({answers: {should_block: {type: 'noul', noul: score}}});
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return {promise, resolve}; };
async function until(predicate) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setImmediate(resolve)); }
  throw new Error('Expected async operation did not start');
}
let instance = 0;
async function fixture(t, initial = {}) {
  const previousChrome = globalThis.chrome, previousFetch = globalThis.fetch;
  let listener, tabRemoved;
  const local = storage({apiKey: 'jev-test-key', openaiApiKey: 'openai-test-key', imageDescriptions: true,
    filter, sites: ['https://example.com'], threshold: .85, ...initial});
  const requests = [], notifications = [], registrations = [], injections = [], responses = {
    openai: async body => Array.isArray(body.input[0].content)
      ? visionResponse('A red bus beside a station sign that reads Paris.')
      : compiledResponse(body.input[0].content),
    jev: async () => scoreResponse(.95)
  };
  globalThis.chrome = {
    storage: {local, session: storage({})},
    runtime: {
      id: 'test-extension', getURL: path => `chrome-extension://test-extension/${path}`,
      onMessage: {addListener(fn) { listener = fn; }}, onInstalled: event(), onStartup: event()
    },
    permissions: {onRemoved: event(), contains: async () => true},
    scripting: {
      getRegisteredContentScripts: async () => [],
      registerContentScripts: async scripts => { registrations.push(structuredClone(scripts)); },
      unregisterContentScripts: async () => {},
      executeScript: async options => { injections.push(structuredClone(options)); }
    },
    tabs: {
      onRemoved: {addListener(fn) { tabRemoved = fn; }}, query: async () => [{id: 1}], get: async id => ({id, url: sender.url}),
      sendMessage: async (id, m) => { notifications.push(m); }
    }
  };
  if (!globalThis.crypto) globalThis.crypto = webcrypto;
  globalThis.fetch = async (url, init) => {
    const provider = url.includes('openai.com') ? 'openai' : 'jev', body = JSON.parse(init.body);
    requests.push({provider, url, body, init});
    return responses[provider](body, init);
  };
  t.after(() => { globalThis.chrome = previousChrome; globalThis.fetch = previousFetch; });
  await import(`../extension/background.js?test=${++instance}`);
  const send = (message, from = sender) => {
    if (['DETECT', 'DETECT_IMAGES', 'CACHE_LOOKUP'].includes(message.type)) message = {filterId: local.snapshot().filter?.id, ...message};
    return new Promise(resolve => listener(message, from, resolve));
  };
  return {send, local, requests, notifications, registrations, injections, responses,
    removeTab: id => tabRemoved(id), restart: () => import(`../extension/background.js?test=${++instance}`)};
}

test('bulk cache lookup stays independent of API work and validates site access', async t => {
  const h = await fixture(t), {send} = h;
  assert.deepEqual(await send({type: 'CACHE_LOOKUP', texts: [passage('first')]}), {scores: [null]});
  assert.equal(h.requests.length, 0);
  assert.deepEqual(await send({type: 'DETECT', text: passage('first')}), {score: .95, source: 'api'});
  assert.deepEqual(await send({type: 'CACHE_LOOKUP', texts: [passage('first'), passage('missing'), `  ${passage('first')}  `]}), {scores: [.95, null, .95]});
  const wait = deferred(); h.responses.jev = () => wait.promise;
  const pending = send({type: 'DETECT', text: passage('slow')});
  await until(() => h.requests.length === 2);
  assert.deepEqual(await send({type: 'CACHE_LOOKUP', texts: [passage('first'), passage('slow')]}), {scores: [.95, null]});
  wait.resolve(scoreResponse(.95));
  assert.deepEqual(await pending, {score: .95, source: 'api'});
  assert.deepEqual(await send({type: 'DETECT', text: passage('first')}), {score: .95, source: 'cache'});
  assert.match((await send({type: 'CACHE_LOOKUP', texts: Array(65).fill(passage('first'))})).error, /Invalid cache lookup/);
  assert.match((await send({type: 'CACHE_LOOKUP', texts: ['']})).error, /Invalid text passage/);
  assert.match((await send({type: 'CACHE_LOOKUP', texts: [passage('first')]}, {...sender, url: 'https://disabled.example/'})).error, /Filtering is off/);
  assert.match((await send({type: 'CACHE_LOOKUP', texts: [passage('first')]}, {url: sender.url})).error, /Filtering is off/);
  assert.equal(h.requests.length, 2);
});

test('text-blocked media returns immediately and never sends images, even if explicitly requested', async t => {
  const h = await fixture(t);
  const item = {text: passage('blocked text'), images: ['https://example.com/a.jpg']};
  assert.deepEqual(await h.send({type: 'DETECT', item}), {score: .95, source: 'api'});
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .95, source: 'cache'});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev']);
  assert.equal(h.requests[0].body.state, item.text);
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', items: [item]}), {scores: [.95], textScores: [.95]});
});

test('images require a real Jev text decision; a caller-supplied score cannot bypass the gate', async t => {
  const h = await fixture(t);
  const item = {text: passage('unclassified'), images: ['https://example.com/a.jpg']};
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item, score: 0}), {needsText: true});
  assert.equal(h.requests.length, 0);
});

test('allowed text returns before Luna, then images and a second Jev check produce the final score', async t => {
  const h = await fixture(t), item = {text: passage('Morning commute'), images: ['https://example.com/a.jpg']};
  h.responses.jev = async body => scoreResponse(body.state.includes('Visual description:') ? .95 : .2);
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', items: [item]}), {scores: [null], textScores: [null]});
  assert.deepEqual(await h.send({type: 'DETECT', item}), {score: .2, source: 'api', needsVision: true});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev']);
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', items: [item]}), {scores: [null], textScores: [.2]});
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .95, source: 'api'});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev', 'openai', 'jev']);
  assert.equal(h.requests[1].body.model, 'gpt-5.6-luna');
  assert.match(h.requests[2].body.state, /Visual description: A red bus/);
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', items: [item]}), {scores: [.95], textScores: [.2]});
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .95, source: 'cache'});
  assert.equal(h.requests.length, 3);
  const {entries} = await h.send({type: 'GET_LOGS'}, trusted);
  assert.deepEqual(entries.slice(0, 2).map(e => e.stage), ['text', 'images']);
  const visual = entries[1];
  assert.equal(visual.visionModel, 'gpt-5.6-luna');
  assert.equal(visual.visionSource, 'api');
  assert.ok(visual.visionDurationMs >= 0);
  assert.equal(visual.jevDurationMs, visual.durationMs);
  assert.ok(visual.totalDurationMs >= visual.visionDurationMs + visual.jevDurationMs);
  assert.equal(entries[2].visionFallback, false);
});

test('a rejected image keeps the text decision without another Jev call or poisoning the media cache', async t => {
  const h = await fixture(t), item = {text: passage('image rejection'), images: ['https://example.com/a.jpg']};
  h.responses.jev = async body => scoreResponse(body.state.includes('Visual description:') ? .9 : .2);
  let attempts = 0;
  h.responses.openai = async () => ++attempts === 1 ? new Response('', {status: 400}) : visionResponse('A red bus.');
  await h.send({type: 'DETECT', item});
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .2, source: 'cache'});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev', 'openai']);
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', items: [item]}), {scores: [null], textScores: [.2]});
  const {entries} = await h.send({type: 'GET_LOGS'}, trusted);
  assert.equal(entries.at(-1).visionFallback, true);
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .9, source: 'api'});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev', 'openai', 'openai', 'jev']);
});

test('four slow images do not occupy text slots; each image keeps its own description', async t => {
  const h = await fixture(t), waits = Array.from({length: 4}, deferred);
  const items = Array.from({length: 5}, (_, i) => ({text: passage('parallel ' + i), images: ['https://example.com/' + i]}));
  h.responses.jev = async body => scoreResponse(body.state.includes('Visual description:') ? .95 : .2);
  await Promise.all(items.slice(0, 4).map(item => h.send({type: 'DETECT', item})));
  h.responses.openai = body => waits[Number(new URL(body.input[0].content[1].image_url).pathname.slice(1))].promise;
  const jobs = items.slice(0, 4).map(item => h.send({type: 'DETECT_IMAGES', item}));
  try {
    await until(() => h.requests.filter(r => r.provider === 'openai').length === 4);
    assert.deepEqual(await h.send({type: 'DETECT', item: items[4]}), {score: .2, source: 'api', needsVision: true});
    assert.ok((await h.send({type: 'DETECT_IMAGES', item: items[4]})).retryAfterMs > 0);
    const otherTab = {...sender, tab: {id: 2}, documentId: 'other'};
    assert.ok((await h.send({type: 'DETECT_IMAGES', item: items[4]}, otherTab)).retryAfterMs > 0);
    assert.equal(h.requests.filter(r => r.provider === 'openai').length, 4);
    waits[2].resolve(visionResponse('Description for image 2.'));
    assert.equal((await jobs[2]).score, .95);
    assert.equal(h.requests.filter(r => r.body.state?.includes('Visual description:')).length, 1);
  } finally {
    waits.forEach((wait, i) => wait.resolve(visionResponse('Description for image ' + i + '.')));
    await Promise.all(jobs);
  }
  const enriched = h.requests.filter(r => r.body.state?.includes('Visual description:'));
  assert.equal(enriched.length, 4);
  for (let i = 0; i < 4; i++) assert.ok(enriched.some(r => r.body.state.includes('parallel ' + i) &&
    r.body.state.includes('Description for image ' + i + '.')));
});

test('threshold changes recheck the cached text gate before allowing images', async t => {
  const h = await fixture(t), item = {text: passage('threshold'), images: ['https://example.com/a.jpg']};
  h.responses.jev = async () => scoreResponse(.8);
  assert.equal((await h.send({type: 'DETECT', item})).needsVision, true);
  await h.send({type: 'SAVE_SETTINGS', threshold: .7}, trusted);
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .8, source: 'cache'});
  assert.equal(h.requests.length, 1);
  await h.send({type: 'SAVE_SETTINGS', threshold: .9}, trusted);
  assert.equal((await h.send({type: 'DETECT_IMAGES', item})).score, .8);
  assert.deepEqual(h.requests.map(r => r.provider), ['jev', 'openai', 'jev']);
});

test('description cache survives rule changes and worker restart while text and final scores stay isolated', async t => {
  const h = await fixture(t), item = {text: passage('reused photo'), images: ['https://example.com/reuse.jpg']};
  h.responses.jev = async body => scoreResponse(body.state.includes('Visual description:') ? .95 : .2);
  const finish = async item => { await h.send({type: 'DETECT', item}); return h.send({type: 'DETECT_IMAGES', item}); };
  await finish(item);
  await h.send({type: 'SAVE_INSTRUCTION', instruction: 'No politics'}, trusted);
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {needsText: true});
  await finish(item);
  assert.equal(h.requests.filter(r => r.provider === 'openai' && Array.isArray(r.body.input[0].content)).length, 1);
  assert.equal(h.requests.filter(r => r.provider === 'jev').length, 4);
  assert.equal((await h.send({type: 'GET_LOGS'}, trusted)).entries.at(-1).visionSource, 'cache');
  await h.restart();
  await finish({...item, text: passage('new caption')});
  assert.equal(h.requests.filter(r => r.provider === 'openai' && Array.isArray(r.body.input[0].content)).length, 1);
  await finish({...item, images: ['https://example.com/new.jpg']});
  assert.equal(h.requests.filter(r => r.provider === 'openai' && Array.isArray(r.body.input[0].content)).length, 2);
});

test('rule changes cancel all four image jobs and prevent stale enriched Jev requests', async t => {
  const h = await fixture(t), wait = deferred();
  h.responses.jev = async () => scoreResponse(.2);
  const items = Array.from({length: 4}, (_, i) => ({text: passage('cancel ' + i), images: ['https://example.com/' + i]}));
  await Promise.all(items.map(item => h.send({type: 'DETECT', item})));
  h.responses.openai = body => Array.isArray(body.input[0].content) ? wait.promise : compiledResponse(body.input[0].content);
  const jobs = items.map(item => h.send({type: 'DETECT_IMAGES', item}));
  try {
    await until(() => h.requests.filter(r => r.provider === 'openai').length === 4);
    await h.send({type: 'SAVE_INSTRUCTION', instruction: 'No politics'}, trusted);
    assert.ok(h.requests.filter(r => r.provider === 'openai' && Array.isArray(r.body.input[0].content)).every(r => r.init.signal.aborted));
  } finally { wait.resolve(visionResponse('An old description.')); }
  assert.deepEqual(await Promise.all(jobs), items.map(() => ({stale: true})));
  assert.equal(h.requests.filter(r => r.provider === 'jev').length, 4);
});

test('optional image opt-in and key are required for the second stage', async t => {
  const h = await fixture(t, {imageDescriptions: false}), item = {text: passage('opt in'), images: ['https://example.com/a.jpg']};
  h.responses.jev = async () => scoreResponse(.2);
  assert.deepEqual(await h.send({type: 'DETECT', item}), {score: .2, source: 'api'});
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .2, source: 'cache'});
  await h.send({type: 'SAVE_SETTINGS', threshold: .85, imageDescriptions: true, openaiApiKey: ''}, trusted);
  assert.equal((await h.send({type: 'CONFIG'})).visionEnabled, false);
  assert.deepEqual(await h.send({type: 'DETECT_IMAGES', item}), {score: .2, source: 'cache'});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev']);
});

test('rejects unsafe media URLs before calling either provider', async t => {
  const h = await fixture(t);
  for (const type of ['DETECT', 'DETECT_IMAGES']) for (const image of [
    'http://example.com/image.jpg', 'https://user:password@example.com/image.jpg', 'https://example.com/image.jpg#fragment'
  ]) assert.match((await h.send({type, item: {text: passage('unsafe'), images: [image]}})).error, /Invalid post image URL/);
  assert.equal(h.requests.length, 0);
});

test('changed images reuse text scores but never reuse another image decision', async t => {
  const h = await fixture(t), first = {text: passage('same text'), images: ['https://example.com/first.jpg']};
  const second = {...first, images: ['https://example.com/second.jpg']};
  h.responses.jev = async body => scoreResponse(body.state.includes('Visual description:') ? .95 : .2);
  await h.send({type: 'DETECT', item: first});
  await h.send({type: 'DETECT_IMAGES', item: first});
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', items: [first, second]}), {scores: [.95, null], textScores: [.2, .2]});
  assert.deepEqual(await h.send({type: 'DETECT', item: second}), {score: .2, source: 'cache', needsVision: true});
  await h.send({type: 'DETECT_IMAGES', item: second});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev', 'openai', 'jev', 'openai', 'jev']);
});

test('closing the originating tab aborts images without producing an enriched decision', async t => {
  const h = await fixture(t), wait = deferred(), item = {text: passage('closed tab'), images: ['https://example.com/a.jpg']};
  h.responses.jev = async () => scoreResponse(.2);
  await h.send({type: 'DETECT', item});
  h.responses.openai = () => wait.promise;
  const pending = h.send({type: 'DETECT_IMAGES', item});
  try {
    await until(() => h.requests.length === 2);
    h.removeTab(1);
    assert.equal(h.requests[1].init.signal.aborted, true);
  } finally { wait.resolve(visionResponse('A closed tab image.')); }
  assert.match((await pending).error, /cancelled/i);
  assert.equal(h.requests.filter(r => r.provider === 'jev').length, 1);
});

test('a shared image evaluation survives when only its originating tab closes', async t => {
  const h = await fixture(t), wait = deferred(), item = {text: passage('shared'), images: ['https://example.com/a.jpg']};
  h.responses.jev = async () => scoreResponse(.2);
  await h.send({type: 'DETECT', item});
  let shared = false;
  const getOrCompute = ScoreCache.prototype.getOrCompute;
  t.mock.method(ScoreCache.prototype, 'getOrCompute', function(key, compute, onSource) {
    return getOrCompute.call(this, key, compute, source => { if (source === 'shared') shared = true; onSource(source); });
  });
  h.responses.openai = () => wait.promise;
  const first = h.send({type: 'DETECT_IMAGES', item});
  await until(() => h.requests.length === 2);
  const second = h.send({type: 'DETECT_IMAGES', item}, {...sender, tab: {id: 2}, documentId: 'other'});
  try {
    await until(() => shared);
    h.removeTab(1);
    assert.equal(h.requests[1].init.signal.aborted, false);
  } finally { wait.resolve(visionResponse('A shared image.')); }
  assert.deepEqual(await first, {stale: true});
  assert.deepEqual(await second, {score: .2, source: 'shared'});
  assert.deepEqual(h.requests.map(r => r.provider), ['jev', 'openai', 'jev']);
});

test('persistent registration and manual injection load adapters before content', async t => {
  const h = await fixture(t, {sites: []});
  assert.deepEqual(await h.send({type: 'SET_SITE', origin: 'https://example.com', enabled: true, tabId: 1}, trusted), {ok: true});
  assert.deepEqual(h.registrations.at(-1)[0].js, ['adapters.js', 'content.js']);
  assert.equal(h.registrations.at(-1)[0].persistAcrossSessions, true);
  assert.deepEqual(h.injections.at(-1), {target: {tabId: 1}, files: ['adapters.js', 'content.js']});
});

test('upgrade starts without a slop default; instruction compiles once and keys stay private', async t => {
  const h = await fixture(t, {filter: null});
  const before = await h.send({type: 'GET_SETTINGS'}, trusted);
  assert.equal(before.filterReady, false);
  assert.equal((await h.send({type: 'CONFIG'})).configured, false);
  assert.deepEqual(await h.send({type: 'DETECT', text: passage('unconfigured')}), {stale: true});
  const input = 'No travel content, but allow local news.';
  const saved = await h.send({type: 'SAVE_INSTRUCTION', instruction: input}, trusted);
  assert.equal(saved.ok, true); assert.match(saved.filterId, /^[a-f0-9]{64}$/);
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0].provider, 'openai');
  assert.deepEqual(h.requests[0].body.input, [{role: 'user', content: input}]);
  assert.ok(h.notifications.some(m => m.type === 'CONFIG_CHANGED'));
  const settings = await h.send({type: 'GET_SETTINGS'}, trusted), config = await h.send({type: 'CONFIG'});
  assert.equal(settings.filterReady, true); assert.equal(config.configured, true);
  for (const publicData of [settings, config]) assert.doesNotMatch(JSON.stringify(publicData), /jev-test-key|openai-test-key|openaiApiKey/);
  await h.send({type: 'SAVE_INSTRUCTION', instruction: `  ${input}  `}, trusted);
  assert.equal(h.requests.length, 1, 'unchanged rules do not spend another OpenAI request');
  await h.send({type: 'DETECT', text: 'Paris here we come!'});
  assert.equal(h.requests[1].provider, 'jev');
  assert.match(h.requests[1].body.questions.should_block.instructions, /allow local news/);
});

test('rule changes isolate persistent cache entries and reject old content-script requests', async t => {
  const h = await fixture(t), text = passage('same');
  await h.send({type: 'DETECT', text});
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', texts: [text]}), {scores: [.95]});
  const oldId = h.local.snapshot().filter.id;
  await h.send({type: 'SAVE_INSTRUCTION', instruction: 'No politics'}, trusted);
  assert.deepEqual(await h.send({type: 'DETECT', text, filterId: oldId}), {stale: true});
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', texts: [text], filterId: oldId}), {stale: true});
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', texts: [text]}), {scores: [null]});
  h.responses.jev = async () => scoreResponse(0);
  assert.deepEqual(await h.send({type: 'DETECT', text}), {score: 0, source: 'api'});
  assert.equal(h.local.snapshot().passageScoresV2.length, 2);
  assert.equal(h.requests.filter(r => r.provider === 'openai').length, 1);
});

test('compiler failure preserves the previous rule; clearing needs no OpenAI key', async t => {
  const h = await fixture(t);
  h.responses.openai = async () => new Response('private provider error', {status: 401});
  const failed = await h.send({type: 'SAVE_INSTRUCTION', instruction: 'No politics'}, trusted);
  assert.match(failed.error, /OpenAI API key rejected/);
  assert.deepEqual(h.local.snapshot().filter, filter);
  await h.send({type: 'SAVE_SETTINGS', threshold: .85, openaiApiKey: ''}, trusted);
  assert.equal((await h.send({type: 'CONFIG'})).configured, true, 'compiled filters do not need the OpenAI key');
  assert.equal((await h.send({type: 'SAVE_INSTRUCTION', instruction: ''}, trusted)).ok, true);
  assert.equal(h.local.snapshot().filter, null);
  assert.equal((await h.send({type: 'CONFIG'})).configured, false);
  assert.equal(h.requests.length, 1);
});

test('a slow older compilation cannot replace a newer saved rule or resurrect a cleared rule', async t => {
  const h = await fixture(t), wait = deferred();
  h.responses.openai = body => body.input[0].content === 'Old rule' ? wait.promise : compiledResponse(body.input[0].content);
  const old = h.send({type: 'SAVE_INSTRUCTION', instruction: 'Old rule'}, trusted);
  await until(() => h.requests.length === 1);
  assert.equal((await h.send({type: 'SAVE_INSTRUCTION', instruction: 'New rule'}, trusted)).ok, true);
  wait.resolve(compiledResponse('Old rule'));
  assert.match((await old).error, /newer change/);
  assert.equal(h.local.snapshot().filter.instruction, 'New rule');
  const again = deferred(); h.responses.openai = () => again.promise;
  const pending = h.send({type: 'SAVE_INSTRUCTION', instruction: 'Another rule'}, trusted);
  await until(() => h.requests.length === 3);
  await h.send({type: 'SAVE_INSTRUCTION', instruction: ''}, trusted);
  again.resolve(compiledResponse('Another rule'));
  assert.match((await pending).error, /newer change/);
  assert.equal(h.local.snapshot().filter, null);
});

test('old in-flight evaluations cannot return a usable score after a rule switch', async t => {
  const h = await fixture(t), wait = deferred();
  h.responses.jev = () => wait.promise;
  const pending = h.send({type: 'DETECT', text: passage('in flight')});
  await until(() => h.requests.length === 1);
  await h.send({type: 'SAVE_INSTRUCTION', instruction: 'No politics'}, trusted);
  wait.resolve(scoreResponse(.99));
  assert.deepEqual(await pending, {stale: true});
  assert.deepEqual(await h.send({type: 'CACHE_LOOKUP', texts: [passage('in flight')]}), {scores: [null]});
});

test('only extension pages can edit rules and keys; invalid saves do not replace settings', async t => {
  const h = await fixture(t);
  assert.match((await h.send({type: 'SAVE_INSTRUCTION', instruction: 'No politics'})).error, /Not allowed/);
  assert.match((await h.send({type: 'GET_SETTINGS'})).error, /Not allowed/);
  assert.match((await h.send({type: 'SAVE_SETTINGS', threshold: .85, openaiApiKey: 'bad key'}, trusted)).error, /valid API key/);
  assert.match((await h.send({type: 'SAVE_SETTINGS', threshold: .85, imageDescriptions: 'yes'}, trusted)).error,
    /Invalid image description setting/);
  assert.equal(h.local.snapshot().openaiApiKey, 'openai-test-key');
  assert.equal(h.requests.length, 0);
});
