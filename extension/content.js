(() => {
  if (globalThis.__slopShield) return;
  globalThis.__slopShield = true;
  const adapter = globalThis.__contentBlockerAdapters?.forHost(globalThis.location?.hostname || '');
  const SELECTOR = adapter?.selector || 'p, li, blockquote, [data-testid="tweetText"], [data-ad-preview="message"], .md > div, div[dir="auto"]';
  const EXCLUDE = 'nav, header, footer, aside, form, input, textarea, select, button, pre, code, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"], [aria-hidden="true"], [hidden], [data-slop-shield]';
  const MAX = 10000;
  const CONCURRENCY = 4;
  let config = {enabled: false, configured: false, threshold: .85, limit: 120, filterId: null, visionEnabled: false};
  let epoch = 0, configRequest = 0, lookupBusy = false, error = '', imageError = '', timer, observer, paused = false, checked = 0, evaluated = 0;
  const inFlight = new Set(), imageInFlight = new Set(), textScores = new Map();
  const records = new Map(), scores = new Map(), probed = new Map(), pending = new Map();
  const lookupPending = new Map(), lookupQueue = new Set(), checkedTexts = new Map();
  const send = async m => { const r = await chrome.runtime.sendMessage(m); if (r?.error) throw new Error(r.error); return r; };
  const textOf = node => (node.innerText || '').replace(/\s+/g, ' ').trim();
  const itemOf = node => {
    const item = adapter ? adapter.extract(node) : {text: textOf(node), images: []};
    if (!item || typeof item.text !== 'string' || !Array.isArray(item.images)) return null;
    const normalized = item.text.replace(/\s+/g, ' ').trim();
    const text = adapter ? normalized.slice(0, 4000) : normalized;
    const images = config.visionEnabled
      ? [...new Set(item.images.filter(url => typeof url === 'string'))].slice(0, 4)
      : [];
    return {text, images};
  };
  const keyOf = item => JSON.stringify(item);
  const remember = (map, key, value) => {
    map.delete(key); map.set(key, value);
    if (map.size > MAX) map.delete(map.keys().next().value);
  };
  const active = () => config.enabled && config.configured && !paused;
  const eligible = node => {
    if (!node.isConnected || node.closest(EXCLUDE)) return false;
    if (!adapter && (node.closest('a, button, [role="button"]') ||
        node.querySelector('input, textarea, [contenteditable]:not([contenteditable="false"]), img, video, iframe'))) return false;
    if (['hidden', 'collapse'].includes(getComputedStyle(node).visibility)) return false;
    for (let p = node; p && p.nodeType === 1; p = p.parentElement)
      if (getComputedStyle(p).display === 'none') return false;
    const r = node.getBoundingClientRect();
    return r.width > 30 && r.height > 12;
  };
  const valid = (node, key) => {
    if (!eligible(node)) return false;
    const item = itemOf(node);
    return !!item && keyOf(item) === key;
  };
  const distance = node => {
    const r = node.getBoundingClientRect();
    return Math.max(0, r.top - innerHeight, -r.bottom) + Math.max(0, r.left - innerWidth, -r.right);
  };
  const nearby = node => distance(node) <= innerHeight * 2;
  const status = () => ({enabled: config.enabled, configured: config.configured, busy: inFlight.size + imageInFlight.size > 0,
    textPending: inFlight.size, imagePending: imageInFlight.size, error, imageError, paused, checked,
    evaluated, covered: [...records.values()].filter(r => r.host && r.node.isConnected).length,
    limit: evaluated >= config.limit});
  const markChecked = key => {
    if (!checkedTexts.has(key)) checked++;
    remember(checkedTexts, key, true);
  };

  function uncover(record) {
    record.host?.remove(); record.host = null;
    if (record.position && record.node.style.position === 'relative') {
      if (record.position.value) record.node.style.setProperty('position', record.position.value, record.position.priority);
      else record.node.style.removeProperty('position');
    }
    record.position = null;
  }
  function cover(record) {
    if (record.host || record.revealed || record.score < config.threshold || !active() || !valid(record.node, record.key)) return;
    const node = record.node;
    if (getComputedStyle(node).position === 'static') {
      record.position = {value: node.style.getPropertyValue('position'), priority: node.style.getPropertyPriority('position')};
      node.style.setProperty('position', 'relative', 'important');
    }
    const host = document.createElement('span');
    host.dataset.slopShield = 'cover';
    host.style.cssText = 'all:initial!important;position:absolute!important;inset:0!important;display:block!important;z-index:2!important;background:#fff!important;border-radius:4px!important;min-height:0!important;box-sizing:border-box!important;';
    const shadow = host.attachShadow({mode: 'closed'});
    const style = document.createElement('style');
    style.textContent = `:host{color-scheme:light}button{appearance:none;box-sizing:border-box;position:absolute;inset:0;width:100%;height:100%;background:#fff;color:#656760;border:1px solid #e6e7e1;border-radius:4px;display:flex;align-items:center;justify-content:center;gap:9px;font:11px/1.3 system-ui,sans-serif;letter-spacing:.02em;cursor:pointer;overflow:hidden;padding:3px 8px}button:hover{border-color:#b3b7a9;color:#292c23}button:focus-visible{outline:3px solid #57743b;outline-offset:2px}.dot{width:6px;height:6px;background:#a8b79a;border-radius:50%;flex-shrink:0}small{font:inherit;color:#91948a}`;
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', `Reveal content matching your filter. Match score ${Math.round(record.score * 100)} out of 100.`);
    button.title = 'Click to reveal. Content matches can be wrong.';
    const dot = document.createElement('span'); dot.className = 'dot';
    const label = document.createElement('span'); label.textContent = 'Hidden by your filter';
    const hint = document.createElement('small'); hint.textContent = '· reveal';
    button.append(dot, label, hint);
    button.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); record.revealed = true; uncover(record); });
    shadow.append(style, button);
    record.host = host;
    node.append(host);
  }
  function clean() {
    for (const [node, record] of records) {
      if (!valid(node, record.key)) { uncover(record); records.delete(node); }
      else if (record.host && record.host.parentElement !== node) {
        record.host = null; cover(record);
      }
    }
  }
  function apply(node, key, item, score) {
    if (!active() || !valid(node, key)) return;
    let record = records.get(node);
    if (record?.key === key && record.score === score) return;
    const revealed = record?.key === key && record.revealed;
    if (record) uncover(record);
    record = {node, key, item, score, revealed: !!revealed, host: null, position: null};
    records.set(node, record);
    markChecked(key);
    cover(record);
  }
  function discover() {
    if (!active()) return;
    // Discovery and cached covers continue while DETECT is busy or its budget
    // is exhausted. Feed nodes are temporary; the text score cache is not.
    clean(); pending.clear(); lookupQueue.clear();
    for (const node of document.querySelectorAll(SELECTOR)) {
      if (adapter && node.parentElement?.closest(SELECTOR)) continue;
      if (!adapter && node.closest('[data-testid="tweetText"]') && !node.matches('[data-testid="tweetText"]')) continue;
      if (!adapter && node.querySelector(SELECTOR) && !node.matches('[data-testid="tweetText"]')) continue;
      if (!nearby(node) || !eligible(node)) continue;
      const item = itemOf(node);
      if (!item) continue;
      const {text} = item;
      // Topic preferences can match short tweets; generic page fragments still
      // need enough text to avoid spending requests on tiny interface labels.
      if (text.length < (adapter || node.matches('[data-testid="tweetText"]') ? 1 : 20) || text.length > 4000) continue;
      const key = keyOf(item);
      if (records.get(node)?.key === key) continue;
      if (scores.has(key)) {
        const score = scores.get(key);
        remember(scores, key, score);
        apply(node, key, item, score); continue;
      }
      if ((!pending.has(key) && pending.size < MAX) || (pending.has(key) && distance(node) < distance(pending.get(key).node))) pending.set(key, {node, item});
      if (pending.has(key) && !probed.has(key) && !lookupPending.has(key) && lookupQueue.size < MAX) lookupQueue.add(key);
    }
    // A miss belongs to the mounted page, not the lifetime of a text passage.
    // Reinserted passages can have gained a persistent score in another tab.
    for (const text of probed.keys()) if (!pending.has(text) && !lookupPending.has(text)) probed.delete(text);
    flushLookup(); detect();
  }
  function flushLookup() {
    if (lookupBusy || !active() || !lookupQueue.size) return;
    lookupBusy = true;
    const keys = [...lookupQueue].sort((a, b) => distance(pending.get(a).node) - distance(pending.get(b).node)).slice(0, 64);
    const version = epoch;
    for (const key of keys) { lookupQueue.delete(key); lookupPending.set(key, version); }
    send({type: 'CACHE_LOOKUP', items: keys.map(key => pending.get(key).item), filterId: config.filterId}).then(async response => {
      if (version !== epoch || !active()) return;
      if (response?.stale) { await configure(); return; }
      const values = response?.scores;
      if (!Array.isArray(values) || values.length !== keys.length) {
        keys.forEach(key => remember(probed, key, true));
        return;
      }
      keys.forEach((key, i) => {
        remember(probed, key, true);
        const textScore = response.textScores?.[i];
        if (Number.isFinite(textScore) && textScore >= 0 && textScore <= 1) {
          remember(textScores, key, textScore); markChecked(key);
        }
        if (Number.isFinite(values[i]) && values[i] >= 0 && values[i] <= 1) {
          remember(scores, key, values[i]); markChecked(key);
        }
      });
    }).catch(() => {
      if (version === epoch) keys.forEach(key => remember(probed, key, true));
    }).finally(() => {
      keys.forEach(key => { if (lookupPending.get(key) === version) lookupPending.delete(key); });
      lookupBusy = false;
      schedule();
    });
  }
  function detect() {
    if (!active() || error || document.hidden) return;
    const choices = [...pending].filter(([key, candidate]) => !inFlight.has(key) && !imageInFlight.has(key) && probed.has(key) && !lookupPending.has(key) && !scores.has(key) && nearby(candidate.node) && valid(candidate.node, key));
    if (!choices.length) return;
    choices.sort((a, b) => distance(a[1].node) - distance(b[1].node));
    for (const stage of ['text', 'images']) {
      if (stage === 'images' && imageError) continue;
      const running = stage === 'images' ? imageInFlight : inFlight;
      const slots = Math.min(CONCURRENCY - running.size, config.limit - evaluated - inFlight.size - imageInFlight.size);
      if (slots <= 0) continue;
      const ready = choices.filter(([key]) => stage === 'images' ? textScores.has(key) : !textScores.has(key));
      for (const [key, candidate] of ready.slice(0, slots)) evaluate(key, candidate, stage);
    }
  }
  async function evaluate(key, candidate, stage) {
    const running = stage === 'images' ? imageInFlight : inFlight;
    running.add(key);
    const version = epoch;
    try {
      const response = await send({type: stage === 'images' ? 'DETECT_IMAGES' : 'DETECT', item: candidate.item, filterId: config.filterId});
      if (version !== epoch || !active()) return;
      if (response?.stale) { await configure(); return; }
      if (response?.retryAfterMs) {
        // Keep this slot reserved while another tab uses the shared capacity.
        await new Promise(resolve => setTimeout(resolve, response.retryAfterMs));
        return;
      }
      if (response?.needsText) { textScores.delete(key); return; }
      if (!Number.isFinite(response?.score) || response.score < 0 || response.score > 1) throw new Error('Invalid score from Jev.');
      if (stage === 'text') remember(textScores, key, response.score);
      if (!response.needsVision) {
        remember(scores, key, response.score);
        apply(candidate.node, key, candidate.item, response.score);
      }
      markChecked(key);
      if (response.source === 'api') evaluated++;
    } catch (e) {
      if (version === epoch) {
        if (stage === 'images') imageError = e.message || 'Unable to analyze images.';
        else error = e.message || 'Unable to reach Jev.';
      }
    }
    finally { running.delete(key); schedule(); }
  }
  function schedule() {
    if (timer || !active()) return;
    // Coalesce events without resetting the timer on every scroll/mutation.
    timer = setTimeout(() => { timer = null; discover(); }, 50);
  }
  function reset() {
    epoch++; error = ''; imageError = ''; checked = 0; evaluated = 0; paused = false;
    clearTimeout(timer); timer = null;
    for (const record of records.values()) uncover(record);
    records.clear(); pending.clear(); lookupQueue.clear(); lookupPending.clear(); checkedTexts.clear(); probed.clear();
  }
  async function configure() {
    const request = ++configRequest;
    try {
      const next = await send({type: 'CONFIG'});
      if (request !== configRequest) return;
      if (next.filterId !== config.filterId || next.visionEnabled !== config.visionEnabled || next.threshold !== config.threshold) {
        // Scores/reveal decisions are meaningful only under the same rule and
        // the same text-only or media-aware classification pipeline.
        // The persistent worker cache keeps older rule scores separately.
        const wasPaused = paused && next.filterId === config.filterId;
        reset(); scores.clear(); textScores.clear(); paused = wasPaused;
      }
      epoch++; error = ''; imageError = ''; config = next;
      lookupQueue.clear(); lookupPending.clear(); probed.clear();
      if (!config.enabled || !config.configured) { observer?.disconnect(); reset(); return; }
      for (const record of records.values()) { uncover(record); if (!paused) cover(record); }
      observer ||= new MutationObserver(mutations => {
        const relevant = mutations.some(m => !m.target.closest?.('[data-slop-shield]') &&
          !(m.type === 'childList' && [...m.addedNodes, ...m.removedNodes].every(n => n.nodeType === 1 && n.hasAttribute('data-slop-shield'))));
        if (relevant) schedule();
      });
      observer.observe(document.body, {subtree: true, childList: true, characterData: true,
        attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'class', 'style', 'contenteditable', 'role',
          'data-testid', 'dir', 'src', 'srcset', 'alt', 'poster', 'content-href', 'post-title', 'author',
          'subreddit-prefixed-name', 'subreddit-name']});
      schedule();
    } catch (e) { if (request === configRequest) error = e.message; }
  }
  chrome.runtime.onMessage.addListener((m, _sender, respond) => {
    if (m.type === 'STATUS') { clean(); respond(status()); }
    if (m.type === 'CONFIG_CHANGED') { configure().then(() => respond(status())); return true; }
    if (m.type === 'RESCAN') { reset(); schedule(); respond(status()); }
    if (m.type === 'REVEAL_ALL') {
      epoch++; paused = true; clearTimeout(timer); timer = null;
      for (const record of records.values()) { record.revealed = true; uncover(record); }
      respond(status());
    }
  });
  addEventListener('scroll', schedule, {passive: true, capture: true});
  addEventListener('resize', schedule, {passive: true});
  document.addEventListener('visibilitychange', schedule);
  configure();
})();
