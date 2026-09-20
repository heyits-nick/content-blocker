import {detect, buildRequest, normalizePassage, normalizeQuestion, MODEL} from './jev.js';
import {compileInstruction, normalizeInstruction, RULE_VERSION} from './rule-compiler.js';
import {describeImages, VISION_MODEL, VISION_PIPELINE_VERSION} from './vision.js';
import {ScoreCache} from './score-cache.js';
import {RequestLog, redact, responsePreview} from './request-log.js';

const defaults = {apiKey: '', openaiApiKey: '', imageDescriptions: false, filter: null, threshold: 0.85, sites: []};
const ready = chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
const sessionReady = chrome.storage.session.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'});
const log = new RequestLog({
  get: async key => { await sessionReady; return chrome.storage.session.get(key); },
  set: async values => { await sessionReady; return chrome.storage.session.set(values); }
});
const cache = new ScoreCache({
  get: async key => { await ready; return chrome.storage.local.get(key); },
  set: async values => { await ready; return chrome.storage.local.set(values); }
});
const network = new Map();
const active = new Set();
const quotas = new Map();
const VISION_CACHE_KEY = 'visualDescriptionsV1';
const descriptions = new Map();
let descriptionWrites = Promise.resolve();
const descriptionsReady = sessionReady.then(async () => {
  const stored = (await chrome.storage.session.get(VISION_CACHE_KEY))[VISION_CACHE_KEY];
  if (Array.isArray(stored)) for (const entry of stored.slice(-256)) {
    if (Array.isArray(entry) && /^[a-f0-9]{64}$/.test(entry[0]) && typeof entry[1] === 'string' &&
        entry[1].length > 0 && entry[1].length <= 1000) descriptions.set(entry[0], entry[1]);
  }
}).catch(() => {});
const CONTENT_SCRIPTS = ['adapters.js', 'content.js'];
let revision = 0;
let instructionRevision = 0, compiler = null, settingsWrites = Promise.resolve();
const read = async () => {
  await ready;
  const s = {...defaults, ...await chrome.storage.local.get(Object.keys(defaults))};
  // An old installation has no custom filter. Never silently keep blocking slop.
  if (s.filter) {
    try {
      if (!/^[a-f0-9]{64}$/.test(s.filter.id) || typeof s.filter.summary !== 'string') throw new Error('Invalid filter');
      normalizeInstruction(s.filter.instruction); normalizeQuestion(s.filter.question);
    } catch { s.filter = null; }
  }
  return s;
};
const publicSettings = s => ({configured: !!s.apiKey, openaiConfigured: !!s.openaiApiKey,
  imageDescriptions: s.imageDescriptions === true,
  filterReady: !!s.filter, instruction: s.filter?.instruction || '', filterSummary: s.filter?.summary || '',
  filterId: s.filter?.id || null, threshold: s.threshold, sites: s.sites});
const publicConfig = (s, origin) => ({configured: !!s.apiKey && !!s.filter, threshold: s.threshold,
  enabled: s.sites.includes(origin), filterId: s.filter?.id || null,
  visionEnabled: !!s.openaiApiKey && s.imageDescriptions === true, limit: 120});
const originOf = (url) => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };
const trusted = (sender) => sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL(''));
const pattern = (origin) => { const u = new URL(origin); return `${u.protocol}//${u.hostname}/*`; };
const hash = async (text) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), x => x.toString(16).padStart(2, '0')).join('');
const normalizeImages = value => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 4) throw new Error('Invalid post images.');
  const images = [];
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length > 4096) throw new Error('Invalid post image URL.');
    let url;
    try { url = new URL(raw); } catch { throw new Error('Invalid post image URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid post image URL.');
    if (!images.includes(url.href)) images.push(url.href);
  }
  return images;
};
const normalizeItem = value => {
  if (typeof value === 'string') return {text: normalizePassage(value), images: []};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid post.');
  return {text: normalizePassage(value.text), images: normalizeImages(value.images)};
};
const messageItems = message => {
  if (Array.isArray(message.items)) return message.items.map(normalizeItem);
  if (Array.isArray(message.texts)) return message.texts.map(normalizeItem);
  throw new Error('Invalid cache lookup.');
};
// Text-only requests keep their original fingerprints. Media requests include
// the visual model and URLs so changing either cannot reuse an older verdict.
const passageKey = (item, question, useVision) => useVision
  ? hash(JSON.stringify({model: MODEL, visionModel: VISION_MODEL, visionPipeline: VISION_PIPELINE_VERSION, item, question}))
  : hash(JSON.stringify(buildRequest(item.text, question)));
const passageWithVision = (text, description) => {
  const visual = description.replace(/\s+/g, ' ').trim().slice(0, 1200);
  const suffix = ` Visual description: ${visual}`;
  return normalizePassage(`${text.slice(0, 4000 - suffix.length)}${suffix}`);
};

async function describeCached(images, apiKey, signal) {
  const key = await hash(JSON.stringify({model: VISION_MODEL, version: VISION_PIPELINE_VERSION, images}));
  await descriptionsReady;
  if (descriptions.has(key)) {
    const description = descriptions.get(key);
    descriptions.delete(key); descriptions.set(key, description);
    return {description, source: 'cache'};
  }
  const description = await describeImages(images, apiKey, signal);
  signal.throwIfAborted();
  descriptions.set(key, description);
  while (descriptions.size > 256) descriptions.delete(descriptions.keys().next().value);
  descriptionWrites = descriptionWrites.catch(() => {}).then(() =>
    chrome.storage.session.set({[VISION_CACHE_KEY]: [...descriptions]}));
  await descriptionWrites.catch(() => {});
  return {description, source: 'api'};
}

async function lookupScores(message, sender) {
  const version = revision;
  const origin = originOf(sender.url);
  const s = await read();
  if (version !== revision) return {stale: true};
  if (!sender.tab || !origin || !s.sites.includes(origin)) throw new Error('Filtering is off for this site.');
  if (!s.apiKey) throw new Error('Add your TypeSafe API key in Settings.');
  if (!s.filter || message.filterId !== s.filter.id) return {stale: true};
  const items = messageItems(message);
  if (items.length > 64) throw new Error('Invalid cache lookup.');
  const keys = await Promise.all(items.map(item => passageKey(item, s.filter.question, false)));
  const textScores = await cache.getMany(keys);
  const media = items.map(item => s.imageDescriptions === true && !!s.openaiApiKey && item.images.length > 0);
  const mediaKeys = await Promise.all(items.map((item, i) => media[i]
    ? passageKey(item, s.filter.question, true) : keys[i]));
  const mediaScores = await cache.getMany(mediaKeys);
  const scores = textScores.map((score, i) => score === null ? null :
    !media[i] || score >= s.threshold ? score : mediaScores[i]);
  if (version !== revision) return {stale: true};
  return media.some(Boolean) ? {scores, textScores} : {scores};
}

// Log-storage failures must not fail classification.
async function loggedDetect(text, question, apiKey, signal, context = {}) {
  const startedAt = Date.now();
  const timing = () => {
    const now = Date.now();
    return {durationMs: now - startedAt, jevDurationMs: now - startedAt,
      totalDurationMs: now - (context.pipelineStartedAt ?? startedAt)};
  };
  const entry = {kind: 'api', state: 'pending', startedAt, passage: text, ...context,
    request: {method: 'POST', url: 'https://api.typesafe.ai/v1/systemone', body: buildRequest(text, question)},
    response: null, score: null, error: null};
  const id = await log.start(redact(entry, apiKey)).catch(() => null);
  try {
    const score = await detect(text, question, apiKey, signal, async (url, init) => {
      const response = await fetch(url, init);
      if (id) {
        const preview = await responsePreview(response).catch(() => ({body: '[Response body could not be captured]', truncated: false}));
        await log.update(id, redact({response: {status: response.status, ...preview}}, apiKey)).catch(() => {});
      }
      return response;
    });
    await log.update(id, {state: 'success', score, ...timing()}).catch(() => {});
    return score;
  } catch (error) {
    await log.update(id, redact({state: 'error', error: error.message, ...timing()}, apiKey)).catch(() => {});
    throw error;
  }
}

async function reconcile(s) {
  const current = await chrome.scripting.getRegisteredContentScripts();
  const wanted = new Map();
  for (const origin of s.sites) {
    const match = pattern(origin);
    if (await chrome.permissions.contains({origins: [match]})) wanted.set(`slop-${(await hash(match)).slice(0, 20)}`, match);
  }
  const remove = current.filter(x => x.id.startsWith('slop-') &&
    (!wanted.has(x.id) || JSON.stringify(x.js) !== JSON.stringify(CONTENT_SCRIPTS))).map(x => x.id);
  if (remove.length) await chrome.scripting.unregisterContentScripts({ids: remove});
  const add = [...wanted].filter(([id]) => !current.some(x => x.id === id && !remove.includes(id)));
  if (add.length) await chrome.scripting.registerContentScripts(add.map(([id, match]) => ({id, matches: [match], js: CONTENT_SCRIPTS, runAt: 'document_idle', allFrames: false, persistAcrossSessions: true})));
}

async function changed() {
  revision++;
  for (const controller of network.values()) controller.abort();
  const s = await read();
  await reconcile(s);
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(tabs.map(tab => chrome.tabs.sendMessage(tab.id, {type: 'CONFIG_CHANGED'})));
}

function persistSettings(update, guard = () => {}) {
  // Serialize commits so a slower, older compilation cannot overwrite a clear
  // or a newer instruction saved from another extension window.
  const operation = settingsWrites.catch(() => {}).then(async () => {
    guard();
    await chrome.storage.local.set(update);
    await changed();
  });
  settingsWrites = operation;
  return operation;
}

function cancelCompilation() {
  instructionRevision++;
  compiler?.abort();
}

async function saveInstruction(message) {
  const instruction = normalizeInstruction(message.instruction, {allowEmpty: true});
  cancelCompilation();
  const version = instructionRevision;
  const controller = new AbortController(); compiler = controller;
  const current = () => {
    if (version !== instructionRevision || controller.signal.aborted) throw new Error('Instruction update cancelled.');
  };
  let timer;
  try {
    const s = await read(); current();
    if (!instruction) {
      await persistSettings({filter: null}, current);
      return {ok: true, instruction: '', filterSummary: '', filterId: null};
    }
    if (s.filter?.instruction === instruction && s.filter.version === RULE_VERSION) return {ok: true, instruction,
      filterSummary: s.filter.summary, filterId: s.filter.id};
    if (!s.openaiApiKey) throw new Error('Add your OpenAI API key in Settings to save an instruction.');
    timer = setTimeout(() => controller.abort(), 25000);
    const compiled = await compileInstruction(instruction, s.openaiApiKey, controller.signal);
    current();
    const question = normalizeQuestion(compiled.question);
    const filter = {...compiled, question,
      id: await hash(JSON.stringify({model: MODEL, ruleVersion: RULE_VERSION, instruction, question}))};
    await persistSettings({filter}, current);
    return {ok: true, instruction, filterSummary: filter.summary, filterId: filter.id};
  } catch (error) {
    if (controller.signal.aborted && version === instructionRevision) {
      throw new Error('OpenAI took too long to prepare your instruction. Your previous rule is unchanged. Try again.');
    }
    if (version !== instructionRevision) throw new Error('Instruction update cancelled by a newer change.');
    throw error;
  } finally {
    clearTimeout(timer);
    if (compiler === controller) compiler = null;
  }
}

async function classify(message, sender) {
  const version = revision;
  const origin = originOf(sender.url);
  const s = await read();
  if (version !== revision) return {stale: true};
  if (!sender.tab || !origin || !s.sites.includes(origin)) throw new Error('Filtering is off for this site.');
  if (!s.apiKey) throw new Error('Add your TypeSafe API key in Settings.');
  if (!s.filter || message.filterId !== s.filter.id) return {stale: true};
  const item = normalizeItem(message.item ?? message.text);
  const stage = message.type === 'DETECT_IMAGES' ? 'images' : 'text';
  const hasVision = s.imageDescriptions === true && !!s.openaiApiKey && item.images.length > 0;
  const useVision = stage === 'images' && hasVision;
  // Only a real, cached Jev text decision can authorize sending these images.
  // Never accept a caller-supplied score as the gate.
  if (stage === 'images') {
    const textKey = await passageKey(item, s.filter.question, false);
    const [textScore] = await cache.getMany([textKey]);
    if (version !== revision) return {stale: true};
    if (textScore === null) return {needsText: true};
    if (!hasVision || textScore >= s.threshold) return {score: textScore, source: 'cache'};
  }
  const documentKey = `${sender.tab.id}:${sender.documentId || sender.url}`;
  if ([...active].filter(request => request.documentKey === documentKey && request.stage === stage).length >= 4) return {retryAfterMs: 500};
  const request = {documentKey, stage};
  active.add(request);
  try {
    // Model, pipeline, content, and rubric changes invalidate media scores.
    // Origins, DOM IDs and thresholds do not affect classification or cache keys.
    let key = await passageKey(item, s.filter.question, useVision);
    const stillRequested = currentKey => active.has(request) ||
      [...active].some(candidate => candidate.key === currentKey);
    let source;
    const startedAt = Date.now();
    let visionDurationMs = 0, visionSource = 'none', visionFallback = false;
    const evaluate = (currentKey, withVision) => {
      request.key = currentKey;
      return cache.getOrCompute(currentKey, async () => {
        if (version !== revision || !stillRequested(currentKey)) throw new Error('Scan cancelled.');
        if ([...network.values()].filter(controller => controller.stage === stage).length >= 4)
          throw Object.assign(new Error('Scanner busy.'), {name: 'ScanBusyError'});
        const quota = quotas.get(documentKey) || {count: 0, since: Date.now()};
        if (Date.now() - quota.since > 3600000) { quota.count = 0; quota.since = Date.now(); }
        if (quota.count >= 360) throw new Error('Hourly scan limit reached for this page.');
        quota.count++;
        quotas.set(documentKey, quota);
        if (quotas.size > 500) quotas.delete(quotas.keys().next().value);
        const controller = new AbortController();
        controller.stage = stage;
        request.controller = controller;
        network.set(currentKey, controller);
        const timer = setTimeout(() => controller.abort(), 20000);
        try {
          let description = '';
          if (withVision) {
            const visionStartedAt = Date.now();
            try {
              const visual = await describeCached(item.images, s.openaiApiKey, controller.signal);
              description = visual.description; visionSource = visual.source;
            } finally { visionDurationMs += Date.now() - visionStartedAt; }
          }
          if (controller.signal.aborted || version !== revision || !stillRequested(currentKey)) throw new Error('Scan cancelled.');
          const passage = description ? passageWithVision(item.text, description) : item.text;
          const result = await loggedDetect(passage, s.filter.question, s.apiKey, controller.signal,
            {origin, stage, passageHash: currentKey, imageCount: item.images.length, visionUsed: !!description,
              visionFallback: useVision && !withVision, visionModel: useVision ? VISION_MODEL : null,
              visionSource: useVision && !withVision ? 'fallback' : visionSource,
              visionDurationMs, pipelineStartedAt: startedAt});
          if (controller.signal.aborted || version !== revision || !stillRequested(currentKey)) throw new Error('Scan cancelled.');
          return result;
        } finally { clearTimeout(timer); network.delete(currentKey); }
      }, value => {source = value;});
    };
    let score;
    try { score = await evaluate(key, useVision); }
    catch (error) {
      if (!useVision || error.name !== 'OpenAIImageRejectedError') throw error;
      visionFallback = true;
      key = await passageKey(item, s.filter.question, false);
      score = await evaluate(key, false);
    }
    if (version !== revision || !active.has(request)) return {stale: true};
    if (source !== 'api') await log.start(redact({kind: source, stage, state: 'success', startedAt, durationMs: Date.now() - startedAt, origin, passageHash: key, passage: item.text, imageCount: item.images.length, score, visionFallback, request: null, response: null, error: null}, s.apiKey)).catch(() => {});
    if (version !== revision || !active.has(request)) return {stale: true};
    return {score, source, ...(stage === 'text' && hasVision && score < s.threshold ? {needsVision: true} : {})};
  } catch (error) {
    if (version !== revision) return {stale: true};
    if (error.name === 'ScanBusyError') return {retryAfterMs: 500};
    throw error;
  } finally { active.delete(request); }
}

async function handle(m, sender) {
  if (m.type === 'CONFIG') return publicConfig(await read(), originOf(sender.url));
  if (m.type === 'CACHE_LOOKUP') return lookupScores(m, sender);
  if (m.type === 'DETECT' || m.type === 'DETECT_IMAGES') return classify(m, sender);
  if (!trusted(sender)) throw new Error('Not allowed.');
  if (m.type === 'GET_LOGS') return log.snapshot();
  if (m.type === 'CLEAR_LOGS') { await log.clear(); return {ok: true}; }
  if (m.type === 'SET_LOGGING') {
    if (typeof m.enabled !== 'boolean') throw new Error('Invalid logging setting.');
    await log.setEnabled(m.enabled); return {ok: true};
  }
  const s = await read();
  if (m.type === 'GET_SETTINGS') return publicSettings(s);
  if (m.type === 'SAVE_INSTRUCTION') return saveInstruction(m);
  if (m.type === 'SAVE_SETTINGS') {
    if (!Number.isFinite(m.threshold) || m.threshold < 0.5 || m.threshold > 0.99) throw new Error('Choose a threshold between 50 and 99.');
    const update = {threshold: m.threshold};
    if (m.imageDescriptions !== undefined) {
      if (typeof m.imageDescriptions !== 'boolean') throw new Error('Invalid image description setting.');
      update.imageDescriptions = m.imageDescriptions;
    }
    for (const key of ['apiKey', 'openaiApiKey']) {
      if (m[key] === undefined) continue;
      if (typeof m[key] !== 'string' || m[key].length > 1024 || /\s/.test(m[key])) throw new Error('Enter a valid API key without whitespace.');
      update[key] = m[key];
    }
    if (update.openaiApiKey !== undefined && update.openaiApiKey !== s.openaiApiKey) cancelCompilation();
    await persistSettings(update); return {ok: true};
  }
  if (m.type === 'SET_SITE') {
    const origin = originOf(m.origin);
    if (!origin || origin !== m.origin) throw new Error('Unsupported page.');
    if (m.enabled && !await chrome.permissions.contains({origins: [pattern(origin)]})) throw new Error('Site permission was not granted.');
    if (m.enabled && !s.apiKey) throw new Error('Add an API key first.');
    if (m.enabled && !s.filter) throw new Error('Save a blocking instruction in the popup first.');
    const sites = s.sites.filter(x => x !== origin);
    if (m.enabled) sites.push(origin);
    await persistSettings({sites});
    if (m.enabled && Number.isInteger(m.tabId)) {
      const tab = await chrome.tabs.get(m.tabId);
      if (originOf(tab.url) === origin) await chrome.scripting.executeScript({target: {tabId: m.tabId}, files: CONTENT_SCRIPTS});
    }
    return {ok: true};
  }
  if (m.type === 'TEST') {
    if (!s.filter) throw new Error('Save a blocking instruction in the popup before testing Jev.');
    await loggedDetect('The library opens at nine on weekdays. To renew a book, bring your library card to the front desk before the due date.', s.filter.question, s.apiKey, AbortSignal.timeout(20000), {origin: 'Connection test'});
    return {ok: true};
  }
  throw new Error('Unknown request.');
}

chrome.runtime.onMessage.addListener((m, sender, respond) => {
  handle(m || {}, sender).then(respond).catch(error => respond({error: error.name === 'AbortError' || error.name === 'TimeoutError' ? 'Scan timed out or was cancelled. Try again.' : error.message}));
  return true;
});
chrome.runtime.onInstalled.addListener(() => read().then(reconcile).catch(() => {}));
chrome.runtime.onStartup.addListener(() => read().then(reconcile).catch(() => {}));
chrome.permissions.onRemoved.addListener(() => (async () => {
  const s = await read();
  const sites = [];
  for (const origin of s.sites) if (await chrome.permissions.contains({origins: [pattern(origin)]})) sites.push(origin);
  await chrome.storage.local.set({sites});
  await changed();
})().catch(() => {}));
chrome.tabs.onRemoved.addListener(id => {
  const removed = [];
  for (const request of active) if (request.documentKey.startsWith(`${id}:`)) {
    removed.push(request); active.delete(request);
  }
  for (const request of removed) if (request.key &&
      ![...active].some(candidate => candidate.key === request.key)) network.get(request.key)?.abort();
  for (const key of quotas.keys()) if (key.startsWith(`${id}:`)) quotas.delete(key);
});
