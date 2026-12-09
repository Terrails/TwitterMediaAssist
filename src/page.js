/*
 * Runs in the page's own JavaScript context (content script with world: MAIN).
 *
 * X's web app keeps every post it has loaded (rendered with the page or fetched
 * later) in a Relay store. We find that store through React's component tree and
 * read a post's media from it: photos, GIFs, and videos with all their MP4
 * variants. The isolated content script asks via DOM events; data crosses as a
 * JSON string so nothing page-side leaks into the extension's world.
 *
 *   document event 'tma:lookup'  detail: JSON { requestId, postId }
 *   document event 'tma:result'  detail: JSON { requestId, post | null, error? }
 */
(() => {
  'use strict';

  let environment = null;

  /** Relay environment: the `environment` prop of RelayEnvironmentProvider. */
  function findEnvironment() {
    if (environment) return environment;
    const isEnvironment = (e) => e && typeof e.getStore === 'function' && typeof e.execute === 'function';

    const starts = [];
    for (const el of [document.getElementById('_R_'), document.body, document.querySelector('article')]) {
      if (!el) continue;
      const key = Object.keys(el).find((k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$'));
      if (!key) continue;
      let fiber = el[key];
      while (fiber && fiber.return) fiber = fiber.return; // climb to the root
      starts.push(fiber);
    }

    for (const start of starts) {
      const queue = [start];
      for (let visited = 0; queue.length && visited < 20000; visited++) {
        const fiber = queue.shift();
        if (!fiber) continue;
        const props = fiber.memoizedProps;
        const candidate = props && (props.environment || (props.value && props.value.environment));
        if (isEnvironment(candidate)) {
          environment = candidate;
          return environment;
        }
        if (fiber.child) queue.push(fiber.child);
        if (fiber.sibling) queue.push(fiber.sibling);
      }
    }
    return null;
  }

  /** Read a field of a Relay record, ignoring call arguments in the key: field(arg:"x"). */
  function field(source, record, name) {
    if (!record) return undefined;
    let value = record[name];
    if (value === undefined) {
      const key = Object.keys(record).find((k) => k.startsWith(`${name}(`));
      value = key ? record[key] : undefined;
    }
    if (value && typeof value === 'object') {
      if (typeof value.__ref === 'string') return source.get(value.__ref);
      if (Array.isArray(value.__refs)) return value.__refs.map((id) => source.get(id));
    }
    return value;
  }

  /** TweetResults / TweetWithVisibilityResults -> Tweet */
  function unwrapTweet(source, record) {
    for (let i = 0; record && i < 4; i++) {
      if (record.__typename === 'Tweet') return record;
      record = field(source, record, 'result') || field(source, record, 'tweet');
    }
    return null;
  }

  function screenNameOf(source, tweet) {
    const user = unwrapUser(source, field(source, field(source, tweet, 'core'), 'user_results'));
    return field(source, field(source, user, 'core'), 'screen_name')
      || field(source, field(source, user, 'legacy'), 'screen_name')
      || null;
  }

  function unwrapUser(source, record) {
    for (let i = 0; record && i < 3; i++) {
      if (record.__typename === 'User') return record;
      record = field(source, record, 'result');
    }
    return null;
  }

  function mediaOf(source, tweet) {
    const entities = field(source, tweet, 'media_entities2') || field(source, tweet, 'media_entities') || [];
    return entities.filter(Boolean).map((entity) => {
      const videoInfo = field(source, entity, 'video_info');
      const variants = (field(source, videoInfo, 'variants') || []).filter(Boolean).map((v) => ({
        url: field(source, v, 'url'),
        contentType: field(source, v, 'content_type'),
        bitrate: field(source, v, 'bitrate') || 0,
      }));
      return {
        type: field(source, entity, 'type'),
        mediaUrl: field(source, entity, 'media_url_https'),
        variants,
      };
    });
  }

  function lookupPost(postId) {
    const env = findEnvironment();
    if (!env) throw new Error('Relay store not found');
    const source = env.getStore().getSource();

    let tweet = null;
    for (const id of source.getRecordIDs()) {
      const record = source.get(id);
      if (record && record.__typename === 'Tweet' && record.rest_id === postId) {
        tweet = record;
        break;
      }
    }
    if (!tweet) return null;

    const describe = (t) => ({ id: t.rest_id, user: screenNameOf(source, t), media: mediaOf(source, t) });
    const post = describe(tweet);
    const quoted = unwrapTweet(source, field(source, tweet, 'quoted_tweet_results'));
    if (quoted) post.quoted = describe(quoted);
    return post;
  }

  document.addEventListener('tma:lookup', (event) => {
    let requestId = null;
    let reply;
    try {
      const request = JSON.parse(event.detail);
      requestId = request.requestId;
      reply = { requestId, post: lookupPost(request.postId) };
    } catch (e) {
      reply = { requestId, post: null, error: String((e && e.message) || e) };
    }
    document.dispatchEvent(new CustomEvent('tma:result', { detail: JSON.stringify(reply) }));
  });
})();
