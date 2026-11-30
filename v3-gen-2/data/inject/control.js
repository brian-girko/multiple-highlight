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
     MutationObserver that dies on its first callback and is regenerated
     whenever the cached content is rebuilt */
  const caches = new WeakMap(); // doc -> {parsed, raw, index, dirty, observer}

  const observe = (doc, cache) => {
    const observer = new MutationObserver(() => {
      cache.dirty = true;
      observer.disconnect(); // one-shot: kill on first dirty call
    });
    observer.observe(doc, { // document node: catches body replacement too
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true
    });
    return observer;
  };

  const getContent = doc => {
    let cache = caches.get(doc);
    if (!cache) {
      cache = {parsed: '', raw: '', index: [], lower: undefined, dirty: true, observer: null};
      caches.set(doc, cache);
    }
    if (cache.dirty) {
      cache.observer?.disconnect(); // should already be dead
      cache.observer = null;
      cache.parsed = doc.body.innerText;
      cache.raw = doc.body.textContent;
      // the literal matcher derives its lowercased snapshot from the
      // parsed content; invalidate it whenever the content is rebuilt
      cache.lower = undefined;
      // the node <-> parsed-offset mapping does not depend on the query;
      // build it with the content so searches only do the matching phase
      cache.index = buildIndex(doc.body, cache);
      cache.dirty = false;
      cache.observer = observe(doc, cache); // regenerate fresh observer when we cache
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

    const ranges = new Map();

    const disconnect = () => {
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
      chrome.runtime.onConnect.removeListener(connect);
    };
    port.onMessage.addListener(request => {
      if (request.method === 'persistent') {
        persistent = true;
      }
      else if (request.method === 'search' || request.method === 'reset') {
        // clean old results
        for (const doc of docs) {
          for (const highlight of scope.get(doc).highlights.values()) {
            highlight.clear();
          }
          scope.get(doc).selection.clear();
        }
        ranges.clear();
        // extract keywords
        const {keywords, ignored} = parse(request);

        // per-keyword feedback; a bad keyword is reported and skipped
        // while the rest of the query keeps working
        const warns = [];
        for (const keyword of ignored) {
          warns.push('"' + keyword + '" (too short)');
        }

        const matches = new Map();

        // generate matchers once per search; they do not depend on the
        // document. keywords with the r command are real regexps,
        // everything else is a literal case-insensitive scan
        const matchers = [];
        for (const m of matrix(keywords)) {
          // a command without any known letter (r, u, b, h) is likely a
          // typo; keep the lenient literal search but report it
          if (m.command && /[rubh]/.test(m.command) === false) {
            warns.push('"' + m.keyword + '" (unknown command)');
          }
          if (m.command.includes('r')) {
            try {
              const regexp = new RegExp(m.pk, 'ig');
              matchers.push({
                command: m.command,
                type: m.type,
                exec(parsed) {
                  return regexp.exec(parsed);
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
        // nothing is searchable while the query had keywords; report as
        // a hard error. an empty query keeps the old silent 0/0 behavior
        if (matchers.length === 0 && warns.length) {
          port.postMessage({
            method: 'clean',
            clean: 'No valid keywords. ' + joinWarns(warns)
          });
          return;
        }
        // convert multiple matchers to a single one; the per-document
        // map is assigned in the loop below
        let regexps = null;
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

        /* highlight */
        for (const doc of docs) {
          // matchers are shared across documents; reset their scan
          // positions and re-register the exhausted ones
          regexps = new Map();
          for (const reg of matchers) {
            reg.reset();
            regexps.set(reg, reg);
          }
          matches.clear();

          const content = getContent(doc);

          const f = search(merged, {
            content,
            index: content.index,
            validate(m) {
              return m[0].length >= request.prefs['min-length'];
            }
          });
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
            const highlights = scope.get(doc).highlights;
            highlights.get(ch).add(r);
            if (u) {
              highlights.get('deco-u').add(r);
            }
            if (b) {
              highlights.get('deco-b').add(r);
            }
            ranges.set(ranges.size, r);
          }
        }

        if (ranges.size) {
          if (self.gyhJud.offset > ranges.size) {
            self.gyhJud.offset = 0;
          }
          if (self.gyhJud.offset > 0) {
            const r = ranges.get(self.gyhJud.offset);
            if (self.gyhJud.match !== r.toString()) {
              self.gyhJud.offset = 0;
            }
          }
          // activate
          const r = ranges.get(self.gyhJud.offset);
          self.gyhJud.match = r.toString();
          for (const doc of docs) {
            scope.get(doc).selection.clear();
          }
          const doc = r.startContainer.ownerDocument;
          scope.get(doc).selection.add(r);
          // navigate
          scrollRangeIntoViewIfNeeded(r, request.prefs);
        }
        else {
          self.gyhJud.offset = 0;
          delete self.gyhJud.match;
        }
        port.postMessage({
          method: 'stat',
          offset: self.gyhJud.offset,
          total: ranges.size,
          warn: joinWarns(warns),
          warnCount: warns.length
        });
      }
      else if (request.method === 'navigate') {
        self.gyhJud.offset = (ranges.size + self.gyhJud.offset + (request.type === 'forward' ? +1 : -1)) % ranges.size;
        port.postMessage({
          method: 'stat',
          offset: self.gyhJud.offset,
          total: ranges.size
        });
        // activate
        const r = ranges.get(self.gyhJud.offset);
        self.gyhJud.match = r.toString();
        for (const doc of docs) {
          scope.get(doc).selection.clear();
        }
        const doc = r.startContainer.ownerDocument;
        scope.get(doc).selection.add(r);
        // navigate
        scrollRangeIntoViewIfNeeded(r, request.prefs);
      }
    });
    port.onDisconnect.addListener(disconnect);
  };
  chrome.runtime.onConnect.addListener(connect);
}
