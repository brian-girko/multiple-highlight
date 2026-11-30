/* global Highlight, buildIndex, search, range, literal */

{
  self.gyhJud = self.gyhJud || {
    offset: 0,
    match: ''
  };

  const scrollRangeIntoViewIfNeeded = (range, prefs) => {
    const rect = range.getBoundingClientRect();
    // find the top offset of the document that this range belongs to
    let offset = 0;
    try {
      let win = range.startContainer.ownerDocument?.defaultView || window;
      while (win && win !== win.parent) {
        const parentDoc = win.parent.document;
        const iframes = parentDoc.querySelectorAll('frame,iframe');

        let found = false;
        for (let i = 0; i < iframes.length; i++) {
          const iframe = iframes[i];
          if (iframe.contentWindow === win) {
            const rect = iframe.getBoundingClientRect();
            offset += rect.top;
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
      rect.top + offset >= 0 &&
      rect.left + offset >= 0 &&
      rect.bottom + offset <= (window.innerHeight || document.documentElement.clientHeight) &&
      rect.right + offset <= (window.innerWidth || document.documentElement.clientWidth)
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
      cache = {parsed: '', raw: '', index: [], lower: undefined, dirty: true, suspect: false, observer: null};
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
      // the node <-> parsed-offset mapping does not depend on the query;
      // build it with the content so searches only do the matching phase
      cache.index = buildIndex(doc.body, cache);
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

  const connect = port => {
    let persistent = false;
    let alive = true;

    const docs = [document];
    for (let i = 0; i < self.frames.length; i+=1) {
      const frame = self.frames[i];
      try {
        frame.location.href;
        docs.push(frame.document);
      }
      catch (e) {}
    }
    const scope = new Map();
    for (const doc of docs) {
      // selection
      const selection = new Highlight();
      selection.priority = 2;
      doc.defaultView.CSS.highlights.set('type-_', selection);
      // highlights
      const highlights = new Map();
      for (const ch of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
        const highlight = new Highlight();
        doc.defaultView.CSS.highlights.set('type-' + ch, highlight);

        highlights.set(ch, highlight);
      }
      // foreground-only registries; keywords that carry a decoration
      // command (u/b) but no h command render here instead
      for (const ch of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
        const highlight = new Highlight();
        doc.defaultView.CSS.highlights.set('fg-' + ch, highlight);

        highlights.set('fg-' + ch, highlight);
      }
      // decoration registries shared by all keywords
      for (const ch of ['u', 'b']) {
        const highlight = new Highlight();
        doc.defaultView.CSS.highlights.set('deco-' + ch, highlight);

        highlights.set('deco-' + ch, highlight);
      }

      scope.set(doc, {selection, highlights});
    }

    /* ranges of the last search; the ranges are grouped per document
       (in docs order) so that a single document can be re-highlighted
       on DOM mutation while the flat numbering stays consistent */
    const ranges = new Map();
    const docRanges = new Map(); // doc -> [{r, ch, u, b}, ...]
    const docStart = new Map(); // doc -> first flat index in ranges
    let last = null; // {request, matchers} of the last successful search

    // per-document debounce timers of the auto-refresh
    const timers = new Map(); // doc -> timeout id

    const clearDoc = doc => {
      const s = scope.get(doc);
      for (const highlight of s.highlights.values()) {
        highlight.clear();
      }
      s.selection.clear();
    };
    const clearSelections = () => {
      for (const doc of docs) {
        scope.get(doc).selection.clear();
      }
    };

    const disconnect = () => {
      alive = false;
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
      }
      for (const doc of docs) {
        scope.get(doc).selection.clear();
      }
      document.removeEventListener('visibilitychange', onVisibility);
      chrome.runtime.onConnect.removeListener(connect);
    };

    // build the per-keyword matchers; they do not depend on the
    // document. keywords with the r command are real regexps,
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
            // catastrophic backtracking is a separate (unsolved) risk;
            // containing it would need a worker-isolated scan
            const regexp = new RegExp(m.pk, 'ig');
            let dead = false;
            matchers.push({
              command: m.command,
              type: m.type,
              get dead() {
                return dead;
              },
              exec(parsed) {
                if (dead) {
                  return null;
                }
                const r = regexp.exec(parsed);
                // a zero-length match cannot advance lastIndex, so the
                // scan would re-validate the same position forever;
                // retire the matcher and report it instead
                if (r && r[0].length === 0) {
                  dead = true;
                  warn('"' + m.keyword + '" (zero-length match)');
                  return null;
                }
                return r;
              },
              reset() {
                regexp.lastIndex = 0;
              }
            });
          }
          catch (e) {
            warns.push('"' + m.keyword + '" (invalid regexp)');
          }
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

    // convert multiple matchers to a single one; regexps and matches
    // are reset per document in highlightDoc below
    let regexps = null;
    const matches = new Map();
    const merged = {
      exec(parsed, content) {
        // update all matchers
        for (const [m, reg] of regexps) {
          if (matches.has(reg) === false) {
            const r = reg.exec(parsed, content);
            if (r) {
              r.command = reg.command;
              r.type = reg.type;
              matches.set(reg, r);
            }
            else {
              regexps.delete(m);
            }
          }
        }
        // find the first occurrence
        let first; // nearest match
        for (const [reg, m] of matches) {
          if (!first || m.index < first.m.index) {
            first = {m, reg};
          }
        }
        if (first) {
          matches.delete(first.reg);
          return first.m;
        }
      }
    };

    const postStat = extra => {
      if (alive === false) {
        return;
      }
      try {
        port.postMessage({
          method: 'stat',
          offset: self.gyhJud.offset,
          total: ranges.size,
          ...extra
        });
      }
      catch (e) {}
    };

    /* highlight one document; returns its matches in flat order */
    const highlightDoc = (doc, request, matchers) => {
      // matchers are shared across documents; reset their scan
      // positions and re-register the exhausted ones
      regexps = new Map();
      for (const reg of matchers) {
        if (reg.dead) {
          continue; // retired by a zero-length match in an earlier scan
        }
        reg.reset();
        regexps.set(reg, reg);
      }
      matches.clear();

      const auto = request.prefs['auto-refresh'] === true;
      const content = getContent(doc, auto ? onMutate : null);

      const f = search(merged, {
        content,
        index: content.index,
        validate(m) {
          return m[0].length >= request.prefs['min-length'];
        }
      });
      const list = [];
      for (;;) {
        const match = f.next();
        if (match.done) {
          break;
        }

        const r = range(content.parsed, match.value);
        // skip matches that cannot be mapped onto visible nodes
        if (!r) {
          continue;
        }
        // gen-1 semantics: u/b keywords drop the background
        // highlight unless the h command enables it; decorations
        // compose with either style
        const {type, command} = match.value.match;
        const u = command.includes('u');
        const b = command.includes('b');
        const ch = (u || b) && command.includes('h') === false ?
          'fg-' + type : type;
        list.push({r, ch, u, b});
      }
      // register the fresh ranges; this also drops the stale ones
      const highlights = scope.get(doc).highlights;
      for (const highlight of highlights.values()) {
        highlight.clear();
      }
      scope.get(doc).selection.clear();
      for (const {r, ch, u, b} of list) {
        highlights.get(ch).add(r);
        if (u) {
          highlights.get('deco-u').add(r);
        }
        if (b) {
          highlights.get('deco-b').add(r);
        }
      }
      return list;
    };

    const rebuildRanges = () => {
      ranges.clear();
      docStart.clear();
      let n = 0;
      for (const doc of docs) {
        docStart.set(doc, n);
        for (const item of docRanges.get(doc) || []) {
          ranges.set(n++, item.r);
        }
      }
    };

    /* activate the range at self.gyhJud.offset; validate compares the
       remembered match text with the text at the offset so a rebuilt
       list (fresh search) cannot point at an unrelated match */
    const activate = (scroll, prefs, validate = true) => {
      if (ranges.size) {
        if (self.gyhJud.offset >= ranges.size) {
          self.gyhJud.offset = 0;
        }
        if (validate && self.gyhJud.offset > 0) {
          const r = ranges.get(self.gyhJud.offset);
          if (self.gyhJud.match !== r.toString()) {
            self.gyhJud.offset = 0;
          }
        }
        // activate
        const r = ranges.get(self.gyhJud.offset);
        self.gyhJud.match = r.toString();
        clearSelections();
        const doc = r.startContainer.ownerDocument;
        scope.get(doc).selection.add(r);
        // navigate
        if (scroll) {
          scrollRangeIntoViewIfNeeded(r, prefs);
        }
      }
      else {
        self.gyhJud.offset = 0;
        delete self.gyhJud.match;
        clearSelections();
      }
    };

    /* keep the active match stable after a background refresh of one
       document; no scrolling is performed */
    const refreshActivate = doc => {
      if (ranges.size === 0) {
        activate(false);
        return;
      }
      const match = self.gyhJud.match;
      let target = -1;
      // the active range survived the refresh at the same position
      if (match && ranges.get(self.gyhJud.offset)?.toString() === match) {
        target = self.gyhJud.offset;
      }
      else if (match) {
        // look for the same text in the refreshed document's ranges
        const list = docRanges.get(doc) || [];
        for (let i = 0; i < list.length; i += 1) {
          if (list[i].r.toString() === match) {
            target = docStart.get(doc) + i;
            break;
          }
        }
      }
      // fall back to the nearest surviving match
      if (target === -1) {
        target = Math.min(self.gyhJud.offset, ranges.size - 1);
      }
      self.gyhJud.offset = target;
      const r = ranges.get(target);
      self.gyhJud.match = r.toString();
      clearSelections();
      const d = r.startContainer.ownerDocument;
      scope.get(d).selection.add(r);
    };

    /* re-highlight a single document after its content changed */
    const refreshDoc = doc => {
      if (alive === false || last === null || doc.hidden) {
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
      const {request, matchers} = last;
      docRanges.set(doc, highlightDoc(doc, request, matchers));
      rebuildRanges();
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

    /* clean old results, parse the query and highlight every document */
    const runSearch = (request, scroll = true) => {
      for (const doc of docs) {
        clearDoc(doc);
      }
      ranges.clear();
      docRanges.clear();
      docStart.clear();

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
        port.postMessage({
          method: 'clean',
          clean: 'No valid keywords. ' + joinWarns(warns)
        });
        return;
      }
      last = {request, matchers};

      /* highlight */
      for (const doc of docs) {
        docRanges.set(doc, highlightDoc(doc, request, matchers));
      }
      rebuildRanges();

      // activate
      activate(scroll, request.prefs);
      postStat({
        warn: joinWarns(warns),
        warnCount: warns.length
      });
    };

    port.onMessage.addListener(request => {
      if (request.method === 'persistent') {
        persistent = true;
      }
      else if (request.method === 'search' || request.method === 'reset') {
        runSearch(request, true);
      }
      else if (request.method === 'navigate') {
        // honor dirty caches: a document whose content changed since
        // the last search is rebuilt first, so navigation cannot use
        // ranges that point into replaced or detached nodes. only the
        // stale documents are rebuilt so the surviving matches keep
        // their flat numbering
        let stale = false;
        if (last) {
          for (const doc of docs) {
            const cache = caches.get(doc);
            if (!cache) {
              continue;
            }
            // an attribute-only mutation needs verification; a content
            // mutation is stale for sure
            if (cache.dirty === false && cache.suspect &&
                verifySuspect(doc, cache)) {
              continue;
            }
            if (cache.dirty) {
              stale = true;
              docRanges.set(doc, highlightDoc(doc, last.request, last.matchers));
            }
          }
          if (stale) {
            rebuildRanges();
            // re-validate the remembered offset like a full search does
            activate(false, last.request.prefs);
          }
        }
        if (ranges.size === 0) {
          postStat();
          return;
        }
        // validate the position before stepping: a rebuilt list (fresh
        // search or auto-refresh) may have shifted the indices; from an
        // invalid position navigation restarts at the first match
        if (self.gyhJud.offset > 0) {
          const r = ranges.get(self.gyhJud.offset);
          if (!r || self.gyhJud.match !== r.toString()) {
            self.gyhJud.offset = 0;
          }
        }
        const size = ranges.size;
        self.gyhJud.offset = (size + self.gyhJud.offset + (request.type === 'forward' ? +1 : -1)) % size;
        // activate; no validation: the offset was checked above and the
        // new position is the one this navigation chose
        activate(true, request.prefs, false);
        // report after activation so the counter shows the real offset
        postStat();
      }
    });
    port.onDisconnect.addListener(disconnect);
  };
  chrome.runtime.onConnect.addListener(connect);
}
