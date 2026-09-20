import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source = await readFile(new URL('../extension/content.js', import.meta.url), 'utf8');
const adapters = await readFile(new URL('../extension/adapters.js', import.meta.url), 'utf8');
const passage = id => `Passage ${id}: The library opens at nine on weekdays, and books can be renewed at the front desk using a library card.`;
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
};

// A small DOM/runtime fixture exercises the actual content script in Node.
// Geometry and mutations are explicit; no browser or paid API is involved.
class Element {
  constructor(tag = 'p', text = '', attrs = {}) {
    this.tag = tag; this.text = text; this.attrs = attrs; this.children = [];
    this.parentElement = null; this.nodeType = 1; this.dataset = {}; this.events = {};
    this.rect = {width: 400, height: 60, top: 0, bottom: 60, left: 0, right: 400};
    this.display = 'block'; this.visibility = 'visible';
    const properties = new Map();
    this.style = {
      get position() { return properties.get('position')?.value || ''; },
      getPropertyValue: key => properties.get(key)?.value || '',
      getPropertyPriority: key => properties.get(key)?.priority || '',
      setProperty: (key, value, priority) => properties.set(key, {value, priority}),
      removeProperty: key => properties.delete(key)
    };
  }
  get isConnected() { return this.root || !!this.parentElement?.isConnected; }
  get innerText() { return [this.text, ...this.children.map(node => node.innerText)].filter(Boolean).join(' '); }
  matches(selector) {
    return selector.split(',').some(part => {
      const s = part.trim();
      if (s === '[contenteditable]:not([contenteditable="false"])') return this.attrs.contenteditable !== undefined && this.attrs.contenteditable !== 'false';
      const compound = s.match(/^([a-z]+)(\[.*\])$/);
      if (compound) return this.tag === compound[1] && this.matches(compound[2]);
      const attr = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (attr) return this.hasAttribute(attr[1]) && (attr[2] === undefined || this.attrs[attr[1]] === attr[2]);
      return this.tag === s;
    });
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  querySelectorAll(selector) {
    const descendant = !selector.includes(',') && selector.match(/^(.+)\s+([^ ]+)$/);
    if (descendant) return this.querySelectorAll(descendant[1]).flatMap(node => node.querySelectorAll(descendant[2]));
    return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  hasAttribute(key) { return key === 'data-slop-shield' ? !!this.dataset.slopShield : key in this.attrs; }
  getAttribute(key) { return this.attrs[key] ?? null; }
  setAttribute(key, value) { this.attrs[key] = value; }
  getBoundingClientRect() { return this.rect; }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parentElement = this; this.children.push(node); } }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(node => node !== this);
    this.parentElement = null;
  }
  attachShadow() { this.shadow = new Element('shadow'); return this.shadow; }
  addEventListener(type, callback) { this.events[type] = callback; }
}

async function fixture({nodes = [], cached = new Map(), limit = 120, classify, classifyImages, lookup,
  hostname = 'example.com', visionEnabled = true} = {}) {
  const body = new Element('body'); body.root = true; body.append(...nodes);
  const config = {enabled: true, configured: true, threshold: .85, limit, filterId: 'rule-one', visionEnabled};
  const timers = new Map(), events = {}, detects = [], detectItems = [], lookups = [], requests = [];
  let timerId = 0, listener, observer, observerOptions;
  const document = {
    body, hidden: false, querySelectorAll: selector => body.querySelectorAll(selector),
    createElement: tag => new Element(tag), addEventListener: (type, callback) => { events[type] = callback; }
  };
  const context = {
    document, location: {hostname}, URL, innerHeight: 800, innerWidth: 1200,
    getComputedStyle: node => ({display: node.display, visibility: node.visibility, position: node.style.position || 'static'}),
    setTimeout: fn => { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id),
    addEventListener: (type, callback) => { events[type] = callback; },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observer = this; }
      observe(_target, options) { this.connected = true; observerOptions = options; }
      disconnect() { this.connected = false; }
    },
    chrome: {runtime: {
      onMessage: {addListener: fn => { listener = fn; }},
      sendMessage: async message => {
        requests.push(message);
        if (message.type === 'CONFIG') return {...config};
        if (message.type === 'CACHE_LOOKUP') {
          const items = message.items || message.texts.map(text => ({text, images: []}));
          const texts = items.map(item => item.text);
          lookups.push(texts);
          return lookup ? lookup(texts) : {scores: texts.map(text => cached.get(text) ?? null)};
        }
        if (message.type === 'DETECT') {
          const item = message.item || {text: message.text, images: []};
          detectItems.push(item); detects.push(item.text);
          return classify ? classify(item.text, item) : {score: .95, source: 'api'};
        }
        if (message.type === 'DETECT_IMAGES') return classifyImages
          ? classifyImages(message.item) : {score: .95, source: 'api'};
        throw new Error('Unexpected message');
      }
    }}
  };
  vm.runInNewContext(adapters, context);
  vm.runInNewContext(source, context);
  const flush = async () => {
    // setImmediate drains Promise callbacks created by the isolated VM as well.
    for (let i = 0; i < 500; i++) {
      await new Promise(resolve => setImmediate(resolve));
      if (!timers.size) return;
      const jobs = [...timers.values()]; timers.clear(); jobs.forEach(fn => fn());
    }
    throw new Error('Scan did not settle (possible scheduling loop)');
  };
  const mutate = (target = body, type = 'childList') => {
    if (observer?.connected) observer.callback([type === 'childList'
      ? {type, target, addedNodes: [target], removedNodes: []} : {type, target}]);
  };
  const message = type => new Promise(resolve => listener({type}, {}, resolve));
  await flush();
  return {body, config, detects, detectItems, lookups, requests, flush, mutate, message, events, timers, document, observerOptions};
}
const covered = node => node.children.some(child => child.dataset.slopShield === 'cover');
const mediaPost = id => {
  const post = new Element('article', '', {'data-testid': 'tweet'});
  const photo = new Element('div', '', {'data-testid': 'tweetPhoto'});
  photo.append(new Element('img', '', {src: `https://pbs.twimg.com/${id}.jpg`}));
  post.append(new Element('div', `Post ${id}`, {'data-testid': 'tweetText'}), photo);
  return post;
};

test('text blocks appear while four image jobs are pending, and image-only matches block later', async () => {
  const posts = Array.from({length: 6}, (_, i) => mediaPost(i)), wait = deferred();
  const h = await fixture({nodes: posts, hostname: 'x.com',
    classify: text => text.endsWith('5') ? {score: .95, source: 'api'} : {score: .2, source: 'api', needsVision: true},
    classifyImages: () => wait.promise});
  assert.equal(h.detects.length, 6, 'Luna must not hold up remaining text');
  assert.ok(covered(posts[5]));
  assert.equal(covered(posts[0]), false);
  const imageRequests = () => h.requests.filter(m => m.type === 'DETECT_IMAGES');
  assert.equal(imageRequests().length, 4);
  assert.ok(imageRequests().every(m => !m.item.text.endsWith('5')));
  assert.equal((await h.message('STATUS')).checked, 6);
  wait.resolve({score: .95, source: 'api'}); await h.flush();
  assert.equal(imageRequests().length, 5);
  assert.ok(posts.every(covered));
  assert.equal((await h.message('STATUS')).evaluated, 11);
});

test('cached text allows images without repeating text and distant image work waits for scrolling', async () => {
  const first = mediaPost('near'), far = mediaPost('far');
  far.rect.top = 8000; far.rect.bottom = 8060;
  const h = await fixture({nodes: [first, far], hostname: 'x.com',
    lookup: texts => ({scores: texts.map(() => null), textScores: texts.map(() => .2)})});
  assert.equal(h.detects.length, 0);
  assert.equal(h.requests.filter(m => m.type === 'DETECT_IMAGES').length, 1);
  assert.ok(covered(first)); assert.equal(covered(far), false);
  far.rect.top = 1400; far.rect.bottom = 1460; h.events.scroll(); await h.flush();
  assert.ok(covered(far));
  assert.equal(h.requests.filter(m => m.type === 'DETECT_IMAGES').length, 2);
});

test('an image error keeps text filtering running and exposes a separate image warning', async () => {
  const first = mediaPost('first');
  const h = await fixture({nodes: [first], hostname: 'x.com',
    classify: text => text.endsWith('first') ? {score: .2, source: 'api', needsVision: true} : {score: .95, source: 'api'},
    classifyImages: () => ({error: 'OpenAI rate limit reached.'})});
  const next = mediaPost('next'); h.body.append(next); h.mutate(); await h.flush();
  const state = await h.message('STATUS');
  assert.equal(state.error, '');
  assert.match(state.imageError, /rate limit/);
  assert.ok(covered(next));
  assert.equal(covered(first), false);
});

test('an old image decision cannot cover a recycled post or survive a filter change', async () => {
  const post = mediaPost('old'), wait = deferred();
  const h = await fixture({nodes: [post], hostname: 'x.com',
    classify: text => text.endsWith('old') ? {score: .2, source: 'api', needsVision: true} : {score: 0, source: 'api'},
    classifyImages: () => wait.promise});
  post.querySelector('[data-testid="tweetText"]').text = 'Post new';
  h.config.filterId = 'rule-two'; await h.message('CONFIG_CHANGED'); h.mutate(); await h.flush();
  wait.resolve({score: .99, source: 'api'}); await h.flush();
  assert.equal(covered(post), false);
});

test('checks visible and nearby passages, defers distant content until scroll, and keeps tweet text whole', async () => {
  const distant = new Element('p', passage('distant')); distant.rect.top = 8000; distant.rect.bottom = 8060;
  const above = new Element('p', passage('above')); above.rect.top = -1000; above.rect.bottom = -940;
  const visible = new Element('p', passage('visible'));
  const tweet = new Element('div', '', {'data-testid': 'tweetText'});
  tweet.append(new Element('div', passage('tweet part one'), {dir: 'auto'}), new Element('div', passage('tweet part two'), {dir: 'auto'}));
  const hidden = new Element('div'); hidden.display = 'none'; hidden.append(new Element('p', passage('hidden')));
  const nav = new Element('nav'); nav.append(new Element('p', passage('navigation')));
  const h = await fixture({nodes: [distant, above, visible, tweet, hidden, nav]});
  assert.equal(h.detects.length, 3);
  assert.equal(h.detects[0], visible.text);
  assert.equal(h.detects[1], tweet.innerText);
  assert.equal(h.detects[2], above.text);
  assert.equal(covered(distant), false);
  assert.ok(!h.lookups.flat().includes(distant.text));
  distant.rect.top = 1800; distant.rect.bottom = 1860;
  h.events.scroll(); await h.flush();
  assert.equal(h.detects[3], distant.text);
  assert.ok([distant, above, visible, tweet].every(covered));
  assert.equal((await h.message('STATUS')).checked, 4);
});

test('bulk cache hits beyond the API limit still cover and zero scores remain visible', async () => {
  const nodes = Array.from({length: 130}, (_, i) => new Element('p', passage(i)));
  const cached = new Map(nodes.map(node => [node.text, .95])); cached.set(nodes[0].text, 0);
  const fresh = new Element('p', passage('fresh'));
  const h = await fixture({nodes: [...nodes, fresh], cached, limit: 1});
  assert.equal(h.detects.length, 1);
  assert.ok(h.lookups.every(batch => batch.length <= 64));
  assert.equal(h.lookups.flat().length, 131);
  assert.equal(covered(nodes[0]), false);
  assert.ok(nodes.slice(1).every(covered));
  assert.ok(covered(fresh));
  assert.equal((await h.message('STATUS')).evaluated, 1);
  const later = new Element('p', passage('later cached')); cached.set(later.text, .98);
  h.body.append(later); h.mutate(); await h.flush();
  assert.ok(covered(later));
  assert.equal(h.detects.length, 1);
});

test('recreated content is covered from memory while another evaluation is pending', async () => {
  const original = new Element('p', passage('cached'));
  const slow = new Element('p', passage('slow'));
  const wait = deferred();
  const h = await fixture({nodes: [original, slow], cached: new Map([[original.text, .95]]), classify: () => wait.promise});
  assert.ok(covered(original));
  assert.equal(h.detects.length, 1);
  original.remove(); h.mutate(); await h.flush();
  const replacement = new Element('p', original.text);
  const lookupCount = h.lookups.length;
  h.body.append(replacement); h.mutate();
  for (let i = 0; i < 100; i++) h.events.scroll();
  assert.equal(h.timers.size, 1, 'scroll events must coalesce without postponing the scan');
  await h.flush();
  assert.ok(covered(replacement));
  assert.equal(h.lookups.length, lookupCount);
  assert.equal((await h.message('STATUS')).busy, true);
  wait.resolve({score: .9, source: 'api'}); await h.flush();
});

test('results survive node removal and never cover a recycled node with the old score', async () => {
  const node = new Element('p', passage('original'));
  const oldText = node.text, wait = deferred();
  const h = await fixture({nodes: [node], classify: text => text === oldText ? wait.promise : {score: 0, source: 'api'}});
  node.text = passage('replacement'); h.mutate(); await h.flush();
  wait.resolve({score: .99, source: 'api'}); await h.flush();
  assert.equal(covered(node), false);
  const returned = new Element('p', oldText); h.body.append(returned); h.mutate(); await h.flush();
  assert.ok(covered(returned));
  assert.equal(h.detects.length, 2);
  returned.remove(); h.mutate(); await h.flush();
  assert.equal((await h.message('STATUS')).covered, 0);
});

test('API errors stop new evaluations but do not stop cached covers', async () => {
  const cached = new Map();
  const h = await fixture({nodes: [new Element('p', passage('error'))], cached, classify: () => ({error: 'Offline'})});
  assert.equal((await h.message('STATUS')).error, 'Offline');
  const node = new Element('p', passage('cached after error')); cached.set(node.text, .95);
  h.body.append(node); h.mutate(); await h.flush();
  assert.ok(covered(node));
  assert.equal(h.detects.length, 1);
});

test('rescan during an outstanding evaluation does not duplicate that post', async () => {
  const wait = deferred(), node = new Element('p', passage('rescan'));
  let calls = 0;
  const h = await fixture({nodes: [node], classify: () => ++calls === 1 ? wait.promise : {score: .95, source: 'cache'}});
  await h.message('RESCAN'); await h.flush();
  assert.equal(calls, 1);
  wait.resolve({score: .95, source: 'api'}); await h.flush();
  assert.equal(calls, 2);
  assert.ok(covered(node));
  assert.equal((await h.message('STATUS')).busy, false);
});

test('threshold changes reuse scores, reveal-all stays paused, and disabling removes covers', async () => {
  const node = new Element('p', passage('threshold'));
  const h = await fixture({nodes: [node], cached: new Map([[node.text, .8]])});
  assert.equal(covered(node), false);
  h.config.threshold = .7; await h.message('CONFIG_CHANGED'); await h.flush();
  assert.ok(covered(node));
  await h.message('REVEAL_ALL');
  h.config.threshold = .6; await h.message('CONFIG_CHANGED'); await h.flush();
  assert.equal(covered(node), false);
  assert.equal((await h.message('STATUS')).paused, true);
  await h.message('RESCAN'); await h.flush();
  assert.ok(covered(node));
  h.config.enabled = false; await h.message('CONFIG_CHANGED'); await h.flush();
  assert.equal(covered(node), false);
  assert.equal(h.detects.length, 0);
});

test('stale cache responses after disable cannot inject covers', async () => {
  const wait = deferred(), node = new Element('p', passage('disable'));
  const h = await fixture({nodes: [node], lookup: () => wait.promise});
  assert.equal(h.detects.length, 0, 'API work waits for its cache probe');
  h.config.enabled = false; await h.message('CONFIG_CHANGED');
  wait.resolve({scores: [.99]}); await h.flush();
  assert.equal(covered(node), false);
  assert.equal(h.detects.length, 0);
});

test('duplicate passages share evaluation and a result is retained after every node disappears', async () => {
  const text = passage('duplicate'), first = new Element('p', text), second = new Element('p', text);
  const wait = deferred();
  const h = await fixture({nodes: [first, second], classify: () => wait.promise});
  assert.equal(h.detects.length, 1);
  assert.equal(h.lookups.flat().length, 1);
  first.remove(); second.remove(); h.mutate(); await h.flush();
  wait.resolve({score: .95, source: 'shared'}); await h.flush();
  assert.equal((await h.message('STATUS')).evaluated, 0);
  h.body.append(first, second); h.mutate(); await h.flush();
  assert.ok(covered(first)); assert.ok(covered(second));
  assert.equal(h.detects.length, 1);
  assert.equal(h.lookups.flat().length, 1);
});

test('a returning cache miss is probed again for scores saved elsewhere', async () => {
  const node = new Element('p', passage('later saved')), cached = new Map();
  const h = await fixture({nodes: [node], cached, limit: 0});
  assert.equal(covered(node), false);
  node.remove(); h.mutate(); await h.flush();
  cached.set(node.text, .99);
  h.body.append(node); h.mutate(); await h.flush();
  assert.ok(covered(node));
  assert.equal(h.lookups.length, 2);
  assert.equal(h.detects.length, 0);
});

test('changing the global rule immediately removes covers and invalidates in-page scores', async () => {
  const node = new Element('p', passage('old cached score')), cached = new Map([[node.text, .99]]);
  const wait = deferred();
  const h = await fixture({nodes: [node], cached, classify: () => wait.promise});
  assert.ok(covered(node));
  cached.clear(); h.config.filterId = 'rule-two';
  await h.message('CONFIG_CHANGED');
  assert.equal(covered(node), false, 'old covers disappear before a new decision arrives');
  await h.flush();
  const requests = h.requests.filter(m => m.type === 'DETECT' || m.type === 'CACHE_LOOKUP');
  assert.equal(requests[0].filterId, 'rule-one');
  assert.ok(requests.slice(1).every(m => m.filterId === 'rule-two'));
  wait.resolve({score: 0, source: 'api'}); await h.flush();
  assert.equal(covered(node), false);
});

test('rule switches discard old pending scores and clear removes all covers', async () => {
  const node = new Element('p', passage('old pending')), wait = deferred();
  let calls = 0;
  const h = await fixture({nodes: [node], classify: () => ++calls === 1 ? wait.promise : {score: 0, source: 'api'}});
  h.config.filterId = 'rule-two'; await h.message('CONFIG_CHANGED'); await h.flush();
  wait.resolve({score: .99, source: 'api'}); await h.flush();
  assert.equal(covered(node), false);
  assert.equal(calls, 2);
  h.config.filterId = null; h.config.configured = false;
  await h.message('CONFIG_CHANGED'); await h.flush();
  assert.equal((await h.message('STATUS')).configured, false);
  assert.equal(h.timers.size, 0);
});

test('short tweets can match a topic while tiny generic interface labels are skipped', async () => {
  const tweet = new Element('div', 'Paris here we come!', {'data-testid': 'tweetText'});
  const label = new Element('p', 'Show replies');
  const h = await fixture({nodes: [tweet, label]});
  assert.deepEqual(h.detects, [tweet.text]);
  assert.ok(covered(tweet)); assert.equal(covered(label), false);
});

test('runs four posts concurrently, fills freed slots, and does not duplicate pending work', async () => {
  const nodes = Array.from({length: 7}, (_, i) => new Element('p', passage(`parallel ${i}`)));
  const waits = nodes.map(() => deferred());
  const h = await fixture({nodes, classify: text => waits[nodes.findIndex(n => n.text === text)].promise});
  assert.equal(h.detects.length, 4);
  h.events.scroll(); h.mutate(); await h.flush();
  assert.equal(h.detects.length, 4);
  waits[2].resolve({score: .95, source: 'api'}); await h.flush();
  assert.ok(covered(nodes[2]), 'completed posts apply without waiting for the slowest post');
  assert.equal(h.detects.length, 5);
  waits.forEach(wait => wait.resolve({score: .95, source: 'api'})); await h.flush();
  assert.equal(h.detects.length, 7);
  assert.equal((await h.message('STATUS')).busy, false);
});

test('parallel work reserves the remaining scan budget', async () => {
  const wait = deferred();
  const h = await fixture({nodes: Array.from({length: 8}, (_, i) => new Element('p', passage(i))),
    limit: 2, classify: () => wait.promise});
  assert.equal(h.detects.length, 2);
  wait.resolve({score: .95, source: 'api'}); await h.flush();
  assert.equal(h.detects.length, 2);
  assert.equal((await h.message('STATUS')).evaluated, 2);
});

test('temporary worker capacity retries without pausing the scan or consuming budget', async () => {
  let attempts = 0;
  const node = new Element('p', passage('capacity'));
  const h = await fixture({nodes: [node], limit: 1, classify: () => ++attempts === 1
    ? {retryAfterMs: 500} : {score: .95, source: 'api'}});
  assert.equal(attempts, 2);
  const state = await h.message('STATUS');
  assert.equal(state.error, '');
  assert.equal(state.evaluated, 1);
  assert.ok(covered(node));
});

test('X adapter classifies and covers the whole article with its text and image', async () => {
  const article = new Element('article', '', {'data-testid': 'tweet'});
  const author = new Element('div', 'Ada @ada', {'data-testid': 'User-Name'});
  const text = new Element('div', 'A photo-only topic', {'data-testid': 'tweetText'});
  const photo = new Element('div', '', {'data-testid': 'tweetPhoto'});
  photo.append(new Element('img', '', {src: 'https://pbs.twimg.com/first.jpg'}));
  article.append(author, text, photo);
  const h = await fixture({nodes: [article], hostname: 'x.com'});
  assert.equal(h.detectItems.length, 1);
  assert.equal(h.detectItems[0].text, 'Platform: X Author: Ada @ada Post: A photo-only topic');
  assert.deepEqual([...h.detectItems[0].images], ['https://pbs.twimg.com/first.jpg']);
  assert.equal(covered(article), true);
  assert.equal(covered(text), false);
});

test('nested Reddit selectors produce one whole-post evaluation and cover', async () => {
  const container = new Element('div', '', {'data-testid': 'post-container'});
  const post = new Element('shreddit-post', '', {
    'post-title': 'One post', author: 'alice', 'subreddit-prefixed-name': 'r/examples'
  });
  container.append(post);
  const h = await fixture({nodes: [container], hostname: 'reddit.com'});
  assert.equal(h.detectItems.length, 1);
  assert.match(h.detectItems[0].text, /Platform: Reddit/);
  assert.equal(covered(container), true);
  assert.equal(covered(post), false);
});

test('long Reddit posts are truncated for classification instead of skipped', async () => {
  const post = new Element('shreddit-post', '', {'post-title': 'A'.repeat(4500)});
  const h = await fixture({nodes: [post], hostname: 'reddit.com'});
  assert.equal(h.detectItems.length, 1);
  assert.equal(h.detectItems[0].text.length, 4000);
  assert.equal(covered(post), true);
});

test('changing only an X image URL invalidates the item and evaluates it again', async () => {
  const article = new Element('article', '', {'data-testid': 'tweet'});
  const text = new Element('div', 'Same post text', {'data-testid': 'tweetText'});
  const photo = new Element('div', '', {'data-testid': 'tweetPhoto'});
  const image = new Element('img', '', {src: 'https://pbs.twimg.com/first.jpg'});
  photo.append(image); article.append(text, photo);
  const h = await fixture({nodes: [article], hostname: 'x.com'});
  image.attrs.src = 'https://pbs.twimg.com/second.jpg';
  h.mutate(image, 'attributes'); await h.flush();
  assert.equal(h.detectItems.length, 2);
  assert.equal(h.detectItems[0].text, h.detectItems[1].text);
  assert.deepEqual(h.detectItems.map(item => [...item.images]), [
    ['https://pbs.twimg.com/first.jpg'], ['https://pbs.twimg.com/second.jpg']
  ]);
  assert.equal(covered(article), true);
});

test('image URL changes do not invalidate text-only page scores', async () => {
  const article = new Element('article', '', {'data-testid': 'tweet'});
  const text = new Element('div', 'Same post text', {'data-testid': 'tweetText'});
  const photo = new Element('div', '', {'data-testid': 'tweetPhoto'});
  const image = new Element('img', '', {src: 'https://pbs.twimg.com/first.jpg'});
  photo.append(image); article.append(text, photo);
  const h = await fixture({nodes: [article], hostname: 'x.com', visionEnabled: false});
  image.attrs.src = 'https://pbs.twimg.com/second.jpg';
  h.mutate(image, 'attributes'); await h.flush();
  assert.equal(h.detectItems.length, 1);
  assert.deepEqual([...h.detectItems[0].images], []);
});

test('changing vision availability invalidates page-memory media scores', async () => {
  const article = new Element('article', '', {'data-testid': 'tweet'});
  const text = new Element('div', 'Same post text', {'data-testid': 'tweetText'});
  const photo = new Element('div', '', {'data-testid': 'tweetPhoto'});
  photo.append(new Element('img', '', {src: 'https://pbs.twimg.com/first.jpg'}));
  article.append(text, photo);
  const h = await fixture({nodes: [article], hostname: 'x.com'});
  assert.equal(h.detectItems.length, 1);
  h.config.visionEnabled = false;
  await h.message('CONFIG_CHANGED'); await h.flush();
  assert.equal(h.detectItems.length, 2);
});

test('observes media source changes', async () => {
  const h = await fixture({hostname: 'x.com'});
  assert.ok(h.observerOptions.attributeFilter.includes('src'));
  assert.ok(h.observerOptions.attributeFilter.includes('alt'));
});
