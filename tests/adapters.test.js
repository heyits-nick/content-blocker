import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';

const source = await readFile(new URL('../extension/adapters.js', import.meta.url), 'utf8');

class Element {
  constructor({text = '', attrs = {}, props = {}, matches = [], queries = {}, closest = []} = {}) {
    this.innerText = text;
    this.textContent = text;
    this.attrs = attrs;
    this.queries = queries;
    this.matching = new Set(matches);
    this.ancestors = new Set(closest);
    Object.assign(this, props);
  }
  getAttribute(name) { return this.attrs[name] || null; }
  querySelectorAll(selector) { return this.queries[selector] || []; }
  matches(selector) { return this.matching.has(selector); }
  closest(selector) { return this.ancestors.has(selector) ? this : null; }
}

const context = {URL};
vm.runInNewContext(source, context);
const adapters = context.__contentBlockerAdapters;

test('routes supported hosts without matching lookalike domains', () => {
  assert.equal(adapters.forHost('x.com').selector, 'article[data-testid="tweet"]');
  assert.equal(adapters.forHost('mobile.twitter.com').selector, 'article[data-testid="tweet"]');
  assert.equal(adapters.forHost('www.reddit.com').selector, 'shreddit-post, [data-testid="post-container"], .thing.link');
  assert.equal(adapters.forHost('notreddit.com'), null);
});

test('extracts normalized X text and four unique tweet media URLs', () => {
  const photo = url => new Element({props: {currentSrc: url}});
  const node = new Element({queries: {
    '[data-testid="User-Name"]': [new Element({text: '  Ada   @ada  '})],
    '[data-testid="tweetText"]': [new Element({text: ' First\n\nthought '}), new Element({text: 'Quoted   thought'})],
    '[data-testid="tweetPhoto"] img': [
      photo('https://pbs.twimg.com/one.jpg'), photo('https://pbs.twimg.com/one.jpg'),
      photo('data:image/png;base64,no'), photo('https://pbs.twimg.com/two.jpg'),
      photo('https://pbs.twimg.com/three.jpg'), photo('https://pbs.twimg.com/five.jpg')
    ],
    'video[poster]': [new Element({props: {poster: 'https://pbs.twimg.com/four.jpg'}})]
  }});
  const result = adapters.forHost('www.x.com').extract(node);
  assert.equal(result.text, 'Platform: X\nAuthor: Ada @ada\nPost: First thought Quoted thought');
  assert.deepEqual([...result.images], [
    'https://pbs.twimg.com/one.jpg', 'https://pbs.twimg.com/two.jpg',
    'https://pbs.twimg.com/three.jpg', 'https://pbs.twimg.com/five.jpg'
  ]);
});

test('keeps stable X author links while excluding the relative timestamp', () => {
  const profile = new Element({text: 'Ada'}), handle = new Element({text: '@ada'});
  const timestamp = new Element({text: '2h', queries: {time: [new Element({text: '2h'})]}});
  const author = new Element({text: 'Ada @ada · 2h', queries: {a: [profile, handle, timestamp]}});
  const node = new Element({queries: {
    '[data-testid="User-Name"]': [author], '[data-testid="tweetText"]': [new Element({text: 'Hello'})],
    '[data-testid="tweetPhoto"] img': [], 'video[poster]': []
  }});
  assert.equal(adapters.forHost('x.com').extract(node).text, 'Platform: X\nAuthor: Ada @ada\nPost: Hello');
});

test('skips unsupported image formats and can use a supported fallback source', () => {
  const node = new Element({queries: {
    '[data-testid="User-Name"]': [], '[data-testid="tweetText"]': [],
    '[data-testid="tweetPhoto"] img': [
      new Element({props: {currentSrc: 'https://pbs.twimg.com/image.avif', src: 'https://pbs.twimg.com/image.jpg'}}),
      new Element({props: {src: 'https://pbs.twimg.com/animation.gif'}})
    ],
    'video[poster]': []
  }});
  assert.deepEqual([...adapters.forHost('x.com').extract(node).images], ['https://pbs.twimg.com/image.jpg']);
});

test('extracts shreddit metadata and post media while excluding avatars and icons', () => {
  const body = new Element({text: '  A long\n post body.  '});
  const mediaUrl = 'https://preview.redd.it/post.jpg?width=640&format=pjpg&auto=webp&s=abc';
  const media = new Element({props: {src: mediaUrl}});
  const avatar = new Element({props: {src: 'https://styles.redditmedia.com/profileIcon_ab.png'}});
  const icon = new Element({attrs: {alt: 'Subreddit icon'}, props: {src: 'https://example.com/icon.png'}});
  const duplicate = new Element({props: {currentSrc: mediaUrl}});
  const flair = new Element({props: {src: 'https://emoji.redditmedia.com/flair.png'}});
  const post = new Element({
    attrs: {
      'post-title': '  Example   title ', author: 'alice',
      'subreddit-prefixed-name': 'r/examples', 'content-href': 'https://i.redd.it/original.jpg'
    },
    matches: ['shreddit-post'],
    queries: {
      '[slot="text-body"]': [body], '[data-click-id="text"]': [], '[data-testid="post-content"]': [],
      img: [avatar, icon, flair, media, duplicate], video: [new Element({props: {poster: 'https://v.redd.it/poster.jpg'}})],
      'video source': []
    }
  });
  const result = adapters.forHost('reddit.com').extract(post);
  assert.equal(result.text, 'Platform: Reddit\nTitle: Example title\nBody: A long post body.\nAuthor: alice\nCommunity: r/examples');
  assert.deepEqual([...result.images], [
    'https://i.redd.it/original.jpg', mediaUrl, 'https://v.redd.it/poster.jpg'
  ]);
});

test('supports Reddit data-testid containers with visible metadata fallbacks', () => {
  const queries = {
    'shreddit-post': [], '[slot="title"]': [], '[data-testid="post-title"]': [], h1: [], h2: [],
    h3: [new Element({text: 'Fallback title'})], '[slot="text-body"]': [],
    '[data-click-id="text"]': [new Element({text: 'Fallback body'})], '[data-testid="post-content"]': [],
    '[data-testid="post_author_link"]': [new Element({text: 'u/bob'})], 'a[data-click-id="user"]': [],
    '[data-testid="subreddit-name"]': [], 'a[data-click-id="subreddit"]': [new Element({text: 'r/testing'})],
    img: [], video: [], 'video source': []
  };
  const result = adapters.forHost('old.reddit.com').extract(new Element({queries}));
  assert.equal(result.text, 'Platform: Reddit\nTitle: Fallback title\nBody: Fallback body\nAuthor: u/bob\nCommunity: r/testing');
  assert.deepEqual([...result.images], []);
});

test('extracts classic old Reddit posts', () => {
  const queries = {
    '[slot="title"]': [], '[data-testid="post-title"]': [], 'a.title': [new Element({text: 'Classic title'})],
    h1: [], h2: [], h3: [], '[slot="text-body"]': [], '[data-click-id="text"]': [],
    '[data-testid="post-content"]': [], '.usertext-body': [new Element({text: 'Classic body'})],
    '[data-testid="post_author_link"]': [], 'a[data-click-id="user"]': [], '.author': [new Element({text: 'u/classic'})],
    '[data-testid="subreddit-name"]': [], 'a[data-click-id="subreddit"]': [], '.subreddit': [new Element({text: 'r/classic'})],
    img: [], video: []
  };
  const post = new Element({attrs: {'data-url': 'https://i.redd.it/classic.jpg'}, matches: ['.thing.link'], queries});
  const result = adapters.forHost('old.reddit.com').extract(post);
  assert.equal(result.text, 'Platform: Reddit\nTitle: Classic title\nBody: Classic body\nAuthor: u/classic\nCommunity: r/classic');
  assert.deepEqual([...result.images], ['https://i.redd.it/classic.jpg']);
});

test('image-only X and Reddit posts retain a platform label for classification', () => {
  const x = new Element({queries: {
    '[data-testid="User-Name"]': [], '[data-testid="tweetText"]': [],
    '[data-testid="tweetPhoto"] img': [new Element({props: {src: 'https://pbs.twimg.com/image.jpg'}})],
    'video[poster]': []
  }});
  const reddit = new Element({matches: ['shreddit-post'], queries: {
    '[slot="title"]': [], '[data-testid="post-title"]': [], h1: [], h2: [], h3: [],
    '[slot="text-body"]': [], '[data-click-id="text"]': [], '[data-testid="post-content"]': [],
    '[data-testid="post_author_link"]': [], 'a[data-click-id="user"]': [],
    '[data-testid="subreddit-name"]': [], 'a[data-click-id="subreddit"]': [],
    img: [new Element({props: {src: 'https://preview.redd.it/image.jpg'}})], video: [], 'video source': []
  }});
  const xItem = adapters.forHost('x.com').extract(x);
  assert.equal(xItem.text, 'Platform: X');
  assert.deepEqual([...xItem.images], ['https://pbs.twimg.com/image.jpg']);
  const redditItem = adapters.forHost('reddit.com').extract(reddit);
  assert.equal(redditItem.text, 'Platform: Reddit');
  assert.deepEqual([...redditItem.images], ['https://preview.redd.it/image.jpg']);
});
