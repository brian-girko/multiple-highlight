/* global utils */

if (typeof importScripts !== 'undefined') {
  self.importScripts('/data/popup/utils.js');
}

// delete history when it is disabled
chrome.storage.onChanged.addListener(prefs => {
  if (prefs['history-enabled'] && prefs['history-enabled'].newValue === false) {
    chrome.storage.local.set({
      'history-cache': {}
    });
  }
});

//
chrome.commands.onCommand.addListener(async command => {
  if (command === 'ckey_highlight') {
    const tabs = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true
    });
    if (tabs.length) {
      const tab = tabs[0];
      const prefs = await chrome.storage.local.get(utils.prefs);
      // merge onto utils.prefs so that the generated CSS (colors,
      // custom-css, no-active-rule) reflects the stored options;
      // matches what the popup does before utils.inject
      Object.assign(utils.prefs, prefs);
      const ckey = utils.ckey(prefs['history-mode'], tab.url);

      let v = prefs['history-enabled'] && prefs['history-cache'][ckey] || null;
      // the history holds no copy (disabled, expired or empty): fall
      // back to the search the last session stashed in the tab, so
      // the shortcut also restores persistent highlights without
      // any history
      if (!v) {
        const r = await chrome.scripting.executeScript({
          target: {
            tabId: tab.id
          },
          func: () => self.gyhJud?.last || null
        });
        v = r[0]?.result || null;
      }
      if (v) {
        await utils.inject(tab.id);
        await chrome.scripting.executeScript({
          target: {
            tabId: tab.id
          },
          injectImmediately: true,
          files: ['/data/inject/control.js']
        });

        const port = chrome.tabs.connect(tab.id, {
          name: 'highlight'
        });
        port.postMessage({
          method: 'search',
          query: v.query,
          // the stash carries the separator and the prefs of the
          // stashed search; the history copy is re-split with the
          // current separator like before
          separator: v.separator || prefs.separator,
          // only the values the content script reads; the full set
          // (history cache, colors, custom CSS, ...) stays here where
          // utils.css() needs it for the stylesheet
          prefs: v.prefs || {
            'min-length': prefs['min-length'],
            'auto-refresh': prefs['auto-refresh'],
            'native-selection': prefs['native-selection'],
            'selection-anchor': prefs['selection-anchor'],
            'center-anchor': prefs['center-anchor'],
            'scroll-into-view': prefs['scroll-into-view'],
            'keyword-colors': prefs['keyword-colors']
          },
          origin: 'background'
        });
        // persist the mutated keyword-colors map the controller
        // reports back through the stat message
        port.onMessage.addListener(request => {
          if (request.method === 'stat' && request.keywordColors) {
            chrome.storage.local.set({
              'keyword-colors': request.keywordColors
            });
          }
        });
      }
    }
  }
  else if (command === 'remove_highlight') {
    const tabs = await chrome.tabs.query({
      active: true,
      lastFocusedWindow: true
    });
    if (tabs.length) {
      const [tab] = tabs;
      // a connected controller keeps its search state (last, docRanges,
      // total) in memory and would repaint the registries on the next
      // navigation or auto-refresh; tear the live controllers down
      // first. a message instead of a port: connecting would spawn a
      // fresh controller that rebuilds the removed search from the
      // stash. no listener means nothing is connected and the wipe
      // below runs alone
      await chrome.tabs.sendMessage(tab.id, {
        method: 'remove'
      }).catch(() => {});
      // the native active match is the real document selection; only
      // with that pref is the selection extension-owned. the default
      // mirrors the popup's (utils.prefs) so an unset storage entry
      // still matches what the controller does
      const prefs = await chrome.storage.local.get({'native-selection': true});
      const native = prefs['native-selection'] === true;
      await chrome.scripting.executeScript({
        target: {
          tabId: tab.id
        },
        injectImmediately: true,
        args: [native],
        func: native => {
          // collect this document plus all accessible (same-origin)
          // subframes, at any depth
          const wins = [window];
          const walk = win => {
            for (let i = 0; i < win.frames.length; i += 1) {
              const frame = win.frames[i];
              try {
                frame.location.href;
                wins.push(frame);
                walk(frame);
              }
              catch (e) {}
            }
          };
          walk(window);
          // clear only the extension-owned registries; every name
          // carries the 'msh-' prefix, so the website's own highlights
          // in the same registry API can never match them
          const names = ['msh-type-_', 'msh-deco-u', 'msh-deco-b'];
          for (const ch of 'abcdefghij') {
            names.push('msh-type-' + ch, 'msh-fg-' + ch);
          }
          for (const win of wins) {
            try {
              for (const name of names) {
                win.CSS.highlights.get(name)?.clear();
              }
              // the controller may have activated a match in any frame;
              // without the flag the selection belongs to the user and
              // must survive the removal
              if (native) {
                win.getSelection()?.removeAllRanges();
              }
            }
            catch (e) {}
          }
          // an orphaned matcher worker (its controller is gone) must
          // not outlive the removal; a live controller terminated its
          // own in the remove handler
          self.gyhJud.rxWorker?.terminate();
          self.gyhJud.rxWorker = null;
          // reset the navigation state field-wise; replacing the
          // object would drop the rxWorker handle before a later
          // re-injection can terminate the worker it points at
          self.gyhJud.offset = 0;
          delete self.gyhJud.match;
          delete self.gyhJud.occ;
          self.gyhJud.total = 0;
          delete self.gyhJud.last;
        }
      });
    }
  }
});

/* FAQs & Feedback */
{
  const {management, runtime: {onInstalled, setUninstallURL, getManifest}, storage, tabs} = chrome;
  if (navigator.webdriver !== true) {
    const {homepage_url: page, name, version} = getManifest();
    onInstalled.addListener(({reason, previousVersion}) => {
      management.getSelf(({installType}) => installType === 'normal' && storage.local.get({
        'faqs': true,
        'last-update': 0
      }, prefs => {
        if (reason === 'install' || (prefs.faqs && reason === 'update')) {
          const doUpdate = (Date.now() - prefs['last-update']) / 1000 / 60 / 60 / 24 > 45;
          if (doUpdate && previousVersion !== version) {
            tabs.query({active: true, lastFocusedWindow: true}, tbs => tabs.create({
              url: page + '?version=' + version + (previousVersion ? '&p=' + previousVersion : '') + '&type=' + reason,
              active: reason === 'install',
              ...(tbs && tbs.length && {index: tbs[0].index + 1})
            }));
            storage.local.set({'last-update': Date.now()});
          }
        }
      }));
    });
    setUninstallURL(page + '?rd=feedback&name=' + encodeURIComponent(name) + '&version=' + version);
  }
}
