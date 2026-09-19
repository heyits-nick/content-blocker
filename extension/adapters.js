(() => {
  const SUPPORTED_IMAGE_FORMATS = new Set(['jpg', 'jpeg', 'pjpg', 'png', 'webp']);
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
  const attr = (node, name) => clean(node?.getAttribute?.(name));
  const all = (node, selector) => [...(node?.querySelectorAll?.(selector) || [])];
  const firstText = (node, selectors) => {
    for (const selector of selectors) {
      for (const item of all(node, selector)) {
        const value = clean(item.innerText || item.textContent);
        if (value) return value;
      }
    }
    return '';
  };
  const lines = entries => {
    const seen = new Set();
    return entries.flatMap(([label, value]) => {
      value = clean(value);
      const line = `${label}: ${value}`;
      if (!value || seen.has(line)) return [];
      seen.add(line);
      return [line];
    }).join('\n');
  };
  const addUrl = (urls, value) => {
    value = clean(value);
    if (!value || value.length > 4096) return false;
    let url;
    try { url = new URL(value); } catch { return false; }
    if (url.protocol !== 'https:' || url.username || url.password || urls.length >= 4) return false;
    const extension = url.pathname.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
    const format = url.searchParams.get('format')?.toLowerCase();
    if ((extension && !SUPPORTED_IMAGE_FORMATS.has(extension)) ||
        (format && !SUPPORTED_IMAGE_FORMATS.has(format))) return false;
    url.hash = '';
    if (!urls.includes(url.href)) urls.push(url.href);
    return true;
  };
  const imageUrl = image => clean(image?.currentSrc || image?.src || image?.getAttribute?.('src'));
  const addImage = (urls, image) => {
    for (const value of [image?.currentSrc, image?.src, image?.getAttribute?.('src')]) {
      if (addUrl(urls, value)) return;
    }
  };
  const posterUrl = video => clean(video?.poster || video?.getAttribute?.('poster'));
  const xAuthor = node => {
    const stable = all(node, 'a').filter(link => !all(link, 'time').length)
      .map(link => clean(link.innerText || link.textContent)).filter(Boolean);
    return stable.length ? [...new Set(stable)].join(' ') : clean(node.innerText || node.textContent);
  };

  const x = {
    selector: 'article[data-testid="tweet"]',
    extract(node) {
      const authors = all(node, '[data-testid="User-Name"]').map(xAuthor);
      const posts = all(node, '[data-testid="tweetText"]').map(item => clean(item.innerText || item.textContent));
      const photos = all(node, '[data-testid="tweetPhoto"] img');
      const images = [], alt = [];
      for (const image of photos) {
        addImage(images, image);
        const text = attr(image, 'alt');
        if (text && !alt.includes(text)) alt.push(text);
      }
      for (const video of all(node, 'video[poster]')) addUrl(images, posterUrl(video));
      return {text: lines([
        ['Platform', 'X'],
        ['Author', [...new Set(authors.filter(Boolean))].join(' | ')],
        ['Post', [...new Set(posts.filter(Boolean))].join('\n')],
        ['Image alt text', alt.join(' | ')]
      ]), images};
    }
  };

  const reddit = {
    selector: 'shreddit-post, [data-testid="post-container"], .thing.link',
    extract(node) {
      const post = node.matches?.('shreddit-post') || node.matches?.('.thing.link') ? node :
        all(node, 'shreddit-post')[0] || all(node, '.thing.link')[0] || node;
      const title = attr(post, 'post-title') || firstText(post, ['[slot="title"]', '[data-testid="post-title"]', 'a.title', 'h1', 'h2', 'h3']);
      const body = firstText(post, ['[slot="text-body"]', '[data-click-id="text"]', '[data-testid="post-content"]', '.usertext-body']);
      const author = attr(post, 'author') || firstText(post, ['[data-testid="post_author_link"]', 'a[data-click-id="user"]', '.author']);
      const subreddit = attr(post, 'subreddit-prefixed-name') || attr(post, 'subreddit-name') ||
        firstText(post, ['[data-testid="subreddit-name"]', 'a[data-click-id="subreddit"]', '.subreddit']);
      const images = [], alt = [];
      const contentHref = attr(post, 'content-href') || attr(post, 'data-url');
      if (/\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(contentHref)) addUrl(images, contentHref);
      for (const image of all(post, 'img')) {
        const url = imageUrl(image);
        const imageAlt = attr(image, 'alt');
        const hint = `${imageAlt} ${attr(image, 'data-testid')} ${attr(image, 'slot')} ${attr(image, 'class')}`;
        const decorative = /\b(?:avatar|icon|award|badge|emoji|flair)\b/i.test(hint) ||
          image.closest?.('faceplate-avatar, shreddit-post-author, [data-testid*="avatar"], [data-testid*="icon"], [data-testid*="flair"], [slot*="avatar"], [slot*="icon"], [class*="flair"]') ||
          /^https?:\/\/(?:www\.)?redditstatic\.com\/avatars\//i.test(url) ||
          /^https?:\/\/styles\.redditmedia\.com\/.*(?:profileIcon|communityIcon)/i.test(url) ||
          /^https?:\/\/emoji\.redditmedia\.com\//i.test(url);
        if (!decorative) {
          addImage(images, image);
          if (imageAlt && !alt.includes(imageAlt)) alt.push(imageAlt);
        }
      }
      for (const video of all(post, 'video')) addUrl(images, posterUrl(video));
      return {text: lines([
        ['Platform', 'Reddit'], ['Title', title], ['Body', body], ['Author', author], ['Community', subreddit],
        ['Image alt text', alt.join(' | ')]
      ]), images};
    }
  };

  const belongsTo = (host, domain) => host === domain || host.endsWith(`.${domain}`);
  globalThis.__contentBlockerAdapters = {
    forHost(hostname) {
      const host = clean(hostname).toLowerCase().replace(/\.$/, '');
      if (belongsTo(host, 'x.com') || belongsTo(host, 'twitter.com')) return x;
      if (belongsTo(host, 'reddit.com')) return reddit;
      return null;
    }
  };
})();
