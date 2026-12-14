/* global utils */
const search = document.getElementById('search');
const separator = document.getElementById('separator');
const stat = document.getElementById('stat');
const forward = document.getElementById('forward');
const backward = document.getElementById('backward');
const first = document.getElementById('first');
const last = document.getElementById('last');

let tab;

const prefs = utils.prefs;

const datalist = () => {
  if (search.value && tab && tab.url && (tab.url.startsWith('http') || tab.url.startsWith('file'))) {
    datalist.cache.unshift(search.value);
    datalist.cache = datalist.cache.filter((s, i, l) => l.indexOf(s) === i);
    datalist.cache = datalist.cache.slice(0, 8);

    datalist.update();

    chrome.storage.local.set({
      [datalist.hostname + '-' + 'datalist']: datalist.cache
    });
  }
};
datalist.cache = [];
datalist.available = false;
datalist.update = () => {
  for (let i = 0; i < 8; i += 1) {
    const e = document.querySelector(`#datalist option:nth-child(${i + 1})`);
    if (datalist.cache[i]) {
      e.value = datalist.cache[i];
      e.disabled = false;
    }
    else {
      e.disabled = true;
    }
  }
};
datalist.activate = () => {
  datalist.available = prefs['datalist-enabled'] && tab && tab.url &&
    (tab.url.startsWith('http') || tab.url.startsWith('file'));

  if (datalist.available) {
    const {hostname} = new URL(tab.url);
    datalist.hostname = hostname;

    const key = datalist.hostname + '-datalist';
    chrome.storage.local.get({
      [key]: []
    }, prefs => {
      datalist.cache = prefs[key];
      datalist.update();
    });
  }
};

// history is persisted on idle or at commit points, not on every keystroke
const flushHistory = () => {
  clearTimeout(flushHistory.id);
  if (prefs['history-enabled']) {
    // drop expired entries before the commit, not on every query
    const now = Date.now();
    for (const [key, o] of Object.entries(prefs['history-cache'])) {
      if (now - o.now > prefs['history-period']) {
        delete prefs['history-cache'][key];
      }
    }
    chrome.storage.local.set({
      'history-cache': prefs['history-cache']
    });
  }
};
const saveHistory = () => {
  clearTimeout(flushHistory.id);
  flushHistory.id = setTimeout(flushHistory, 500);
};

chrome.storage.local.get(prefs).then(async ps => {
  Object.assign(utils.prefs, ps);

  separator.value = prefs.separator;

  try {
    [tab] = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true
    });

    // only inject once
    await utils.inject(tab.id);

    // invalid-keyword feedback of the last search; navigation replies
    // carry none and keep displaying the last warnings
    const warns = {
      text: '',
      count: 0
    };
    // serialized keyword-colors map of the last persist; a search reply
    // whose map did not change does not touch storage again
    let keywordColors = '';

    const updateStat = request => {
      stat.total = 'total' in request ? request.total : stat.total;
      stat.dataset.clean = true;
      if (stat.total) {
        stat.textContent = ((request.offset || 0) + 1) + ' of ' + stat.total;
      }
      else {
        stat.textContent = '0/0';
      }
      backward.disabled = forward.disabled = first.disabled = last.disabled =
        [0, 1].indexOf(request.total) !== -1;
    };

    const r = await chrome.scripting.executeScript({
      target: {
        tabId: tab.id
      },
      injectImmediately: true,
      files: ['/data/inject/control.js']
    });
    const o = r[0].result;

    datalist.activate();

    const ckey = utils.ckey(prefs['history-mode'], tab.url);

    const port = chrome.tabs.connect(tab.id, {
      name: 'highlight'
    });
    port.onMessage.addListener(request => {
      if (request.method === 'stat') {
        // persist the mutated keyword-colors map the controller
        // reports back; navigation replies carry none
        if (request.keywordColors) {
          const json = JSON.stringify(request.keywordColors);
          if (json !== keywordColors) {
            keywordColors = json;
            prefs['keyword-colors'] = request.keywordColors;
            chrome.storage.local.set({
              'keyword-colors': request.keywordColors
            });
          }
        }
        search.dataset.clean = true;
        if ('warn' in request) {
          warns.text = request.warn;
          warns.count = request.warnCount || 0;
        }
        updateStat(request);
        if (warns.count) {
          stat.textContent += ' · ' + warns.count + ' ignored';
          search.title = 'Ignored: ' + warns.text;
        }
        else {
          search.title = '';
        }
      }
      else if (request.method === 'clean') {
        search.dataset.clean = request.clean === '';
        search.title = request.clean;
        // surface the error in the stat line; the full message stays in the tooltip
        stat.total = 0;
        stat.dataset.clean = request.clean === '';
        stat.textContent = request.clean || '0/0';
        backward.disabled = forward.disabled = first.disabled = last.disabled = true;
        warns.text = '';
        warns.count = 0;
      }
    });
    if (prefs.persistent) {
      port.postMessage({
        method: 'persistent'
      });
    }

    /* post one search for the popup's current text; shared by the
       debounced input handler and the navigation-key flush. a typed
       search pauses navigation while it computes (the stat reply of the
       commit re-enables the buttons); a flushed one does not, so the
       navigation key right after it still reaches the controller */
    const postSearch = (query, compute = true) => {
      // the typing window closes with this commit
      input.since = 0;
      input.id = 0;
      // in-flight feedback; the commit's stat reply replaces it
      stat.textContent = '…';
      port.postMessage({
        method: 'search',
        query,
        separator: separator.value,
        // only the values the content script reads; history cache,
        // colors, custom CSS and the like stay sender-side
        prefs: {
          'min-length': prefs['min-length'],
          'auto-refresh': prefs['auto-refresh'],
          'native-selection': prefs['native-selection'],
          'selection-anchor': prefs['selection-anchor'],
          'center-anchor': prefs['center-anchor'],
          'scroll-into-view': prefs['scroll-into-view'],
          'keyword-colors': prefs['keyword-colors']
        },
        origin: 'popup'
      });
      if (compute) {
        forward.disabled = true;
        backward.disabled = true;
        first.disabled = true;
        last.disabled = true;
      }
      // save to history
      if (prefs['history-enabled']) {
        prefs['history-cache'][ckey] = {
          query,
          now: Date.now()
        };
        // expiry pruning happens at the commit points (flushHistory)
        saveHistory();
      }
    };
    // idle delay and the staleness bound of the typing window
    const DEBOUNCE = 120;
    const MAX_WAIT = 400;
    const input = e => {
      const now = Date.now();
      // the max-wait window opens with the first un-flushed keystroke
      if (input.since === 0) {
        input.since = now;
      }
      clearTimeout(input.id);
      // fire after the idle delay, or earlier once continuous typing
      // approaches the max-wait, so fast typing still progresses the
      // results instead of holding them until the word is complete
      input.id = setTimeout(postSearch, Math.min(DEBOUNCE,
        Math.max(0, MAX_WAIT - (now - input.since))), search.value);
    };
    input.since = 0;
    search.addEventListener('input', input);
    // a navigation key posts the pending search right away so the step
    // acts on the fully typed word, never on the stale previous query
    const flushSearch = () => {
      if (input.id) {
        clearTimeout(input.id);
        postSearch(search.value, false);
      }
    };
    // navigate
    search.addEventListener('keydown', e => {
      if (e.key.toLowerCase() === prefs.navigation) {
        flushSearch();
      }
      // the ctrl combos are checked before the plain navigation key so
      // Ctrl + Enter does not fall through to the forward step. the
      // step posts directly instead of clicking a button: the buttons
      // are disabled while a search computes and a disabled button
      // swallows click(), which used to turn Enter into a dead key
      if (e.key.toLowerCase() === prefs.navigation && e.ctrlKey && e.shiftKey) {
        e.preventDefault();
        navigate('last');
      }
      else if (e.key.toLowerCase() === prefs.navigation && e.ctrlKey) {
        e.preventDefault();
        navigate('first');
      }
      else if (e.key.toLowerCase() === prefs.navigation && e.shiftKey) {
        e.preventDefault();
        navigate('backward');
      }
      else if (e.key.toLowerCase() === prefs.navigation) {
        e.preventDefault();
        navigate('forward');
      }
    });
    separator.addEventListener('change', () => port.postMessage({
      method: 'reset',
      query: search.value,
      separator: separator.value,
      prefs: {
        'min-length': prefs['min-length'],
        'auto-refresh': prefs['auto-refresh'],
        'native-selection': prefs['native-selection'],
        'selection-anchor': prefs['selection-anchor'],
        'center-anchor': prefs['center-anchor'],
        'scroll-into-view': prefs['scroll-into-view'],
        'keyword-colors': prefs['keyword-colors']
      }
    }));
    // one navigate payload for the buttons and the navigation keys
    const navigate = type => {
      datalist();
      flushHistory();
      port.postMessage({
        method: 'navigate',
        type,
        prefs: {
          'min-length': prefs['min-length'],
          'auto-refresh': prefs['auto-refresh'],
          'native-selection': prefs['native-selection'],
          'scroll-into-view': prefs['scroll-into-view'],
          'keyword-colors': prefs['keyword-colors']
        }
      });
    };
    backward.addEventListener('click', () => navigate('backward'));
    forward.addEventListener('click', () => navigate('forward'));
    first.addEventListener('click', () => navigate('first'));
    last.addEventListener('click', () => navigate('last'));
    document.getElementById('close').addEventListener('click', e => {
      if (e.shiftKey) {
        port.postMessage({
          method: 'persistent'
        });
      }
      flushHistory();
      window.close();
    });
    // prevent ESC from cleaning the search box
    search.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (prefs['clean-on-esc'] === false) {
          if (prefs['close-on-esc']) {
            flushHistory();
            window.close();
          }
        }
        else {
          if (e.shiftKey) {
            port.postMessage({
              method: 'persistent'
            });
            flushHistory();
            window.close();
          }
          search.value = '';
          search.dispatchEvent(new Event('search'));
          search.dispatchEvent(new Event('input'));
        }
      }
    });
    // fill the search box
    if (o && o.query) {
      search.value = o.query || '';
      updateStat(o);
    }
    else {
      const v = prefs['history-cache'][ckey];
      if (v && prefs['history-enabled']) {
        search.value = v.query;
        search.dispatchEvent(new Event('input'));
      }
    }
  }
  catch (e) {
    console.error(e);
    search.value = 'Disabled on This Page: ' + e.message;
    search.disabled = true;
  }
});

// close on ESC
search.addEventListener('search', e => {
  if (search.esc && e.target.value === '') {
    if (e.isTrusted === false) {
      flushHistory();
      window.close();
    }
  }
  search.esc = e.target.value ? false : true;
});
search.addEventListener('input', e => {
  search.esc = e.target.value === '';
});

// storage
separator.addEventListener('change', e => chrome.storage.local.set({
  separator: e.target.value
}));

// persist history when the popup loses focus
window.addEventListener('blur', flushHistory);

// auto focus
document.addEventListener('DOMContentLoaded', () => {
  setTimeout(() => search.focus(), 0);
});
