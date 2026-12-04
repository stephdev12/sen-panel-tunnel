// SEN PANEL TUNNEL — Minimalist panel behaviors with Lucide icons

(function () {
  function initLucide() {
    if (typeof lucide !== 'undefined' && lucide.createIcons) {
      lucide.createIcons();
    }
  }

  function attachPasswordToggles() {
    document.querySelectorAll('input[type="password"]').forEach((input) => {
      if (input.dataset.toggleAttached) return;
      input.dataset.toggleAttached = '1';

      const wrapper = document.createElement('div');
      wrapper.className = 'password-field';
      input.parentNode.insertBefore(wrapper, input);
      wrapper.appendChild(input);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'password-toggle';
      btn.setAttribute('aria-label', 'Afficher le mot de passe');
      btn.tabIndex = -1;
      btn.innerHTML = '<i data-lucide="eye" style="width:16px;height:16px;"></i>';
      wrapper.appendChild(btn);

      btn.addEventListener('click', () => {
        const willShow = input.type === 'password';
        input.type = willShow ? 'text' : 'password';
        btn.innerHTML = willShow
          ? '<i data-lucide="eye-off" style="width:16px;height:16px;"></i>'
          : '<i data-lucide="eye" style="width:16px;height:16px;"></i>';
        btn.setAttribute('aria-label', willShow ? 'Masquer le mot de passe' : 'Afficher le mot de passe');
        initLucide();
      });
    });
  }

  function attachActionMenus() {
    document.querySelectorAll('[data-menu-toggle]').forEach((btn) => {
      if (btn.dataset.menuAttached) return;
      btn.dataset.menuAttached = '1';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const menu = btn.closest('.action-menu');
        const wasOpen = menu.classList.contains('open');
        document.querySelectorAll('.action-menu.open').forEach((m) => m.classList.remove('open'));
        if (!wasOpen) menu.classList.add('open');
      });
    });
    document.addEventListener('click', () => {
      document.querySelectorAll('.action-menu.open').forEach((m) => m.classList.remove('open'));
    });
  }

  function showCopyToast(message) {
    let toast = document.querySelector('.copy-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'copy-toast';
      document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => toast.classList.remove('show'), 1800);
  }

  function attachCopyButtons() {
    document.querySelectorAll('[data-copy-target]').forEach((btn) => {
      if (btn.dataset.copyAttached) return;
      btn.dataset.copyAttached = '1';
      btn.addEventListener('click', () => {
        const source = document.getElementById(btn.dataset.copyTarget);
        if (!source) return;
        const text = (source.value !== undefined ? source.value : source.textContent).trim();
        const done = () => {
          showCopyToast(btn.dataset.copiedLabel || 'Copié !');
          document.querySelectorAll('.action-menu.open').forEach((m) => m.classList.remove('open'));
        };
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(text).then(done).catch(done);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); } catch { /* best effort */ }
          document.body.removeChild(ta);
          done();
        }
      });
    });
  }

  // ---- v3: dialogs (bottom sheets), tabs, search/filter, flash, theme, expandable items ----
  function attachDialogs() {
    document.querySelectorAll('[data-open]').forEach((btn) => {
      if (btn.dataset.openAttached) return;
      btn.dataset.openAttached = '1';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const dlg = document.getElementById(btn.dataset.open);
        if (!dlg || !dlg.showModal) return;
        // A dialog inside a hidden tab panel cannot render: hoist it to <body> first.
        if (dlg.parentElement !== document.body) document.body.appendChild(dlg);
        dlg.showModal();
        initLucide();
      });
    });
    document.querySelectorAll('dialog.sheet').forEach((dlg) => {
      if (dlg.dataset.dlgAttached) return;
      dlg.dataset.dlgAttached = '1';
      // click on the backdrop closes the sheet
      dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
      dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close()));
    });
  }

  function attachTabs() {
    document.querySelectorAll('[data-tabs]').forEach((bar) => {
      const key = 'tab:' + location.pathname + ':' + bar.dataset.tabs;
      const tabs = bar.querySelectorAll('.tab');
      function activate(name) {
        let found = false;
        tabs.forEach((t) => {
          const on = t.dataset.tab === name;
          if (on) found = true;
          t.classList.toggle('active', on);
          const panel = document.getElementById(t.dataset.tab);
          if (panel) panel.classList.toggle('active', on);
        });
        if (found) { try { sessionStorage.setItem(key, name); } catch (e) { /* private mode */ } }
        return found;
      }
      tabs.forEach((t) => t.addEventListener('click', () => {
        activate(t.dataset.tab);
        if (history.replaceState) history.replaceState(null, '', '#' + t.dataset.tab);
      }));
      const fromHash = location.hash.slice(1);
      let saved = null;
      try { saved = sessionStorage.getItem(key); } catch (e) { /* ignore */ }
      if (!(fromHash && activate(fromHash)) && !(saved && activate(saved)) && tabs[0]) activate(tabs[0].dataset.tab);
    });
  }

  function attachFilters() {
    document.querySelectorAll('[data-list]').forEach((list) => {
      const id = list.id;
      const search = document.querySelector('[data-search-for="' + id + '"]');
      const chips = document.querySelectorAll('[data-filter-for="' + id + '"] .chip');
      const empty = document.querySelector('[data-empty-for="' + id + '"]');
      let filter = 'all';
      const norm = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
      const key = 'filter:' + location.pathname + ':' + id;
      function save() {
        try { sessionStorage.setItem(key, JSON.stringify({ q: search ? search.value : '', f: filter })); } catch (e) { /* ignore */ }
      }
      function apply() {
        const q = norm(search ? search.value : '');
        save();
        let shown = 0;
        list.querySelectorAll('[data-search]').forEach((el) => {
          const okText = !q || norm(el.dataset.search).includes(q);
          const okFilter = filter === 'all' || (el.dataset.tags || '').split(' ').includes(filter);
          const visible = okText && okFilter;
          el.style.display = visible ? '' : 'none';
          if (visible) shown += 1;
        });
        if (empty) empty.style.display = shown === 0 ? 'block' : 'none';
      }
      if (search) {
        search.addEventListener('input', apply);
        search.addEventListener('search', apply);
      }
      chips.forEach((c) => c.addEventListener('click', () => {
        chips.forEach((x) => x.classList.remove('active'));
        c.classList.add('active');
        filter = c.dataset.filter;
        apply();
      }));
      // restore after a reload / auto-refresh
      try {
        const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (saved) {
          if (search && saved.q) search.value = saved.q;
          if (saved.f && saved.f !== 'all') {
            const chip = Array.from(chips).find((c) => c.dataset.filter === saved.f);
            if (chip) { chips.forEach((x) => x.classList.remove('active')); chip.classList.add('active'); filter = saved.f; }
          }
          if (saved.q || (saved.f && saved.f !== 'all')) apply();
        }
      } catch (e) { /* ignore */ }
    });
  }

  function attachExpanders() {
    document.querySelectorAll('[data-expand]').forEach((btn) => {
      if (btn.dataset.expAttached) return;
      btn.dataset.expAttached = '1';
      btn.addEventListener('click', () => {
        const item = btn.closest('.item');
        if (!item) return;
        const panel = btn.dataset.expand;
        const already = item.classList.contains('open') && item.dataset.panel === panel;
        item.querySelectorAll('.item-details [data-panel]').forEach((p) => { p.style.display = p.dataset.panel === panel ? '' : 'none'; });
        item.dataset.panel = panel;
        item.classList.toggle('open', !already);
      });
    });
  }

  function attachFlash() {
    document.querySelectorAll('.flash').forEach((f) => {
      const hide = () => { f.classList.add('hide'); setTimeout(() => f.remove(), 300); };
      const btn = f.querySelector('.close');
      if (btn) btn.addEventListener('click', hide);
      // errors stay until dismissed, successes fade out
      if (!f.classList.contains('error')) setTimeout(hide, 5000);
    });
    // strip ?success=/?error= so a refresh does not replay the message
    if (/[?&](success|error)=/.test(location.search) && history.replaceState) {
      const url = new URL(location.href);
      url.searchParams.delete('success');
      url.searchParams.delete('error');
      history.replaceState(null, '', url.pathname + (url.search || '') + location.hash);
    }
  }

  function attachTheme() {
    document.querySelectorAll('[data-theme-toggle]').forEach((b) => b.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('theme', next); } catch (e) { /* ignore */ }
    }));
  }

  function attachConfirms() {
    document.querySelectorAll('form[data-confirm]').forEach((f) => {
      if (f.dataset.confAttached) return;
      f.dataset.confAttached = '1';
      f.addEventListener('submit', (e) => { if (!confirm(f.dataset.confirm)) e.preventDefault(); });
    });
  }

  // Dashboards refresh themselves so usage and online counts keep moving, but never while
  // the user is typing, has a dialog open or has expanded an item.
  function attachAutoRefresh() {
    const host = document.querySelector('[data-autorefresh]');
    if (!host) return;
    const every = Math.max(30, parseInt(host.dataset.autorefresh, 10) || 60) * 1000;
    setInterval(() => {
      if (document.hidden) return;
      if (document.querySelector('dialog[open], .item.open, .action-menu.open')) return;
      const a = document.activeElement;
      if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
      const y = window.scrollY;
      try { sessionStorage.setItem('scroll:' + location.pathname, String(y)); } catch (e) { /* ignore */ }
      location.reload();
    }, every);
    try {
      const saved = sessionStorage.getItem('scroll:' + location.pathname);
      if (saved) { window.scrollTo(0, parseInt(saved, 10) || 0); sessionStorage.removeItem('scroll:' + location.pathname); }
    } catch (e) { /* ignore */ }
  }

  function initAll() {
    initLucide();
    attachPasswordToggles();
    attachActionMenus();
    attachCopyButtons();
    attachDialogs();
    attachTabs();
    attachFilters();
    attachExpanders();
    attachFlash();
    attachTheme();
    attachConfirms();
    attachAutoRefresh();
    initLucide();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAll);
  } else {
    initAll();
  }
})();
