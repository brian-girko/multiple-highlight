{
  /* index */
  // exact /\s/ set (white space + line terminators) as code-point checks;
  // must stay in sync with the regex definition of \s
  const isSpace = code => code === 0x20 || (code >= 0x09 && code <= 0x0D) ||
    code === 0xA0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200A) ||
    code === 0x2028 || code === 0x2029 || code === 0x202F || code === 0x205F ||
    code === 0x3000 || code === 0xFEFF;

  const compare = (nodeValue, content, index) => {
    // no content node
    if (nodeValue.trim() === '') {
      return [null, index];
    }
    // exactly matched node; the +1 offset is only meaningful when the
    // parsed content sits on a separator here (the newline innerText
    // inserts between blocks), otherwise a self-periodic text would
    // align one position late and steal the next node's offsets
    if (isSpace(nodeValue.charCodeAt(0)) === false &&
      isSpace(content.charCodeAt(index))) {
      if (nodeValue.toLowerCase() === content.slice(index + 1, index + nodeValue.length + 1).toLowerCase()) {
        return [index + 1, index + nodeValue.length + 1];
      }
    }
    // per-character checking
    const signature = nodeValue.replace(/\s/g, '');
    const start = index; // position the caller retries from on failure
    let i = 0;
    let s = null; // first none-space index in of nodeValue in content

    for (; index < content.length && i < signature.length; index++) {
      //  if index is the start of a full character
      const code = content.charCodeAt(index);
      if (code >= 0xDC00 && code <= 0xDFFF) {
        continue;
      }

      // fast path: both units are plain ASCII, so arithmetic folding is
      // exactly toLowerCase; non-ASCII signature units must take the slow
      // path (e.g. KELVIN SIGN \u212A lowercases to 'k')
      if (code < 0x80 && signature.charCodeAt(i) < 0x80) {
        if (isSpace(code)) {
          continue;
        }
        s = s ?? index;
        let c = code;
        if (code >= 0x41 && code <= 0x5A) {
          c += 0x20; // A-Z -> a-z
        }
        let d = signature.charCodeAt(i);
        if (d >= 0x41 && d <= 0x5A) {
          d += 0x20; // A-Z -> a-z
        }
        // an ASCII character cannot be a math italic letter
        if (c !== d) {
          throw Error('MISMATCHED_3');
        }
        i += 1;
        continue;
      }

      const point = content.codePointAt(index);
      const char = String.fromCodePoint(point);

      if (isSpace(point)) {
        continue;
      }
      s = s ?? index;
      if (char.toLowerCase() !== signature[i].toLowerCase()) {
        const code = char.codePointAt(0);
        // Math italic small letters: U+1D44E to U+1D467 maps to a-z
        if (code >= 0x1D44E && code <= 0x1D467) {
          if (String.fromCharCode(0x61 + (code - 0x1D44E)) !== signature[i]) {
            throw Error('MISMATCHED_1');
          }
        }
        // Math italic capital letters: U+1D434 to U+1D44D maps to A-Z
        else if (code >= 0x1D434 && code <= 0x1D44D) {
          if (String.fromCharCode(0x41 + (code - 0x1D434)) !== signature[i]) {
            throw Error('MISMATCHED_2');
          }
        }
        else {
          throw Error('MISMATCHED_3');
        }
      }
      i += 1;
    }

    // the parsed content ran out before the whole signature was
    // consumed: a partial match is a mismatch, and the caller's position
    // is restored so the nodes that follow can retry from here
    if (i < signature.length) {
      return [null, start];
    }

    return [s, index];
  };
  /* Build the query-independent node <-> parsed-offset mapping. It only
     depends on the content snapshot, so it is built once per DOM mutation
     and reused by every search until the snapshot is invalidated. */
  const buildIndex = (element, content) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    const entries = [];

    /* whether a text node's parent takes part in the rendering and can
       therefore contribute to the parsed content: innerText reports
       neither display:none nor visibility:hidden text, and no SVG text
       at all. without this gate a hidden node whose text happens to
       align with the parsed content would steal the offsets that belong
       to the visible nodes around it */
    const svgNS = 'http://www.w3.org/2000/svg';
    let parent = null; // memo: consecutive text nodes usually share a parent
    let rendered = false;
    const isRendered = node => {
      const p = node.parentElement;
      if (p === parent) {
        return rendered;
      }
      parent = p;
      if (p === null || p.namespaceURI === svgNS) {
        rendered = false;
      }
      else if (p.checkVisibility) {
        rendered = p.checkVisibility({checkVisibilityCSS: true}) || (
          // display:contents generates no box for the parent itself,
          // yet its children still render
          getComputedStyle(p).display === 'contents'
        );
      }
      else {
        // legacy fallback: visibility is inherited, and a parent without
        // any box sits in a display:none subtree
        const style = getComputedStyle(p);
        rendered = style.display === 'contents' || (
          style.visibility === 'visible' && p.getClientRects().length !== 0
        );
      }
      return rendered;
    };

    let rawIndex = 0; // track position in the raw content
    let parsedIndex = 0; // track position in the parsed content

    let node;
    while ((node = walker.nextNode())) {
      const value = node.nodeValue;
      // verify the node sits at the current raw position; unlike indexOf
      // this never scans forward through the raw content on mismatch
      if (content.raw.startsWith(value, rawIndex)) {
        rawIndex += value.length;

        // a node that innerText cannot report is absent from the parsed
        // content; comparing it would only risk a coincidental match
        if (isRendered(node)) {
          try {
            const [offset, end] = compare(value, content.parsed, parsedIndex);

            if (end !== parsedIndex) {
              parsedIndex = end;
              // a node that cannot be located in the parsed content is
              // useless for bracketing matches later on
              if (offset !== null) {
                /* boundary data that does not depend on the query: the
                   common prefix of the node and the parsed content lets
                   range() answer its clean-node test in O(1) instead of
                   slicing both strings on every boundary, and the
                   leading whitespace count replaces the per-boundary
                   trimLeft + indexOf rescan of the whole node */
                const parsed = content.parsed;
                let cp = 0;
                const limit = Math.min(value.length, parsed.length - offset);
                while (cp < limit &&
                    value.charCodeAt(cp) === parsed.charCodeAt(offset + cp)) {
                  cp += 1;
                }
                let spaces = 0;
                while (spaces < value.length &&
                    isSpace(value.charCodeAt(spaces))) {
                  spaces += 1;
                }
                // an all-whitespace value mirrors indexOf('') === 0, so
                // the fallback scan starts at the first unit there
                if (spaces === value.length) {
                  spaces = 0;
                }
                entries.push({node, value, offset, cp, spaces});
              }
            }
          }
          // Skip mismatched nodes
          catch (e) {
            // console.log('[hidden]', value);
          }
        }
      }
    }
    return entries;
  };
  /* range */
  const range = (content, {entries, start, end}) => {
    // map a parsed boundary onto its node; returns [node, offset] or null
    const sync = ({node, value, offset, cp, spaces}, position) => {
      // entry.offset is the parsed index of the node's first non-space
      // unit, so its node-local twin is the prebuilt leading-whitespace
      // count, not 0; nodes without a leading run pass spaces === 0
      if (offset === position) {
        return [node, spaces];
      }
      // a boundary outside the parsed content cannot be mapped onto the
      // node; positions from the matcher always stay inside the content,
      // this only keeps degenerate callers from reading past the end
      if (position < offset || position > content.length) {
        return null;
      }
      const len = position - offset;

      // do we have a clean node: the boundary sits inside the run of
      // code units the node shares with the parsed content, so the
      // prebuilt common prefix answers without slicing either string
      if (len <= cp) {
        return [node, len];
      }
      // the fallback compares the parsed content in place; no
      // boundary-sized string is materialized
      let i = 0;
      let m = spaces;
      for (; m < value.length; m += 1) {
        if (value.charCodeAt(m) === content.charCodeAt(offset + i)) {
          i += 1;
        }
        if (i === len) {
          return [node, m + 1];
        }
      }
      // the unconsumed tail is whitespace that belongs to the gap after
      // this node; clamp the boundary to the end of the node's text
      let tail = true;
      for (let t = i; t < len; t += 1) {
        if (isSpace(content.charCodeAt(offset + t)) === false) {
          tail = false;
          break;
        }
      }
      if (i > 0 && tail) {
        return [node, m];
      }
      return null; // cannot map the parsed offset onto this node
    };

    const from = sync(entries[0], start);
    const to = sync(entries[1], end);
    // unmappable boundaries and pure-gap matches (collapsed) are skipped
    if (!from || !to || (from[0] === to[0] && from[1] === to[1])) {
      return null;
    }
    const range = new Range();
    range.setStart(from[0], from[1]);
    range.setEnd(to[0], to[1]);
    return range;
  };
  /* literal matcher: a case-insensitive scan over a lowercased snapshot
     of the parsed content; no escaping, no regexp engine. Regexp is
     used as a fallback when lowercasing shifts offsets (U+0130
     expands to two code units, and it is the only such code point) or
     when the needle carries the ` / ' synonym mapping */
  const literal = needle => {
    const lower = needle.toLowerCase();
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // gen-1 synonym mapping: a needle containing a backtick or an
    // apostrophe matches either one; alternations cannot be expressed
    // on the lowercased snapshot, so such needles always take the
    // regexp path
    const synonym = /['`]/.test(needle) ?
      escaped.replace(/['`]/g, "[`']") :
      null;
    let at = 0; // scan position within the lowercased snapshot
    let re = null; // lazy fallback regexp

    return {
      type: null,
      reset() {
        at = 0;
        re = null;
      },
      exec(parsed, content) {
        if (lower.length === 0) {
          return null;
        }
        if (synonym) {
          re = re || new RegExp(synonym, 'ig');
          return re.exec(parsed);
        }
        // memoize the lowercased snapshot on the per-document cache
        if (content.lower === undefined) {
          const snapshot = parsed.toLowerCase();
          // a match position in the snapshot must map back onto the
          // parsed content; keep it only when lowercasing is
          // length-preserving, else defer to the regexp engine
          content.lower = snapshot.length === parsed.length ? snapshot : null;
        }
        const snapshot = content.lower;
        if (snapshot === null) {
          re = re || new RegExp(escaped, 'ig');
          return re.exec(parsed);
        }
        const i = snapshot.indexOf(lower, at);
        if (i === -1) {
          return null;
        }
        at = i + lower.length;
        const m = [parsed.slice(i, at)];
        m.index = i;
        return m;
      }
    };
  };
  /* search */
  const search = function* (matcher, {content, index, validate = () => true}) {
    // last entry whose offset is below (or equal to) the given position;
    // entry offsets are strictly increasing
    const bsearch = (position, strict) => {
      let lo = 0;
      let hi = index.length - 1;
      let found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const pass = strict ? index[mid].offset < position : index[mid].offset <= position;
        if (pass) {
          found = mid;
          lo = mid + 1;
        }
        else {
          hi = mid - 1;
        }
      }
      return found;
    };

    let empty = -1; // index of the last zero-length match
    for (;;) {
      const match = matcher.exec(content.parsed, content);
      // is the match valid
      if (match) {
        // defensive: a zero-length match cannot advance a global
        // regexp's lastIndex, so a matcher repeating the same empty
        // match would loop here forever; matchers are expected to
        // retire themselves on empty matches, this only catches one
        // that misbehaves
        if (match[0].length === 0) {
          if (match.index === empty) {
            break;
          }
          empty = match.index;
          continue;
        }
        if (validate(match) !== true) {
          continue;
        }
        const start = match.index;
        const end = start + match[0].length;

        // node containing (or preceding) the start of the match
        const i = bsearch(start, false);
        // node containing the end of the match; since offsets are strictly
        // increasing and index[i].offset <= start < end, j >= i always holds
        const j = bsearch(end, true);
        // both searches only fail when the match lies in skipped content
        if (i === -1 || j === -1) {
          continue;
        }
        yield {
          start, // start of the match in parsed content
          end, // end of the match in parsed content
          match,
          entries: [index[i], index[j]] // [start, end] entries
        };
      }
      else {
        break; // end of matches
      }
    }
  };

  self.buildIndex = buildIndex;
  self.range = range;
  self.search = search;
  self.literal = literal;

  /* extension-owned readiness sentinel; it lives in this extension's
     isolated world, so page globals can neither fake it nor collide
     with it (the retired `typeof Mark` probe was vulnerable to both).
     v must match utils.version in data/popup/utils.js. css keeps the
     exact text of the stylesheet the extension last inserted so a
     changed one can be removed before it is replaced; it survives
     re-injection because the old stylesheet is still in the document */
  self.__msh = {
    v: 1,
    css: self.__msh?.css || null
  };
}

// eslint-disable-next-line semi
''
