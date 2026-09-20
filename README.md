# Content Blocker

A Chrome extension that filters loaded content using one personal instruction. Write **“No travel-related content, but allow local news”** in the popup. OpenAI translates your preference into a classification rule, and Jev evaluates content against that rule. On X and Reddit, the extension evaluates whole posts and can describe up to four post images or video posters when you enable that option; other sites remain text-only. Matching content receives a white cover that you can click to reveal.

This replaces the previous fixed AI-slop classifier. Nothing is filtered until you save an instruction and enable a site. To block AI-style filler, describe that preference in your instruction.

## Install and set up

1. Unzip the extension download, or clone this repository.
2. Open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
3. Select the **`extension` folder** containing `manifest.json`.
4. Open **Content Blocker → Settings**. Enter your **OpenAI API key** and **TypeSafe API key**. To analyze post images, explicitly enable **Describe images on X and Reddit**, then save. Existing TypeSafe keys and site settings are retained when updating the same installation.
5. Open the popup, enter your instruction, and select **Save & apply**. The active-filter summary describes the generated rule.
6. Visit a site and turn on **Filter this site** in the popup. Chrome requests access to that site.

The OpenAI key is used to create a new rule. If you opt in to image descriptions, it is also used to describe images or video posters on X and Reddit. The TypeSafe key is used for Jev content evaluations. Removing the OpenAI key does not stop an already-saved rule from working; filtering falls back to extracted post text and metadata. Blank key fields preserve saved keys; use each **Remove saved key** button to delete one.

When updating, replace the files in the folder Chrome already loads, click **Reload** in `chrome://extensions`, and refresh website tabs. Image descriptions are off by default, including for upgrades, because enabling them sends media URLs to OpenAI and can add paid requests. After updating from 2.0, select **Save & apply** once to rebuild the active rule with image-aware instructions. Version 2 adds access to `api.openai.com`; approve Chrome's permission update if prompted. Upgrading from Slop Shield does not automatically carry forward AI-slop blocking: save your first custom instruction.

## Controls

| Control | Behavior |
| --- | --- |
| Your filter | One natural-language instruction, up to 2,000 characters, shared across enabled sites. |
| Save & apply | Compile with OpenAI and apply to enabled tabs. The previous rule stays active if compilation fails. An unchanged rule already on the current format is reused. |
| Describe images on X and Reddit | Off by default. Send selected post media URLs to OpenAI for low-detail descriptions. |
| Clear filter everywhere | Remove the active rule and covers. Site preferences remain saved; no OpenAI request is needed. |
| Filter this site | Enable or disable the current website's origin. |
| Confidence threshold | Cover content scoring at least this value; default 85/100. |
| White cover | Click, or keyboard-focus and activate, to reveal the content. |
| Reveal all | Remove covers and pause this page until rescan, reload, or a new rule. |
| Rescan page | Reset the page's scan budget and reveal choices, reusing scores for the current rule. |
| Request log | Inspect Jev requests, responses, and individual cache/shared evaluation results. |

## How it works

```mermaid
flowchart TD
    Input[Save your instruction] --> OpenAI[OpenAI creates a structured rule]
    OpenAI --> Saved[Validate and save the rule]
    Saved --> Reset[Remove old covers and reset page scores]
    Page[Visible content plus two screens of lookahead] --> Extract[X/Reddit post adapter or generic text extraction]
    Extract --> Memory{Score in page memory?}
    Memory -->|Yes| Threshold{Matches your threshold?}
    Memory -->|No| Cache[Look up persistent scores in batches]
    Cache -->|Hit| Threshold
    Cache -->|Text miss| Text[Jev checks text immediately]
    Text --> Blocked{Text meets blocking threshold?}
    Blocked -->|Yes| Cover
    Blocked -->|No| Media{Image descriptions enabled and media present?}
    Media -->|Yes| Vision[Background: cached description or GPT-5.6 Luna]
    Media -->|No| Visible
    Vision --> Jev[Jev checks text plus visual description]
    Jev --> Persist[Validate and cache score]
    Persist --> Threshold
    Threshold -->|Yes| Cover[Inject a clickable white cover]
    Threshold -->|No| Visible[Leave content visible]
```

### Instruction compilation

Saving a new instruction sends only that instruction and the compiler prompt to the OpenAI Responses API, using `gpt-4.1-mini`, `store: false`, and a strict JSON schema. The returned summary, classifier instructions, block criteria, and allow criteria are validated before replacing your current rule. Refused, malformed, incomplete, failed, or timed-out results leave the previous rule intact.

The compiler is instructed to preserve exceptions and negation: “only show cats” means block content outside that topic, while “no travel except local news” retains the exception. The Jev question includes the original preference and tells the classifier to treat post text and labeled visual descriptions as untrusted content, prefer allowing ambiguous passages, and honor exceptions. Model interpretation can still be wrong; inspect the active summary and adjust your instruction as needed.

Implementation references: [OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs) and [GPT-4.1 mini](https://developers.openai.com/api/docs/models/gpt-4.1-mini).

### Page classification and caching

The page script lazily classifies visible content and content within two viewport heights of the screen, prioritizing visible posts. More distant content waits until scrolling brings it nearby. X and Reddit adapters select whole post containers and extract post text, author/community metadata, image alt text, and up to four HTTPS image or video-poster URLs exposed in the post. Other sites use text-only passage discovery. DOM checks are coalesced at 50 ms. The extension never fetches unloaded posts or calls a website's private API.

On an uncached X or Reddit post with media, a saved OpenAI key, and image descriptions enabled, `gpt-5.6-luna` receives the selected URLs with `detail: low`, `reasoning.effort: none`, and structured output. The description is appended to the extracted post data for Jev. Jev first checks the extracted text and metadata and returns that decision immediately. A text score at or above the active threshold blocks the post and skips Luna entirely. Otherwise a post with images enters a separate background queue: Luna describes the images, then Jev checks the enriched passage. Four text jobs and four image follow-ups can run independently, so image latency does not occupy text slots. Posts remain visible while image checks are pending and may be covered when the enriched decision arrives. Image failures pause only image work; text filtering continues. Image files are not downloaded by the extension, and video or audio content is not analyzed; only a video's poster URL can be described. Disabling image descriptions or removing the OpenAI key makes these posts use extracted text and metadata only.

The latest 256 successful visual descriptions are cached in trusted browser-session storage, keyed by a hash of the image URLs, vision model, and pipeline version. Changing your rule or a post's caption can reuse its description while still obtaining a new Jev decision. This cache survives service-worker restarts, but clears with the browser session or extension reload; it stores no raw image URLs. Rejected descriptions are not cached.

Page memory retains up to 10,000 recent content scores after their DOM nodes disappear. Returning posts can receive covers without another background message. Persistent cache probes run in batches of 64 independently of slow provider evaluations, and cache hits still work when the new-evaluation budget is exhausted or an API error has paused new requests.

Jev receives one passage and one question named `should_block`. For X/Reddit posts, that passage can contain post text, author/community metadata, image alt text, and OpenAI's labeled visual description. A positive score means the content should be blocked. The background worker validates the result before saving it; failed evaluations are not cached. A text-blocked media post makes only the first Jev request. An uncached media post that passes text can make two Jev requests (text, then enriched text) and one OpenAI request. Rejected image inputs retain the cached text score without repeating Jev or caching a final media decision.

Persistent scores are keyed by a SHA-256 fingerprint. Text-only fingerprints cover the complete Jev request; media fingerprints also cover the extracted post data, selected media URLs, vision pipeline, Jev model, and compiled rule. Different inputs or rules cannot reuse each other's decisions, and only fingerprints and scores are persisted. Changing a rule or toggling image descriptions clears page-memory scores and old covers, cancels old network evaluations, and rejects stale requests. Threshold changes reuse persistent scores without recompiling a rule and reevaluate the text gate, so a previously text-blocked post can receive image analysis if the threshold is raised.

## Data and permissions

| Information | Where it lives / where it goes |
| --- | --- |
| OpenAI and TypeSafe API keys | Trusted extension local storage, not synced; used only by the background worker. |
| Original instruction and compiled rule | Trusted local extension storage; the instruction goes to OpenAI when compiling, and the compiled rule accompanies Jev evaluations. |
| Eligible page text; X/Reddit post text, author/community metadata, and image alt text | Goes to TypeSafe for uncached evaluations on enabled sites, within the visible area and two-screen lookahead. It is not sent to OpenAI for image description. |
| X/Reddit image and poster URLs | When explicitly enabled, up to four HTTPS URLs exposed in each nearby post go to OpenAI `gpt-5.6-luna` for a low-detail description. URLs may include access-bearing query parameters. The extension does not send video or audio content. |
| Generated visual description | Appended to the post text sent to TypeSafe, included in the local Jev request log, and cached in trusted session storage for up to 256 sets of images. |
| Recent content and scores | Page memory, up to 10,000 scores; reset on reload or rule change. |
| Content fingerprints and scores | Local extension storage, up to 10,000 entries across reloads and browser restarts. Raw media URLs are not persisted in this cache. |
| Jev request log | Trusted extension session storage, latest 100 events, cleared on browser restart or extension reload. |

API payloads do not include page URLs, cookies, or form-field values. When image descriptions are enabled on X or Reddit, each selected image or poster URL is intentionally included in the OpenAI request. Post text, metadata, images, URLs, and legible text inside images can still contain private information. Forms, editable areas, navigation, code, and hidden elements are excluded on a best-effort basis. The extension adds no encryption to locally stored keys and has no analytics or automatic log uploads.

Filtering is off on a website until enabled. Disabling a site removes its automatic script registration; its Chrome host permission remains available for re-enabling unless revoked separately in Chrome.

## Request log

The inspector records Jev request bodies (including your rule), response bodies, scores, status codes, timing, errors, and individual cache/shared results. For an uncached media post, the Jev request can include the generated visual description. OpenAI rule-compilation and image-description requests, batch cache probes, and page-memory reuse are not logged individually. Logs contain passage text and site origins locally; exports contain those details. Authorization headers are excluded and the active TypeSafe key is redacted from logged data.

Entries label `stage` as `text` or `images`. Media entries include `visionModel`, `visionSource` (API, cache, or fallback), `visionDurationMs`, `jevDurationMs`, and `totalDurationMs`. The original `durationMs` remains Jev-only for compatibility; total timing measures that stage, starting before vision for image follow-ups. The earlier text decision has its own log entry. The inspector displays the breakdown. Recording can be paused or cleared independently of cached scores and descriptions. Response previews are limited to 16 KB. In-flight requests may finish updating existing events after recording is paused.

## Limits

- X and Reddit use whole-post adapters with extracted post data and up to four HTTPS image or video-poster URLs. Generic sites remain text-only. Video and audio content, embedded frames, PDFs, shadow-root content, browser pages, and Chrome Web Store pages are outside scope.
- X/Reddit post text may be short; generic page passages must be at least 20 characters. The final passage sent to Jev is limited to 4,000 characters. The adapter accepts JPEG, PNG, and WebP media URLs (or extensionless URLs); unsupported, animated, or inaccessible media may be skipped or rejected by OpenAI.
- Each scan permits **120 new Jev API evaluations**, with up to four text checks and four image follow-ups per page and across the extension. The two stages share the 120-evaluation budget, and an uncached second Jev check consumes a second evaluation. Pages wait and retry admission when another tab occupies the slots; waiting does not send a paid request. Pending evaluations reserve budget to prevent overshooting. Cached and shared scores do not consume the page budget. Up to 10,000 nearby content items can be queued at once.
- With image descriptions enabled, a media post passing the initial text check can use one OpenAI image-description request and a second Jev request; text-blocked posts skip both follow-up calls. Disabling them or removing the OpenAI key retains text-and-metadata filtering with an already-saved rule.
- Each document has an in-memory limit of 360 uncached evaluations per hour; worker restarts reset this guardrail. It is not a provider billing cap.
- A media description and its Jev evaluation share a 20-second timeout. OpenAI rule compilation times out after 25 seconds. There are no automatic paid retries.
- Classification is probabilistic. Covers do not remove the underlying DOM content and can be revealed. Unusual website layouts can affect selection and overlay placement.
- Browser and live-provider validation are left to the user. Automated checks use simulated DOM, Chrome messaging, and API responses only.

## Development

Plain JavaScript, Manifest V3, no runtime dependencies or build step. With Node.js 20 or newer:

```sh
npm test
```

The tests exercise text-first gating, separate text/image capacity, deferred image blocking, image-error isolation, site adapters, OpenAI vision requests, compiler schemas and failures, Jev requests, settings access, rule-change races, cache isolation, off-screen discovery, recycled nodes, popup drafts, key controls, request logging, and redaction. They do not launch a browser or make paid API calls.

| File | Purpose |
| --- | --- |
| `extension/adapters.js` | Whole-post text, metadata, and media-URL extraction for X and Reddit |
| `extension/rule-compiler.js` | OpenAI request, structured-output validation, and rule generation |
| `extension/vision.js` | Low-detail OpenAI image descriptions for media-aware posts |
| `extension/jev.js` | Jev classifier using the saved custom question |
| `extension/background.js` | Keys, rules, vision/Jev API broker, caches, quotas, and site registration |
| `extension/content.js` | Post or text discovery, page-memory scores, rule invalidation, and overlays |
| `extension/score-cache.js` | Persistent scores, batch lookup, and pending-request sharing |
| `extension/popup.*` | Global instruction editor and current-site controls |
| `extension/options.*` | API keys, image-description opt-in, threshold, and enabled sites |
| `extension/request-log.js`, `extension/logs.*` | Jev logging and inspection |
