/*
 * Content script (isolated world).
 *
 *  - Adds a download button to the action bar (reply / repost / like ...) of every
 *    post with media, and to the full-screen media viewer. Nothing depends on X's
 *    generated class names; without an action bar the button is overlaid instead.
 *  - On click, asks page.js (page world) for the post's media from X's own data
 *    store, falling back to what's rendered in the page (photos and GIFs only).
 *  - Sends the files to the background script, which downloads them.
 *  - Right-click the button for options.
 */
(() => {
  'use strict';

  const TAG = '[Twitter Media Assist]';
  const STATUS_PATH_RE = /^\/([^/]+)\/status\/(\d+)\/?$/;
  const MODAL_RE = /\/status\/(\d+)\/(?:photo|video)\/(\d+)/;
  const LOOKUP_TIMEOUT_MS = 2000;
  const JOB_TIMEOUT_MS = 5 * 60 * 1000;
  const MEDIA_SELECTOR = 'video, img[src*="pbs.twimg.com/media/"], img[src*="video_thumb"]';

  /**
   * Setting: also download the media of the post a post quotes. When off, a
   * post's own media is downloaded, or the quoted post's if the post has none.
   */
  let includeQuoted = true;

  /**
   * Whether an element belongs to a post itself rather than to a post it quotes
   * (quoted posts are <article>s nested inside the quoting one). For containers
   * that aren't posts, such as the media viewer, that means outside any post.
   */
  function isOwn(element, container) {
    const owner = element.closest('article');
    return container.tagName === 'ARTICLE' ? owner === container : !owner;
  }

  // ---------------------------------------------------------------------------
  // Post data
  // ---------------------------------------------------------------------------

  /** Ask page.js for a post's data from X's store. Resolves null if unavailable. */
  function lookupPost(postId) {
    return new Promise((resolve) => {
      const requestId = `${Date.now()}-${Math.random()}`;
      const onResult = (event) => {
        let reply;
        try { reply = JSON.parse(event.detail); } catch (e) { return; }
        if (reply.requestId !== requestId) return;
        cleanup();
        if (reply.error) console.debug(TAG, 'store lookup failed:', reply.error);
        resolve(reply.post || null);
      };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, LOOKUP_TIMEOUT_MS);
      function cleanup() {
        clearTimeout(timer);
        document.removeEventListener('tma:result', onResult);
      }
      document.addEventListener('tma:result', onResult);
      document.dispatchEvent(new CustomEvent('tma:lookup', { detail: JSON.stringify({ requestId, postId }) }));
    });
  }

  const fileStem = (url) => new URL(url).pathname.split('/').pop().replace(/\.\w+$/, '');

  function photoItem(src) {
    const u = new URL(src);
    const ext = u.searchParams.get('format') || (u.pathname.match(/\.(\w+)$/) || [null, 'jpg'])[1];
    const path = u.pathname.replace(/\.\w+$/, '');
    return { type: 'photo', url: `${u.origin}${path}?format=${ext}&name=orig`, ext, original: fileStem(src) };
  }

  /** X's GIF preview and MP4 share a name: tweet_video_thumb/NAME -> tweet_video/NAME.mp4 */
  function gifFromThumb(src) {
    const m = (src || '').match(/tweet_video_thumb\/([^/.?]+)/);
    return m ? `https://video.twimg.com/tweet_video/${m[1]}.mp4` : null;
  }

  function bestMp4(variants) {
    const mp4 = (variants || []).filter((v) => v.contentType === 'video/mp4' && v.url);
    mp4.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    return mp4.length ? mp4[0].url : null;
  }

  /** Media of one post (from the store) as download items. */
  function itemsFromStorePost(post) {
    const items = [];
    for (const media of post.media) {
      let item = null;
      if (media.type === 'photo' && media.mediaUrl) {
        item = photoItem(media.mediaUrl);
      } else if (media.type === 'video' || media.type === 'animated_gif') {
        const url = bestMp4(media.variants) || (media.type === 'animated_gif' ? gifFromThumb(media.mediaUrl) : null);
        if (url) item = { type: media.type, url, ext: 'mp4', original: fileStem(url) };
        else console.warn(TAG, 'no MP4 found for a video in post', post.id);
      }
      if (!item) continue;
      // Media reused from another post is named after that post.
      if (media.origin && media.origin.id !== post.id) item.origin = media.origin;
      items.push(item);
    }
    return withNames(items, post.user || 'unknown', post.id);
  }

  /** Fallback when the store can't be read: photos and GIFs as rendered. */
  function itemsFromDom(postId, container, { quoted }) {
    const elements = [...container.querySelectorAll('img[src*="pbs.twimg.com/media/"], img[src*="tweet_video_thumb"], video')];
    const own = elements.filter((el) => isOwn(el, container));
    const chosen = pickMedia(own, elements.filter((el) => !own.includes(el)), quoted);
    const items = [];
    const seen = new Set();
    for (const el of chosen) {
      const src = el.tagName === 'VIDEO' ? el.poster : el.src;
      if (!src) continue;
      if (src.includes('pbs.twimg.com/media/')) {
        const item = photoItem(src);
        if (!seen.has(item.url)) { seen.add(item.url); items.push(item); }
        continue;
      }
      const gif = gifFromThumb(src);
      if (gif && !seen.has(gif)) {
        seen.add(gif);
        items.push({ type: 'animated_gif', url: gif, ext: 'mp4', original: fileStem(gif) });
      }
    }
    const link = permalinkOf(container);
    return withNames(items, link ? link.user : 'unknown', postId);
  }

  /**
   * Readable names: user-postId, plus -n when the post has several items. Media
   * reused from another post (item.origin) is named after that post instead:
   * originUser-originId, plus -n when it is the origin's 2nd, 3rd ... item.
   */
  function withNames(items, user, postId) {
    const many = items.length > 1;
    return items.map((item, i) => {
      const { origin } = item;
      const readable = origin
        ? `${origin.user || 'unknown'}-${origin.id}${origin.index > 1 ? `-${origin.index}` : ''}`
        : `${user}-${postId}${many ? `-${i + 1}` : ''}`;
      return { type: item.type, url: item.url, ext: item.ext, names: { readable, original: item.original } };
    });
  }

  /**
   * quoted: true       -> the post's own media plus the quoted post's
   *         'fallback' -> the post's own media, or the quoted post's if it has none
   *         false      -> the post's own media only
   */
  function pickMedia(own, quotedMedia, quoted) {
    if (quoted === true || (quoted === 'fallback' && !own.length)) return own.concat(quotedMedia);
    return own;
  }

  /** The media of a post to download, see pickMedia() for `quoted`. */
  async function resolveItems(postId, container, { quoted }) {
    const post = await lookupPost(postId);
    if (post) {
      const items = pickMedia(itemsFromStorePost(post), post.quoted ? itemsFromStorePost(post.quoted) : [], quoted);
      if (items.length) return items;
    }
    const items = itemsFromDom(postId, container, { quoted });
    if (items.length) console.info(TAG, 'post data unavailable, used the page’s images instead (videos need the post data)');
    return items;
  }

  // ---------------------------------------------------------------------------
  // Downloads (done by the background script)
  // ---------------------------------------------------------------------------

  async function startDownload(itemsPromise, button) {
    button.classList.add('tma-busy');
    let items;
    try {
      items = await itemsPromise;
    } catch (e) {
      console.warn(TAG, e);
    }
    if (!items || !items.length) {
      console.warn(TAG, 'no media found for this post');
      finish(button, true);
      return;
    }

    // One port per job: the background reports each saved file over it.
    const port = chrome.runtime.connect({ name: 'tma-download' });
    let expected = null;
    let reported = 0;
    let failed = false;
    let done = false;
    const end = (failure) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { port.disconnect(); } catch (e) { /* already closed */ }
      finish(button, failure);
    };
    const timer = setTimeout(() => end(true), JOB_TIMEOUT_MS);

    port.onMessage.addListener((message) => {
      if (message.type === 'expected') {
        expected = message.count;
      } else if (message.type === 'status') {
        reported++;
        if (message.error) {
          failed = true;
          console.warn(TAG, `could not save ${message.filename}: ${message.error}`);
        }
      }
      if (expected !== null && reported >= expected) end(failed);
    });
    port.onDisconnect.addListener(() => end(true));
    port.postMessage({ items });
  }

  function finish(button, failed) {
    button.classList.remove('tma-busy');
    const cls = failed ? 'tma-error' : 'tma-done';
    button.classList.add(cls);
    setTimeout(() => button.classList.remove(cls), 1500);
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATH = 'M21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2zm-9 1l5.7-5.7-1.41-1.42L13 12.18V2.59h-2v9.59L7.7 8.88 6.29 10.3 12 16z';

  function makeIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICON_PATH);
    svg.appendChild(path);
    return svg;
  }

  function makeButton(onClick) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tma-btn';
    button.title = 'Download media (right-click for options)';
    button.setAttribute('aria-label', 'Download media');
    button.appendChild(makeIcon());
    // Keep clicks from reaching X, which would open the post.
    const swallow = (e) => { e.preventDefault(); e.stopPropagation(); };
    button.addEventListener('pointerdown', (e) => e.stopPropagation());
    button.addEventListener('click', (e) => {
      swallow(e);
      if (!button.classList.contains('tma-busy')) onClick(button);
    });
    button.addEventListener('contextmenu', (e) => {
      swallow(e);
      chrome.runtime.sendMessage({ cmd: 'open-options' });
    });
    return button;
  }

  /** The reply / repost / like ... row: a role="group" with several buttons. */
  function findActionBar(container, { outsideArticles = false } = {}) {
    const groups = [...container.querySelectorAll('[role="group"]')].filter((g) =>
      g.querySelectorAll('button, [role="button"]').length >= 3 && (!outsideArticles || !g.closest('article')));
    return groups[groups.length - 1] || null;
  }

  function attachButton(container, button, bar) {
    if (bar) {
      const wrap = document.createElement('div');
      const sibling = bar.lastElementChild;
      // Copy the neighbour's layout classes so we're sized like the other actions.
      wrap.className = `${(sibling && sibling.className) || ''} tma-wrap`;
      const icon = sibling && sibling.querySelector('svg');
      if (icon) button.style.setProperty('--tma-color', getComputedStyle(icon).color);
      wrap.appendChild(button);
      bar.appendChild(wrap);
    } else {
      button.classList.add('tma-floating');
      if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
      container.appendChild(button);
    }
  }

  /**
   * A post's own permalink: its timestamp link, outside any quoted post. Other
   * status links can come first: media reused from another post shows that
   * post's author (avatar and name) in its bottom-left corner, linking to that
   * post, and on a post's own page the timestamp sits below the media. X marks the timestamp with a tooltip (it shows the full
   * date), on the post's own page also with aria-current="page"; older layouts
   * wrapped a <time> in it.
   *
   * Without a timestamp, the first plain status link that isn't the quoted
   * post's. On a post's own page the quoted post (and the link wrapping it,
   * which sits outside the nested <article>) comes before the post's timestamp
   * link, so IDs seen inside the quoted post are skipped.
   */
  const TIMESTAMP_LINK_SELECTOR = [
    'a[href*="/status/"][aria-current="page"]',
    'a[href*="/status/"][data-base-ui-tooltip-trigger]',
    'a[href*="/status/"]:has(time)',
  ].join(', ');

  function permalinkOf(article) {
    for (const a of article.querySelectorAll(TIMESTAMP_LINK_SELECTOR)) {
      if (a.closest('article') !== article) continue;
      const m = new URL(a.href, location.href).pathname.match(STATUS_PATH_RE);
      if (m) return { user: m[1], id: m[2] };
    }

    const quotedIds = new Set();
    for (const a of article.querySelectorAll(':scope article a[href*="/status/"]')) {
      const m = new URL(a.href, location.href).pathname.match(/\/status\/(\d+)/);
      if (m) quotedIds.add(m[1]);
    }
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      const m = new URL(a.href, location.href).pathname.match(STATUS_PATH_RE);
      if (m && quotedIds.has(m[2])) continue;
      if (m) return { user: m[1], id: m[2] };
    }
    return null;
  }

  function postIdOf(article) {
    const link = permalinkOf(article);
    if (link) return link.id;
    const m = location.pathname.match(/\/status\/(\d+)/);
    return m ? m[1] : null;
  }

  /** Own or quoted: a post that only quotes media still gets a button for it. */
  function hasMedia(article) {
    return !!article.querySelector(MEDIA_SELECTOR);
  }

  /**
   * X nests one <article> in another for two things:
   *  - a repost: the outer article is only a "… reposted" wrapper; every link and
   *    the action bar belong to the inner (original) post, which gets the button.
   *  - a quote: the outer article is the post, with links of its own; the inner
   *    one is the quoted post, covered by the outer post's button.
   */
  function isRepostWrapper(article) {
    if (!article.querySelector('article')) return false;
    return ![...article.querySelectorAll('a[href*="/status/"]')].some((a) => a.closest('article') === article);
  }

  function processArticle(article) {
    const parent = article.parentElement && article.parentElement.closest('article');
    if (parent && !isRepostWrapper(parent)) return; // a quoted post
    if (isRepostWrapper(article)) return;           // its inner post gets the button
    if (article.querySelector('.tma-btn') || !hasMedia(article)) return;
    if (!postIdOf(article)) return;
    const button = makeButton((btn) => {
      const postId = postIdOf(article);
      startDownload(resolveItems(postId, article, { quoted: includeQuoted || 'fallback' }), btn);
    });
    attachButton(article, button, findActionBar(article));
  }

  /** Full-screen media viewer: download only the item being shown. */
  function processModal(dialog) {
    if (!MODAL_RE.test(location.pathname)) return;
    const bar = findActionBar(dialog, { outsideArticles: true });
    if (!bar || bar.querySelector('.tma-btn')) return;
    const button = makeButton((btn) => {
      const m = location.pathname.match(MODAL_RE);
      if (!m) return;
      const [, postId, n] = m;
      const pick = resolveItems(postId, dialog, { quoted: false }).then((items) => {
        const item = items[Number(n) - 1] || (items.length === 1 ? items[0] : null);
        return item ? [item] : [];
      });
      startDownload(pick, btn);
    });
    attachButton(dialog, button, bar);
  }

  function scan() {
    for (const article of document.querySelectorAll('article')) {
      try { processArticle(article); } catch (e) { console.warn(TAG, e); }
    }
    for (const dialog of document.querySelectorAll('[aria-modal="true"], [role="dialog"]')) {
      try { processModal(dialog); } catch (e) { console.warn(TAG, e); }
    }
  }

  let scanQueued = false;
  function scheduleScan() {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(() => {
      scanQueued = false;
      scan();
    });
  }

  chrome.storage.sync.get({ includeQuoted: true }).then((settings) => {
    includeQuoted = settings.includeQuoted !== false;
  }, () => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.includeQuoted) includeQuoted = changes.includeQuoted.newValue !== false;
  });

  new MutationObserver(scheduleScan).observe(document.body, { childList: true, subtree: true });
  scheduleScan();
})();
