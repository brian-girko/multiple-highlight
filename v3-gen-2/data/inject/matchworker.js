/* dedicated worker for the user-supplied regexps of the injected
   highlighter. a single catastrophic backtracking exec cannot be
   interrupted or time-boxed from JS, so the patterns are matched here,
   off the main thread, where the host can terminate the whole worker
   when one call refuses to return.

   protocol, one request at a time:
     in:  {id, patterns: [source, ...], content: string}
     out: one message per pattern, {id, k, list, zero, slow}, where
          list is a flat [index, length, ...] array of the non-empty
          matches in ascending order, zero marks a pattern that can
          match the empty string, and slow marks a pattern that
          exceeded its budget (list then holds the partial matches
          found so far); followed by {id, done: true}

   zero-length matches are skipped: they cannot be highlighted, and
   they do not advance a global regexp on their own, so the loop steps
   over them manually instead of spinning in place */
'use strict';

/* per-pattern budget between two exec calls; an exceeded pattern is
   abandoned with its partial results while the remaining patterns keep
   running. one exec call that hangs cannot be interrupted here at all;
   the host watchdog detects the silence and terminates the worker */
const PATTERN_BUDGET = 1500;

self.onmessage = event => {
  const {id, patterns, content} = event.data;

  for (let k = 0; k < patterns.length; k += 1) {
    const list = [];
    let zero = false;
    let slow = false;
    const mark = Date.now();
    try {
      const regexp = new RegExp(patterns[k], 'ig');
      regexp.lastIndex = 0;
      for (;;) {
        if (Date.now() - mark > PATTERN_BUDGET) {
          slow = true;
          break;
        }
        const match = regexp.exec(content);
        if (match === null) {
          break;
        }
        if (match[0].length === 0) {
          zero = true;
          // an empty match cannot advance lastIndex; step over it
          if (regexp.lastIndex === content.length) {
            break;
          }
          regexp.lastIndex += 1;
          continue;
        }
        list.push(match.index, match[0].length);
      }
    }
    catch (e) {
      // every pattern is pre-compiled by the host; nothing to report
    }
    self.postMessage({id, k, list, zero, slow});
  }
  self.postMessage({id, done: true});
};
