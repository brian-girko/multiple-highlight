'use strict';

const utils = {
  prefs: {
    'min-length': 2,
    'scroll-into-view': {
      'behavior': 'auto',
      'block': 'center'
    },
    'persistent': false,
    'auto-refresh': false,
    'native-selection': true,
    /* a real (non-collapsed) user selection on the page anchors the
       initial active match of a search on the match closest to it, so
       the view does not jump to the first match */
    'selection-anchor': true,
    /* without a selection, and only when the remembered active match
       is gone (a fresh or changed query), the match closest to the
       center of the current view anchors instead of the first match */
    'center-anchor': true,
    'clean-on-esc': true,
    'close-on-esc': true,
    'datalist-enabled': true,
    'separator': ' ',
    'history-enabled': true,
    'history-cache': {},
    'history-period': 10 * 24 * 60 * 60 * 1000,
    'history-mode': 'url', // url, hostname, global
    /* global keyword -> color-slot map; every entry is [letter, lastUsed]
       and a keyword keeps its letter (its color) across searches, pages
       and sessions instead of taking the color of its position in the
       query. mutated in place by the injected controller, persisted by
       the senders (popup and worker) through the stat report */
    'keyword-colors': {},
    'colors': {
      'a': ['#666666', '#ffff00'],
      'b': ['#666666', '#ffc501'],
      'c': ['#666666', '#b5fa01'],
      'd': ['#49186d', '#fd13f0'],
      'e': ['#666666', '#fff5cc'],
      'f': ['#5d0100', '#ffa0a0'],
      'g': ['#666666', '#dae0ff'],
      'h': ['#49186d', '#edd3ff'],
      'i': ['#5d0100', '#b8dbec'],
      'j': ['#ffeef7', '#34222c'],
      '_': ['#303b49', '#abd1ff']
    },
    'custom-css': '',
    'no-active-rule': false,
    'navigation': 'enter'
  },
  /* version of /data/inject/highlight.js; bump it whenever the helper
     changes so tabs prepared by an older build re-inject the helper on
     their next use. must match the value highlight.js writes into the
     extension-owned sentinel (self.__msh) */
  version: 1,
  /* readiness probe: the sentinel only exists in this extension's
     isolated world, so page globals can neither fake it nor collide
     with it */
  async probe(tabId) {
    const r = await chrome.scripting.executeScript({
      target: {
        tabId
      },
      func: () => self.__msh || null
    });
    if (r[0] === undefined) { // Firefox
      throw Error('Cannot Access This Tab');
    }
    return r[0].result || null;
  },
  /* the internal highlight-registry names carry the 'msh-' prefix so
     they can never collide with page-owned highlights: the registry is
     one global string-keyed map per document, shared by the page and
     every script in it, and generic names like 'type-a' would let
     setup and painting overwrite or delete the page's own highlights.
     custom CSS keeps the documented public names (::highlight(type-a)
     ...) and is rewritten to the internal ones right before insertion */
  namespace(css) {
    return css.replace(/::highlight\(\s*(type-|fg-|deco-)/gi,
      (m, prefix) => '::highlight(msh-' + prefix);
  },
  /* the injected stylesheet rebuilt from the current preferences;
     highlight pseudo-elements only accept background-color, not the
     background shorthand */
  css() {
    const {colors} = utils.prefs;
    let code = `
      ::highlight(msh-type-a) {
        color: ${colors.a[0]};
        background-color: ${colors.a[1]};
      }
      ::highlight(msh-type-b) {
        color: ${colors.b[0]};
        background-color: ${colors.b[1]};
      }
      ::highlight(msh-type-c) {
        color: ${colors.c[0]};
        background-color: ${colors.c[1]};
      }
      ::highlight(msh-type-d) {
        color: ${colors.d[0]};
        background-color: ${colors.d[1]};
      }
      ::highlight(msh-type-e) {
        color: ${colors.e[0]};
        background-color: ${colors.e[1]};
      }
      ::highlight(msh-type-f) {
        color: ${colors.f[0]};
        background-color: ${colors.f[1]};
      }
      ::highlight(msh-type-g) {
        color: ${colors.g[0]};
        background-color: ${colors.g[1]};
      }
      ::highlight(msh-type-h) {
        color: ${colors.h[0]};
        background-color: ${colors.h[1]};
      }
      ::highlight(msh-type-i) {
        color: ${colors.i[0]};
        background-color: ${colors.i[1]};
      }
      ::highlight(msh-type-j) {
        color: ${colors.j[0]};
        background-color: ${colors.j[1]};
      }`;
    // the active mark is styled either through the real document
    // selection (native-selection; the fastest navigation path since a
    // selection move needs no highlight registry change) or through
    // the dedicated msh-type-_ registry. the native selection is
    // deliberately left unstyled: ::selection cannot be scoped to the
    // extension's own selection, so a rule for it would restyle every
    // selection on the page and override the page's own selection
    // styling; it keeps the UA default appearance and custom CSS may
    // still target ::selection itself. in registry mode no-active-rule
    // skips the default rule so custom CSS can style the active mark
    // instead (written with the public ::highlight(type-_) name and
    // rewritten to msh-type-_ by namespace()); an unstyled custom
    // highlight paints nothing per the highlight spec
    if (utils.prefs['native-selection'] !== true &&
      utils.prefs['no-active-rule'] !== true) {
      code += `
      ::highlight(msh-type-_) {
        color: ${colors._[0]};
        background-color: ${colors._[1]};
      }`;
    }
    // foreground-only rules for keywords that carry a decoration
    // command (u/b) without the h command; the active mark has no
    // foreground-only variant since it has its own dedicated rule
    // (unless no-active-rule suppresses that rule)
    for (const [key, [color]] of Object.entries(colors)) {
      if (key !== '_') {
        code += `
      ::highlight(msh-fg-${key}) {
        color: ${color};
        background-color: transparent;
      }`;
      }
    }
    code += `
      ::highlight(msh-deco-u) {
        text-decoration: underline;
      }
      ::highlight(msh-deco-b) {
        -webkit-text-stroke-width: 0.5px;
        -webkit-text-stroke-color: currentcolor;
      }`;
    code += utils.namespace(utils.prefs['custom-css']);
    return code;
  },
  /* helper injection and CSS synchronization are independent concerns:
     the helpers are injected only when the sentinel is missing or was
     written by another build, while the stylesheet is replaced whenever
     its text changed — the previous one is removed first because
     removeCSS() matches the exact stylesheet text, so removing a
     custom CSS or toggling no-active-rule also propagates to already
     prepared tabs */
  async prepare(tabId, msh) {
    if (msh?.v !== utils.version) {
      await chrome.scripting.executeScript({
        target: {
          tabId
        },
        injectImmediately: true,
        files: ['/data/inject/highlight.js']
      });
    }
    const code = utils.css();
    if (msh?.css !== code) {
      if (msh?.css) {
        await chrome.scripting.removeCSS({
          target: {
            tabId,
            allFrames: true
          },
          css: msh.css
        });
      }
      await chrome.scripting.insertCSS({
        target: {
          tabId,
          allFrames: true
        },
        css: code
      });
      // remember the exact text; a later change removes it by this text
      await chrome.scripting.executeScript({
        target: {
          tabId
        },
        func: css => {
          self.__msh = self.__msh || {};
          self.__msh.css = css;
        },
        args: [code]
      });
    }
  }
};
utils.inject = async tabId => {
  return utils.prepare(tabId, await utils.probe(tabId));
};

utils.ckey = (mode, url) => {
  if (mode === 'global') {
    return '*';
  }
  else if (mode === 'hostname') {
    try {
      return (new URL(url)).hostname;
    }
    catch (e) {
      return '*';
    }
  }
  else {
    return url.split('#')[0];
  }
};
