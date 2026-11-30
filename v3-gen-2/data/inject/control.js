/* global Highlight, buildIndex, search, range, literal */

{
  /* the shared stash of the isolated world: it survives script
     re-injection, so the active-match identity and the stashed last
     search (gyhJud.last / gyhJud.total, written at commit) let a fresh
     controller instance take over the state of the previous one */
  self.gyhJud = self.gyhJud || {
    offset: 0,
    match: ''
  };
  // a re-injection orphans the previous instance together with its
  // matcher worker; terminate the orphan so idle workers do not pile
  // up in the tab
  self.gyhJud.rxWorker?.terminate();
  self.gyhJud.rxWorker = null;

  const scrollRangeIntoViewIfNeeded = (range, prefs) => {
    const rect = range.getBoundingClientRect();
    // find the top and left offsets of the document that this range
    // belongs to; getBoundingClientRect is viewport-relative, so the
    // frame rects are exactly the missing per-axis offsets
    let top = 0;
    let left = 0;
    try {
      let win = range.startContainer.ownerDocument?.defaultView || window;
      while (win && win !== win.parent) {
        const parentDoc = win.parent.document;
        const iframes = parentDoc.querySelectorAll('frame,iframe');

        let found = false;
        for (let i = 0; i < iframes.length; i++) {
          const iframe = iframes[i];
          if (iframe.contentWindow === win) {
            const box = iframe.getBoundingClientRect();
            top += box.top;
            left += box.left;
            win = win.parent;
            found = true;
            break;
          }
        }
        if (!found) break; // shouldn't happen if doc belongs to an iframe
      }
    }
    catch (e) {}

    const isInViewport = (
      rect.top + top >= 0 &&
      rect.left + left >= 0 &&
      rect.bottom + top <= (window.innerHeight || document.documentElement.clientHeight) &&
      rect.right + left <= (window.innerWidth || document.documentElement.clientWidth)
    );

    if (!isInViewport) {
      const node = range.startContainer.nodeType === Node.TEXT_NODE ?
        range.startContainer.parentElement : range.startContainer;

      node?.scrollIntoView(prefs['scroll-into-view']);
    }
  };

  /* per-document content cache; invalidation is handled by a one-shot
     MutationObserver that dies on its first content mutation (childList
     or characterData) and is regenerated whenever the cached content is
     rebuilt. Attribute-only mutations cannot change the text content on
     their own; they only mark the cache suspect and keep the observer
     alive, and a suspect cache is verified against the rendered text
     before an expensive rebuild. With the auto-refresh preference
     enabled the observer stays alive instead and the caller schedules a
     debounced re-highlight of the mutated document */
  const caches = new WeakMap(); // doc -> {parsed, raw, index, dirty, suspect, observer}

  /* a content mutation changes the text for sure; an attribute mutation
     only might have changed the rendered text (innerText), so it is
     verified later instead of forcing a full rebuild */
  const isContentMutation = records =>
    records.some(record => record.type !== 'attributes');

  const observe = (doc, cache, onMutate) => {
    const observer = new MutationObserver(records => {
      if (isContentMutation(records)) {
        cache.dirty = true;
        if (onMutate) {
          onMutate(records, doc); // stays registered until the rebuild
          return;
        }
        observer.disconnect(); // one-shot: kill on first dirty call
      }
      else {
        cache.suspect = true;
        if (onMutate) {
          onMutate(records, doc); // schedules a cheap verification
        }
        // no disconnect: a later content mutation must still be caught
      }
    });
    observer.observe(doc, { // document node: catches body replacement too
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true
    });
    return observer;
  };

  /* a suspect cache was only mutated in its attributes; the rendered
     text (innerText) is the single source of truth for the snapshot, so
     an identical rendering proves the cache is still accurate. clears
     the flag and promotes the cache to dirty on a mismatch */
  const verifySuspect = (doc, cache) => {
    cache.suspect = false;
    if (doc.body.innerText === cache.parsed) {
      return true; // attribute churn changed nothing visible
    }
    cache.dirty = true;
    return false;
  };

  const getContent = (doc, onMutate) => {
    let cache = caches.get(doc);
    if (!cache) {
      cache = {parsed: '', raw: '', index: [], lower: undefined, result: null,
        sig: null, rx: null, dirty: true, suspect: false, observer: null};
      caches.set(doc, cache);
    }
    if (cache.dirty === false && cache.suspect && verifySuspect(doc, cache)) {
      return cache; // attribute churn kept the rendered text identical
    }
    if (cache.dirty) {
      cache.observer?.disconnect(); // kills persistent observers of a rebuild
      cache.observer = null;
      // register the observer before taking the snapshot: a mutation
      // that happens while the snapshot is taken would otherwise never
      // be reported and the cache would be born stale
      cache.observer = observe(doc, cache, onMutate);
      cache.parsed = doc.body.innerText;
      cache.raw = doc.body.textContent;
      // the literal matcher derives its lowercased snapshot from the
      // parsed content; invalidate it whenever the content is rebuilt
      cache.lower = undefined;
      // cached match results describe the previous content; a rebuild
      // invalidates both the ranges and the signature they were
      // computed for
      cache.result = null;
      cache.sig = null;
      // the worker match lists describe the previous content as well
      cache.rx = null;
      // the node <-> parsed-offset mapping does not depend on the query;
      // build it with the content so searches only do the matching phase
      cache.index = buildIndex(doc.body, cache);
      // raw (textContent) is only consumed by buildIndex; the later
      // matching and range mapping work on parsed and index alone, so
      // the duplicate snapshot is released here
      cache.raw = '';
      cache.dirty = false;
      cache.suspect = false;
    }
    return cache;
  };

  /* a keyword is either "value" or "command:value"; the command and the
     value are extracted once so parse() and matrix() cannot disagree,
     and both are always strings even for degenerate keywords like "r:" */
  const extract = keyword => {
    const index = keyword.indexOf(':');
    if (index === -1) {
      return {command: '', value: keyword};
    }
    return {
      command: keyword.slice(0, index).toLowerCase(),
      value: keyword.slice(index + 1)
    };
  };

  const parse = request => {
    const {query, separator, prefs} = request;
    const keywords = new Set();
    const ignored = new Set();

    const add = keyword => {
      if (extract(keyword).value.length >= prefs['min-length']) {
        keywords.add(keyword);
      }
      else if (keyword.trim()) { // empty split artifacts (e.g. "foo  bar") stay silent
        ignored.add(keyword);
      }
    };

    if (separator === 'false') {
      add(query);
    }
    else {
      for (const keyword of query.split(separator)) {
        add(keyword);
      }
    }

    return {keywords, ignored};
  };
  const matrix = keywords => {
    const matrix = new Set();
    let n = 0;
    for (const keyword of keywords) {
      const {command, value} = extract(keyword);

      const type = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'][n % 10];
      matrix.add({command, pk: value, type, keyword});

      n += 1;
    }

    return matrix;
  };

  // compose the warning list for the popup; cap the listed keywords so
  // a huge query cannot blow up the message
  const joinWarns = warns => warns.slice(0, 8).join(', ') +
    (warns.length > 8 ? ', +' + (warns.length - 8) + ' more' : '');

  /* cooperative pause between the chunks of a large scan;
     scheduler.yield resumes with user-visible priority, the timer
     fallback (e.g. Firefox) posts a macrotask instead */
  const yieldNow = () => self.scheduler?.yield?.() ||
    new Promise(resolve => setTimeout(resolve, 0));

  /* ------------------------------------------------------------------
     worker-isolated regexp matching.
     a user-supplied regexp is matched off the main thread: one
     catastrophic backtracking call cannot be interrupted or time-boxed
     from JS, so the only sound containment is a dedicated worker that
     the host is free to terminate. the worker reports one message per
     finished pattern; a watchdog re-arms on every message and
     terminates the worker when a single exec call hangs, retiring the
     unfinished patterns with a warning. the killed patterns are
     remembered, so the next search fails them instantly instead of
     burning the watchdog again */
  const RX_IDLE = 5000; // ms of worker silence before the watchdog fires
  const RX_URL = 'data/inject/matchworker.js';

  let rxWorker = null; // the live worker, spawned lazily
  let rxVia = 0; // 0: extension-url worker, 1: blob worker, 2: unavailable
  let rxActive = null; // settle function of the in-flight request
  let rxSeq = 0; // request token; guards against stale worker messages
  let rxQueue = Promise.resolve(); // one request at a time
  const rxDead = new Set(); // pattern sources abandoned as too slow

  const rxSetWorker = worker => {
    rxWorker = worker;
    // the stash lets a re-injection terminate this instance's orphan
    self.gyhJud.rxWorker = worker;
  };

  /* the worker is created from the extension url; a page CSP (or an
     old engine) can refuse it, then a blob worker built from the
     fetched source is the second attempt, and when that fails too the
     r-keywords are retired with a warning instead of risking the main
     thread. a null return means regex matching is not available here */
  const rxSpawn = async () => {
    const url = chrome.runtime.getURL(RX_URL);
    if (rxVia === 0) {
      try {
        rxSetWorker(new Worker(url));
        return rxWorker;
      }
      catch (e) {
        rxVia = 1; // fall through to the blob attempt
      }
    }
    if (rxVia === 1) {
      try {
        const code = await (await fetch(url)).text();
        const blob = new Blob([code], {type: 'text/javascript'});
        rxSetWorker(new Worker(URL.createObjectURL(blob)));
        return rxWorker;
      }
      catch (e) {
        rxVia = 2;
      }
    }
    return null;
  };

  /* a matcher backed by the worker: exec() walks the precomputed list
     of the current document, reset() rewinds it for the next scan */
  const rxMatcher = (m, warn) => {
    const reg = {
      command: m.command,
      type: m.type,
      rx: true, // matched by the worker, not by exec() on this thread
      src: m.pk,
      list: null, // per-document [index, length, ...] pairs
      cur: 0, // read cursor into list; rewound per scan
      dead: false,
      warned: false,
      warnOnce(reason) {
        if (reg.warned === false) {
          reg.warned = true;
          warn('"' + m.keyword + '" ' + reason);
        }
      },
      kill(reason) {
        reg.dead = true;
        reg.warnOnce(reason);
      },
      bind(list) {
        reg.list = list;
        reg.cur = 0;
      },
      reset() {
        reg.cur = 0;
      },
      exec(parsed) {
        if (reg.dead || reg.list === null || reg.cur >= reg.list.length) {
          return null;
        }
        const at = reg.list[reg.cur];
        const len = reg.list[reg.cur + 1];
        reg.cur += 2;
        const match = [parsed.slice(at, at + len)];
        match.index = at;
        return match;
      }
    };
    return reg;
  };

  /* one request: match every pending pattern against one content
     snapshot; resolves when the worker reported all patterns, when the
     watchdog terminated it, or when the request was aborted. finished
     lists are bound to the matchers and memoized on the content cache,
     unfinished ones retire their matchers. the memo is only written
     while the snapshot is still the current one: a concurrent rebuild
     must not poison the cache of the rebuilt content */
  const rxRequest = (worker, content, srcs, bySrc) => new Promise(resolve => {
    const token = ++rxSeq;
    const parsed = content.parsed;
    const results = new Map(); // pattern index -> [index, length, ...]
    let idle = null;
    let settled = false;

    const finish = reason => { // 'done' | 'timeout' | 'error' | 'abort'
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(idle);
      if (rxActive === finish) {
        rxActive = null;
      }
      worker.onmessage = null;
      worker.onerror = null;
      if (reason === 'timeout' || reason === 'error') {
        // the worker is wedged in a single exec call or failed to
        // start; it is never trusted again. degrade to the next
        // construction strategy so a one-off hang does not disable
        // the worker path for good
        worker.terminate();
        rxSetWorker(null);
        rxVia = Math.min(rxVia + 1, 2);
      }
      const fatal = reason === 'timeout' || reason === 'error';
      for (let k = 0; k < srcs.length; k += 1) {
        const list = results.get(k);
        const group = bySrc.get(srcs[k]);
        if (list) {
          for (const reg of group) {
            reg.bind(list);
          }
          if (reason !== 'abort' && content.parsed === parsed) {
            content.rx.set(srcs[k], list);
          }
        }
        else if (fatal) {
          // an unfinished pattern cannot be trusted again; remember it
          // so the next search fails it without another watchdog round
          rxDead.add(srcs[k]);
          for (const reg of group) {
            reg.kill(reason === 'timeout' ? '(too slow)' : '(matching failed)');
          }
        }
        else {
          // 'abort': the request was interrupted (disconnect, usually
          // of the owner). the scan may still outlive it through
          // another connection, so the matchers must not keep the
          // lists of an earlier document; blank them, the next scan
          // re-matches
          for (const reg of group) {
            reg.bind([]);
          }
        }
      }
      resolve();
    };
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => finish('timeout'), RX_IDLE);
    };

    rxActive = finish;
    arm();
    worker.onmessage = event => {
      const data = event.data || {};
      if (data.id !== token) {
        return; // a stale message of an earlier request
      }
      if (data.done) {
        finish('done');
        return;
      }
      arm(); // one pattern finished; restart the watchdog
      const group = bySrc.get(srcs[data.k]);
      if (group === undefined) {
        return;
      }
      const list = data.list || [];
      results.set(data.k, list);
      if (data.zero || data.slow) {
        const reason = data.slow ? '(too slow)' : '(zero-length match)';
        for (const reg of group) {
          reg.warnOnce(reason);
        }
      }
    };
    worker.onerror = () => {
      finish('error');
    };
    try {
      worker.postMessage({id: token, patterns: srcs, content: parsed});
    }
    catch (e) {
      finish('error');
    }
  });

  /* match the pending patterns of one document; memoized results on
     the content cache are bound directly, the rest goes through the
     queue to the worker. never rejects: a failed request retires its
     matchers with a warning and the scan continues without them */
  const rxScan = (content, regs) => {
    const request = rxQueue.then(() => rxRequestAll(content, regs),
      () => rxRequestAll(content, regs));
    rxQueue = request.then(() => {}, () => {});
    return request.catch(() => {});
  };

  const rxRequestAll = async (content, regs) => {
    // bind the memoized results first; the rest goes to the worker
    const pending = [];
    for (const reg of regs) {
      if (reg.dead) {
        continue;
      }
      if (rxDead.has(reg.src)) {
        reg.kill('(too slow)');
        continue;
      }
      if (content.rx === null) {
        content.rx = new Map();
      }
      const memo = content.rx.get(reg.src);
      if (memo) {
        reg.bind(memo);
        continue;
      }
      pending.push(reg);
    }
    if (pending.length === 0) {
      return;
    }
    const worker = rxWorker || await rxSpawn();
    if (worker === null) {
      for (const reg of pending) {
        reg.kill('(matching is unavailable here)');
      }
      return;
    }
    // several keywords may share one pattern; match each source once
    const srcs = [];
    const bySrc = new Map();
    for (const reg of pending) {
      let group = bySrc.get(reg.src);
      if (group === undefined) {
        group = [];
        bySrc.set(reg.src, group);
        srcs.push(reg.src);
      }
      group.push(reg);
    }
    await rxRequest(worker, content, srcs, bySrc);
  };

  /* the registries below require the CSS Custom Highlight API; report
     its absence through the normal 'clean' channel instead of throwing
     (a throw inside this listener would leave the popup waiting
     forever). Firefox ships the JS API in 140 but the ::highlight()
     pseudo-element only in 149, so the selector is probed as well */
  const supported = typeof Highlight === 'function' && !!self.CSS?.highlights &&
    (self.CSS.supports ? self.CSS.supports('selector(::highlight(msh))') : true);

  /* the top document plus every accessible (same-origin) subframe at
     any depth, in depth-first order. the order defines the flat match
     numbering, so it is deterministic for a given frame tree. a frame
     whose document has no body (SVG/XML documents, frames still
     loading) cannot be highlighted and is skipped; refreshDocs adopts
     it once it has one */
  const collectDocs = () => {
    const found = [document];
    const walk = win => {
      for (let i = 0; i < win.frames.length; i += 1) {
        try {
          const frame = win.frames[i];
          frame.location.href; // same-origin probe
          const doc = frame.document;
          if (doc.body) {
            found.push(doc);
            walk(frame);
          }
        }
        catch (e) {} // cross-origin (or gone) frame
      }
    };
    walk(window);
    return found;
  };

  /* the scope of one document: the selection registry (every
     activation touches it) plus a map of lazily created style
     registries. a ::highlight(name) rule with no registered Highlight
     paints nothing, so the 20 keyword and 2 decoration registries
     only need their Highlight object at the moment a match first uses
     that style */
  const makeScope = doc => {
    const selection = new Highlight();
    selection.priority = 2;
    doc.defaultView.CSS.highlights.set('type-_', selection);
    return {selection, highlights: new Map()};
  };

  const connect = port => {
    if (supported === false) {
      port.postMessage({
        method: 'clean',
        clean: 'Highlighting is not supported in this browser'
      });
      return;
    }
    let persistent = false;
    let alive = true;

    const docs = collectDocs();
    const scope = new Map();
    for (const doc of docs) {
      scope.set(doc, makeScope(doc));
    }

    /* registry accessor: the Highlight object of one style is created
       on the document the first time that style is used. the type
       registries are keyed by their bare letter but named 'type-x' in
       the CSS registry; fg/deco keys carry their full name */
    const registry = (doc, key) => {
      const highlights = scope.get(doc).highlights;
      let highlight = highlights.get(key);
      if (highlight === undefined) {
        highlight = new Highlight();
        doc.defaultView.CSS.highlights.set(
          key.length === 1 ? 'type-' + key : key, highlight);
        highlights.set(key, highlight);
      }
      return highlight;
    };

    /* matches of the last search, grouped per document (in docs order)
       so that a single document can be re-highlighted on DOM mutation
       while the flat numbering stays consistent. each item is a
       lightweight descriptor {r, ch, u, b, text, occ, start, end}: the
       range carries the node identity, text + parsed offsets + the
       occurrence ordinal identify the match without serializing any
       Range. docTexts indexes the descriptors by text for a direct
       occurrence lookup, docStart holds the first flat index of every
       document (prefix offsets); there is no duplicate flat map */
    const docRanges = new Map(); // doc -> [descriptor, ...]
    const docTexts = new Map(); // doc -> Map(text -> [local index, ...])
    const docStart = new Map(); // doc -> first flat index
    let total = 0; // number of matches across all documents
    let last = null; // {request, matchers, sig} of the last successful search
    // generation token of the running search; a newer search or a
    // disconnect invalidates it so the stale search aborts uncommitted
    let searchId = 0;
    // a search is computing its replacement lists; single-document
    // refreshes and navigation rebuilds defer until it has committed
    let busy = false;

    // per-document debounce timers of the auto-refresh
    const timers = new Map(); // doc -> timeout id

    const clearSelections = () => {
      for (const doc of docs) {
        scope.get(doc).selection.clear();
      }
    };

    const disconnect = () => {
      alive = false;
      searchId += 1; // an in-flight search aborts before its commit
      // resolve an in-flight worker request; its scan re-reads the
      // token above and abandons itself
      if (rxActive) {
        rxActive('abort');
      }
      for (const id of timers.values()) {
        clearTimeout(id);
      }
      timers.clear();
      // stop the per-document observers; the port is gone
      for (const doc of docs) {
        caches.get(doc)?.observer?.disconnect();
      }
      if (persistent === false) {
        for (const doc of docs) {
          for (const highlight of scope.get(doc).highlights.values()) {
            highlight.clear();
          }
          scope.get(doc).highlights.clear();
        }
        // the highlights are gone; a later injection must not restore
        // this search either
        delete self.gyhJud.last;
        self.gyhJud.total = 0;
      }
      for (const doc of docs) {
        scope.get(doc).selection.clear();
      }
      document.removeEventListener('visibilitychange', onVisibility);
      chrome.runtime.onConnect.removeListener(connect);
    };

    // build the per-keyword matchers; they do not depend on the
    // document. keywords with the r command are real regexps matched
    // by the dedicated worker (see the worker-isolated section),
    // everything else is a literal case-insensitive scan
    const buildMatchers = (keywords, warn = () => {}) => {
      const warns = [];
      const matchers = [];
      for (const m of matrix(keywords)) {
        // a command without any known letter (r, u, b, h) is likely a
        // typo; keep the lenient literal search but report it
        if (m.command && /[rubh]/.test(m.command) === false) {
          warns.push('"' + m.keyword + '" (unknown command)');
        }
        if (m.command.includes('r')) {
          try {
            // compile only to catch syntax errors here; the matching
            // itself runs in the worker (which compiles its own copy),
            // so catastrophic backtracking cannot block this thread:
            // the watchdog retires a hanging pattern with a warning
            new RegExp(m.pk, 'ig');
          }
          catch (e) {
            warns.push('"' + m.keyword + '" (invalid regexp)');
            continue;
          }
          matchers.push(rxMatcher(m, warn));
        }
        else {
          const matcher = literal(m.pk);
          matcher.command = m.command;
          matcher.type = m.type;
          matchers.push(matcher);
        }
      }
      return {matchers, warns};
    };

    /* ordered merge of the per-keyword matchers into a single exec
       stream; returns an exec(parsed, content) function that yields the
       pending match with the lowest index. a binary min-heap keeps the
       merge cost at O(log K) per emitted match instead of rescanning
       every active matcher twice (the previous full scan over the
       pending set); K is the number of keywords, so wide queries stop
       paying a linear toll per match. the literal fast path of the
       individual matchers (highlight.js) is untouched; only the merge
       layer is replaced

       state is per call (the caller creates a fresh merge per scan) so
       concurrent scans cannot share positions. seeding is lazy: the
       matchers are reset and asked for their first match on the first
       exec, and afterwards exactly one matcher needs advancing per call
       (the one whose match was consumed), so the pending set never
       holds two matches of the same matcher. a match rejected by the
       search generator (min-length, zero-length, unmappable range) is
       simply not re-queued; the next exec advances its matcher again

       ties on the same index resolve by push order, mirroring the
       insertion order the previous full scan iterated, so the emitted
       sequence (and with it the flat numbering and the occurrence
       ordinals) is unchanged */
    const mergeMatchers = matchers => {
      const heap = []; // pending matches: {reg, m, at}
      let at = 0; // monotonic push order for the tie-break
      let seeded = false;
      let due = null; // matcher whose consumed match is not re-queued yet

      const less = (a, b) =>
        a.m.index < b.m.index || (a.m.index === b.m.index && a.at < b.at);

      const up = i => {
        while (i > 0) {
          const p = (i - 1) >> 1;
          if (less(heap[i], heap[p]) === false) {
            break;
          }
          const t = heap[i];
          heap[i] = heap[p];
          heap[p] = t;
          i = p;
        }
      };
      const down = () => {
        for (let i = 0;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let s = i;
          if (l < heap.length && less(heap[l], heap[s])) {
            s = l;
          }
          if (r < heap.length && less(heap[r], heap[s])) {
            s = r;
          }
          if (s === i) {
            break;
          }
          const t = heap[i];
          heap[i] = heap[s];
          heap[s] = t;
          i = s;
        }
      };
      const push = e => {
        heap.push(e);
        up(heap.length - 1);
      };
      // tag and enqueue one match of one matcher; a falsy result means
      // the matcher is exhausted and never enters the heap again
      const offer = (reg, r) => {
        if (r) {
          r.command = reg.command;
          r.type = reg.type;
          push({reg, m: r, at: at++});
        }
      };

      return (parsed, content) => {
        if (seeded === false) {
          seeded = true;
          for (const reg of matchers) {
            if (reg.dead) {
              continue; // retired by a zero-length match in an earlier scan
            }
            reg.reset();
            offer(reg, reg.exec(parsed, content));
          }
        }
        else if (due) {
          offer(due, due.exec(parsed, content));
          due = null;
        }
        if (heap.length === 0) {
          return; // every matcher is exhausted
        }
        const top = heap[0];
        const last = heap.pop();
        if (heap.length) {
          heap[0] = last;
          down();
        }
        due = top.reg; // its next match fills the slot on the next call
        return top.m;
      };
    };

    const postStat = extra => {
      if (alive === false) {
        return;
      }
      try {
        port.postMessage({
          method: 'stat',
          offset: self.gyhJud.offset,
          total,
          ...extra
        });
      }
      catch (e) {}
    };

    /* compute the matches of one document; pure: no registry is
       touched here, the result is committed later by commitDoc.
       returns {list, texts} (the descriptors in flat order plus the
       text index), or null when a newer search (or a disconnect)
       invalidated the token and this scan is abandoned. sig is the
       normalized query signature; an unchanged document with the same
       signature reuses its memoized result instead of rescanning.
       a cooperative scan yields to the event loop in chunks so a huge
       document cannot block input; the single-document scans of the
       auto-refresh and the navigation rebuild stay synchronous to
       keep their commits ordered with the rest of the pipeline */
    const highlightDoc = async (doc, request, matchers, id, cooperative,
      sig = null) => {
      // matchers are shared across documents; their scan positions are
      // reset when the merge seeds. the merged state is per call so
      // concurrent scans cannot share positions
      const merged = {
        exec: mergeMatchers(matchers)
      };

      const auto = request.prefs['auto-refresh'] === true;
      const content = getContent(doc, auto ? onMutate : null);
      // an unchanged document with the identical normalized query
      // reuses its memoized result; the cached ranges still point at
      // live nodes because no content mutation happened in between
      if (sig !== null && content.sig === sig && content.result) {
        return content.result;
      }
      // without usable entries no match can be bracketed to a node
      if (content.index.length === 0) {
        const empty = {list: [], texts: new Map()};
        if (sig !== null) {
          content.result = empty;
          content.sig = sig;
        }
        return empty;
      }

      /* the r-keywords are matched by the worker before the scan; the
         literal matchers keep scanning on this thread. the token check
         keeps an aborted scan from seeding its merge with lists that a
         newer search has already replaced, and the snapshot check
         abandons the scan when the content was rebuilt while the
         request was in flight (its lists describe the old snapshot) */
      const rxRegs = matchers.filter(m => m.rx === true && m.dead === false);
      if (rxRegs.length !== 0) {
        const snapshot = content.parsed;
        await rxScan(content, rxRegs);
        if (id !== searchId || alive === false ||
            content.parsed !== snapshot) {
          return null;
        }
      }

      const f = search(merged, {
        content,
        index: content.index,
        validate(m) {
          return m[0].length >= request.prefs['min-length'];
        }
      });
      const list = [];
      const texts = new Map(); // matched text -> [local index, ...]
      let mark = performance.now();
      for (;;) {
        const match = f.next();
        if (match.done) {
          break;
        }

        const r = range(content.parsed, match.value);
        // skip matches that cannot be mapped onto visible nodes
        if (r) {
          // gen-1 semantics: u/b keywords drop the background
          // highlight unless the h command enables it; decorations
          // compose with either style
          const {type, command} = match.value.match;
          const u = command.includes('u');
          const b = command.includes('b');
          const ch = (u || b) && command.includes('h') === false ?
            'fg-' + type : type;
          // lightweight descriptor: the range carries the node
          // identity, text + parsed offsets + the occurrence ordinal
          // identify the match (no Range.toString() later); the
          // ordinal is the position among the equal texts of the
          // document, recorded here in one pass
          const text = match.value.match[0];
          const locals = texts.get(text);
          const occ = locals ? locals.length : 0;
          if (locals) {
            locals.push(list.length);
          }
          else {
            texts.set(text, [list.length]);
          }
          list.push({
            r,
            ch,
            u,
            b,
            text,
            occ,
            start: match.value.start,
            end: match.value.end
          });
        }
        /* pause after ~8ms of scanning and re-validate the token; the
           check runs before the next exec so an aborted scan never
           touches the shared matchers again */
        if (cooperative && performance.now() - mark > 8) {
          await yieldNow();
          if (id !== searchId || alive === false) {
            return null;
          }
          mark = performance.now();
        }
      }
      const result = {list, texts};
      if (sig !== null) {
        // memoize for the next identical search over unchanged content
        content.result = result;
        content.sig = sig;
      }
      return result;
    };

    /* the only writer of a document's registries; replacing the old
       list in one step keeps the previous highlights visible until
       the new result is ready (no blank/flicker period). clearing the
       lazily created registries of the previous commit covers styles
       the new list no longer uses. follow-up optimization (profile
       first): group the ranges by registry and initialize each one in
       chunks / wholesale through new Highlight(...) instead of one
       add() call per range */
    const commitDoc = (doc, list) => {
      const highlights = scope.get(doc).highlights;
      for (const highlight of highlights.values()) {
        highlight.clear();
      }
      scope.get(doc).selection.clear();
      for (const {r, ch, u, b} of list) {
        registry(doc, ch).add(r);
        if (u) {
          registry(doc, 'deco-u').add(r);
        }
        if (b) {
          registry(doc, 'deco-b').add(r);
        }
      }
    };

    /* prefix offsets and the flat match count; O(docs), no per-match
       work. called after any per-document list changed */
    const recalculate = () => {
      let n = 0;
      for (const doc of docs) {
        docStart.set(doc, n);
        n += (docRanges.get(doc) || []).length;
      }
      total = n;
      // keep the cross-injection stash in sync; the popup reads it for
      // its initial display before the first stat message arrives
      self.gyhJud.total = n;
    };

    /* bring the document list back in sync with the current frame
       tree: same-origin subframes at any depth are adopted (a late
       loading frame, an iframe that navigated to a new same-origin
       document), documents whose frame navigated away, disappeared or
       turned cross-origin are evicted. returns true when the document
       set changed; callers recalculate() and re-validate the active
       offset in that case, since the flat numbering may have shifted */
    const refreshDocs = () => {
      const found = collectDocs();
      let changed = false;
      for (let i = docs.length - 1; i >= 0; i -= 1) {
        const doc = docs[i];
        if (found.includes(doc) === false) {
          changed = true;
          const id = timers.get(doc);
          if (id !== undefined) {
            clearTimeout(id);
            timers.delete(doc);
          }
          caches.get(doc)?.observer?.disconnect();
          scope.delete(doc);
          docRanges.delete(doc);
          docTexts.delete(doc);
          docStart.delete(doc);
        }
      }
      for (const doc of found) {
        if (scope.has(doc) === false) {
          changed = true;
          scope.set(doc, makeScope(doc));
        }
      }
      if (changed) {
        // restore the deterministic depth-first order; the flat match
        // numbering follows it
        docs.length = 0;
        docs.push(...found);
      }
      return changed;
    };

    /* resolve a flat index to {doc, docIndex, item}; the per-document
       arrays plus prefix offsets make this O(docs) instead of the
       O(matches) rebuild of a flat range map */
    const locate = index => {
      for (let i = 0; i < docs.length; i += 1) {
        const doc = docs[i];
        const list = docRanges.get(doc) || [];
        const start = docStart.get(doc) || 0;
        if (index < start + list.length) {
          return {doc, docIndex: i, item: list[index - start]};
        }
      }
      return null;
    };

    /* a remembered match is identified by its text and its occurrence
       ordinal within the document, so repeated identical match text is
       no longer ambiguous; state written by an older version carries
       no occurrence and is validated by text alone */
    const sameMatch = item => !!item && item.text === self.gyhJud.match &&
      (self.gyhJud.occ === undefined || item.occ === self.gyhJud.occ);

    /* record the identity of the active match; plain data that
       survives a script re-injection */
    const remember = item => {
      self.gyhJud.match = item.text;
      self.gyhJud.occ = item.occ;
    };

    /* activate the match at self.gyhJud.offset; validate compares the
       remembered (text, occurrence) identity with the descriptor at
       the offset so a rebuilt list (fresh search) cannot point at an
       unrelated match */
    const activate = (scroll, prefs, validate = true) => {
      if (total) {
        if (self.gyhJud.offset >= total) {
          self.gyhJud.offset = 0;
        }
        let located = locate(self.gyhJud.offset);
        if (located === null) { // defensive: index and offset disagree
          self.gyhJud.offset = 0;
          located = locate(0);
        }
        if (validate && self.gyhJud.offset > 0 &&
            sameMatch(located.item) === false) {
          self.gyhJud.offset = 0;
          located = locate(0);
        }
        // activate
        remember(located.item);
        clearSelections();
        scope.get(located.doc).selection.add(located.item.r);
        // navigate
        if (scroll) {
          scrollRangeIntoViewIfNeeded(located.item.r, prefs);
        }
      }
      else {
        self.gyhJud.offset = 0;
        delete self.gyhJud.match;
        delete self.gyhJud.occ;
        clearSelections();
      }
    };

    /* keep the active match stable after a background refresh of one
       document; no scrolling is performed */
    const refreshActivate = doc => {
      if (total === 0) {
        activate(false);
        return;
      }
      const match = self.gyhJud.match;
      let target = -1;
      if (match) {
        // the active match survived the refresh at the same position
        const located = locate(self.gyhJud.offset);
        if (sameMatch(located?.item)) {
          target = self.gyhJud.offset;
        }
        else {
          // resolve the remembered text within the refreshed document
          // from the per-document text index; no Range serialization
          const locals = docTexts.get(doc)?.get(match);
          if (locals?.length) {
            // prefer the same occurrence, fall back to the first one
            const local = self.gyhJud.occ !== undefined &&
                locals[self.gyhJud.occ] !== undefined ?
              locals[self.gyhJud.occ] : locals[0];
            target = docStart.get(doc) + local;
          }
        }
      }
      // fall back to the nearest surviving match
      if (target === -1) {
        target = Math.min(self.gyhJud.offset, total - 1);
      }
      self.gyhJud.offset = target;
      const located = locate(target);
      remember(located.item);
      clearSelections();
      scope.get(located.doc).selection.add(located.item.r);
    };

    /* re-highlight a single document after its content changed */
    const refreshDoc = async doc => {
      if (alive === false || last === null || doc.hidden) {
        return;
      }
      // an empty query has nothing to rebuild; the committed empty
      // lists are already correct
      if (last.matchers.length === 0) {
        return;
      }
      // a search owns the registries; try again once it committed
      if (busy) {
        schedule(doc);
        return;
      }
      const cache = caches.get(doc);
      if (!cache) {
        return;
      }
      if (cache.dirty === false && cache.suspect === false) {
        return; // already rebuilt by a newer search
      }
      if (cache.dirty === false && verifySuspect(doc, cache)) {
        return; // the attribute changes did not alter the rendered text
      }
      const {request, matchers, sig} = last;
      const out = await highlightDoc(doc, request, matchers, searchId, false,
        sig);
      if (out === null) {
        return; // superseded mid-scan; the new search commits instead
      }
      docRanges.set(doc, out.list);
      docTexts.set(doc, out.texts);
      recalculate();
      refreshActivate(doc);
      postStat();
    };

    const schedule = doc => {
      // trailing debounce: each mutation batch restarts the timer so
      // the refresh runs once, 300ms after the last batch
      if (timers.has(doc)) {
        clearTimeout(timers.get(doc));
      }
      timers.set(doc, setTimeout(() => {
        timers.delete(doc);
        refreshDoc(doc);
      }, 300));
    };

    const onMutate = (records, doc) => {
      if (last && last.request.prefs['auto-refresh'] === true) {
        schedule(doc);
      }
    };

    const onVisibility = () => {
      // mutations of a hidden document are not refreshed; catch up when
      // it becomes visible again. auto-refresh only: without it the
      // dirty caches are rebuilt by the next search or navigation
      if (document.hidden === false && last &&
          last.request.prefs['auto-refresh'] === true) {
        for (const doc of docs) {
          const cache = caches.get(doc);
          if (cache && (cache.dirty || cache.suspect)) {
            refreshDoc(doc);
          }
        }
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    /* parse the query and highlight every document; asynchronous. the
       previous result stays visible and untouched while the new lists
       are computed, and everything is swapped in a single commit, so
       there is no blank period in between. the generation token makes
       a newer search (or a disconnect) abort this one before it can
       commit. an empty query skips the snapshot/index construction
       entirely and only commits the clear */
    const runSearch = async (request, scroll = true) => {
      const id = ++searchId;
      busy = true;
      try {
        // adopt new and evict navigated-away frames before matching
        refreshDocs();

        // extract keywords
        const {keywords, ignored} = parse(request);

        // per-keyword feedback; a bad keyword is reported and skipped
        // while the rest of the query keeps working
        const warns = [];
        for (const keyword of ignored) {
          warns.push('"' + keyword + '" (too short)');
        }

        const {matchers, warns: mwarns} = buildMatchers(keywords,
          warn => warns.push(warn));
        warns.push(...mwarns);

        // nothing is searchable while the query had keywords; report as
        // a hard error. an empty query keeps the old silent 0/0 behavior
        if (matchers.length === 0 && warns.length) {
          // an invalid query removes the previous result right away
          for (const doc of docs) {
            commitDoc(doc, []);
          }
          docRanges.clear();
          docTexts.clear();
          docStart.clear();
          // drop the stale descriptor too: an auto-refresh, a
          // visibility catch-up or a navigate must not resurrect the
          // previous valid query through it
          last = null;
          total = 0;
          // the registries are wiped; the stash must not resurrect the
          // previous query in a later session either
          delete self.gyhJud.last;
          self.gyhJud.total = 0;
          port.postMessage({
            method: 'clean',
            clean: 'No valid keywords. ' + joinWarns(warns)
          });
          return;
        }
        last = {
          request,
          matchers,
          /* normalized query signature: the keywords in query order
             plus the separator and min-length; an identical signature
             over unchanged content reuses the memoized match lists */
          sig: request.separator + '\u0000' + [...keywords].join('\u0000') +
            '\u0000' + request.prefs['min-length']
        };

        /* compute every document before touching any registry; an
           empty query (no matchers) needs no snapshot at all */
        const lists = new Map();
        for (const doc of docs) {
          const out = matchers.length ?
            await highlightDoc(doc, request, matchers, id, true, last.sig) :
            {list: [], texts: new Map()};
          if (out === null) {
            return; // stale token: a newer search owns the registries
          }
          lists.set(doc, out);
          // pause between documents so a multi-frame page cannot build
          // one long task out of many fast documents
          if (matchers.length) {
            await yieldNow();
            if (id !== searchId || alive === false) {
              return;
            }
          }
        }

        /* single commit: clear once, register the new ranges, swap the
           flat numbering and activate in one synchronous step */
        docRanges.clear();
        docTexts.clear();
        docStart.clear();
        for (const doc of docs) {
          const {list, texts} = lists.get(doc);
          docRanges.set(doc, list);
          docTexts.set(doc, texts);
          commitDoc(doc, list);
        }
        recalculate();

        // activate
        activate(scroll, request.prefs);
        // stash the search for a re-injected controller: a reopened
        // popup or the keyboard shortcut rebuilds it from here when
        // the history is disabled and holds no copy of its own. an
        // empty query clears the stash, there is nothing to restore
        if (request.query) {
          self.gyhJud.last = {
            query: request.query,
            separator: request.separator,
            prefs: request.prefs
          };
        }
        else {
          delete self.gyhJud.last;
        }
        postStat({
          warn: joinWarns(warns),
          warnCount: warns.length
        });
      }
      finally {
        // a superseded search leaves the flag to its successor
        if (id === searchId) {
          busy = false;
        }
      }
    };

    port.onMessage.addListener(async request => {
      if (request.method === 'persistent') {
        persistent = true;
      }
      else if (request.method === 'search' || request.method === 'reset') {
        // a keyboard-triggered search must outlive its port: the flag
        // is set up front so a disconnect while the search is in
        // flight cannot wipe the registries
        if (request.origin === 'background') {
          persistent = true;
        }
        runSearch(request, true).finally(() => {
          // release the port once the search has committed so the
          // service worker can idle out; the highlights survive and
          // only the active-match selection is dropped, like the
          // popup's persistent close does
          if (request.origin === 'background' && alive) {
            disconnect();
            port.disconnect();
          }
        });
      }
      else if (request.method === 'navigate') {
        // honor dirty caches: a document whose content changed since
        // the last search is rebuilt first, so navigation cannot use
        // ranges that point into replaced or detached nodes. only the
        // stale documents are rebuilt so the surviving matches keep
        // their flat numbering. while a search is computing, the
        // rebuild is skipped and the still-registered previous ranges
        // are used; the incoming commit re-validates the offset by
        // text like any full search does
        if (busy === false) {
          // adopt late frames and evict navigated-away ones first; a
          // changed document set shifts the flat numbering, so it
          // counts as stale as well
          let stale = refreshDocs();
          if (last) {
            for (const doc of docs) {
              const cache = caches.get(doc);
              if (cache) {
                // an attribute-only mutation needs verification; a content
                // mutation is stale for sure
                if (cache.dirty === false && cache.suspect &&
                    verifySuspect(doc, cache)) {
                  continue;
                }
                if (cache.dirty === false) {
                  continue; // already rebuilt by a newer search
                }
              }
              // a document adopted after the last search (a late frame
              // or a navigated iframe) has no cache yet and is built here
              stale = true;
              const out = await highlightDoc(doc, last.request,
                last.matchers, searchId, false, last.sig);
              // an abandoned scan keeps the previous list
              if (out) {
                docRanges.set(doc, out.list);
                docTexts.set(doc, out.texts);
              }
            }
          }
          if (stale) {
            recalculate();
            // re-validate the remembered offset like a full search does
            activate(false, last?.request?.prefs);
          }
        }
        if (total === 0) {
          postStat();
          return;
        }
        // validate the position before stepping: a rebuilt list (fresh
        // search or auto-refresh) may have shifted the indices; from an
        // invalid position navigation restarts at the first match
        if (self.gyhJud.offset > 0) {
          const located = locate(self.gyhJud.offset);
          if (sameMatch(located?.item) === false) {
            self.gyhJud.offset = 0;
          }
        }
        const size = total;
        self.gyhJud.offset = (size + self.gyhJud.offset + (request.type === 'forward' ? +1 : -1)) % size;
        // activate; no validation: the offset was checked above and the
        // new position is the one this navigation chose
        activate(true, request.prefs, false);
        // report after activation so the counter shows the real offset
        postStat();
      }
    });
    /* a re-injection starts a fresh controller: every in-memory list
       is gone and only the gyhJud stash of the previous instance
       survived. rebuild the stashed search for this new port so a
       reopened popup over persistent highlights can navigate again
       even when the history is disabled (the popup then has no query
       of its own). the commit re-anchors the remembered active match
       through activate() and reports the live counters through the
       regular stat message. the last check gives a search request
       that raced this connection precedence over the stash */
    if (last === null && self.gyhJud.last) {
      runSearch(self.gyhJud.last, true);
    }
    port.onDisconnect.addListener(disconnect);
  };
  chrome.runtime.onConnect.addListener(connect);
}

/* the completion value of this file is the state the popup restores
   from: the query of the stashed search plus the counters of the last
   commit, so a reopened popup can fill its form before the first
   stat message of the rebuilt search arrives */
({
  query: self.gyhJud.last?.query || '',
  total: self.gyhJud.total || 0,
  offset: self.gyhJud.offset || 0
});
