/* Surfeo — comportements communs : feuilles, formulaires, copie, recherche, chiffres en direct. */
(function () {
  'use strict';
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var assetV = document.documentElement.dataset.v || '';
  var icon = function (n) { return '<svg class="ic" aria-hidden="true"><use href="/img/icons.svg?v=' + assetV + '#' + n + '"></use></svg>'; };
  var S = window.Surfeo = { icon: icon, ready: [] };

  /* ---------- petits messages ---------- */
  function toast(text, bad) {
    var box = $('#toasts'); if (!box || !text) return;
    var t = document.createElement('div');
    t.className = 'toast' + (bad ? ' bad' : ''); t.setAttribute('role', bad ? 'alert' : 'status');
    t.innerHTML = icon(bad ? 'circle-alert' : 'check'); t.appendChild(document.createTextNode(text));
    box.appendChild(t);
    // remis au premier plan, au-dessus d'une feuille ouverte
    if (box.showPopover) { try { box.hidePopover(); } catch (e) { /* déjà fermé */ } try { box.showPopover(); } catch (e) { /* ancien navigateur */ } }
    setTimeout(function () { t.classList.add('out'); setTimeout(function () { t.remove(); }, 220); }, bad ? 6000 : 3200);
  }
  S.toast = toast;

  /* ---------- feuilles ---------- */
  function open(d) { if (d && !d.open) { d.tabIndex = -1; d.showModal(); d.focus({ preventScroll: true }); document.documentElement.style.overflow = 'hidden'; } }
  function close(d) { if (d && d.open) d.close(); }
  function wire(d) {
    if (d.dataset.wired) return; d.dataset.wired = '1';
    d.addEventListener('click', function (e) { if (e.target === d) close(d); });
    d.addEventListener('close', function () { if (!$('dialog[open]')) document.documentElement.style.overflow = ''; });
    // tirer la poignée vers le bas pour fermer
    var y0 = null, dy = 0, t0 = 0;
    d.addEventListener('pointerdown', function (e) { if (e.pointerType !== 'mouse' && e.target.closest('.grab, .sheet-h') && !e.target.closest('button')) { y0 = e.clientY; t0 = e.timeStamp; dy = 0; d.setPointerCapture(e.pointerId); } });
    d.addEventListener('pointermove', function (e) { if (y0 === null) return; dy = Math.max(0, e.clientY - y0); d.style.transition = 'none'; d.style.transform = 'translateY(' + dy + 'px)'; });
    var end = function (e) {
      if (y0 === null) return; var v = dy / Math.max(1, e.timeStamp - t0); y0 = null; d.style.transition = ''; d.style.transform = '';
      if (dy > d.offsetHeight * 0.3 || v > 0.5) close(d);
    };
    d.addEventListener('pointerup', end); d.addEventListener('pointercancel', end);
  }
  S.open = open; S.close = close;

  function load(url, wide) {
    var d = $('#sheet'); if (!d) { location.href = url; return; }
    fetch(url, { headers: { 'X-Requested-With': 'fetch' }, credentials: 'same-origin' }).then(function (r) {
      if (r.status === 401) { location.href = '/login?why=session'; return null; }
      if (!r.ok) throw new Error('http');
      return r.text();
    }).then(function (html) {
      if (html === null) return;
      d.classList.toggle('wide', !!wide);
      $('.sheet-in', d).innerHTML = html;
      init(d); open(d);
      var b = $('.sheet-b', d); if (b) b.scrollTop = 0;
    }).catch(function () { toast('Connexion impossible. Vérifiez votre réseau.', true); });
  }
  S.load = load;

  /* ---------- confirmation ---------- */
  function ask(el) {
    return new Promise(function (done) {
      var d = $('#ask'); if (!d) return done(window.confirm(el.dataset.confirm));
      $('[data-ask-title]', d).textContent = el.dataset.confirmTitle || 'Confirmer ?';
      $('[data-ask-text]', d).textContent = el.dataset.confirm;
      var ok = $('[data-ask-ok]', d); ok.textContent = el.dataset.confirmOk || 'Confirmer';
      ok.className = 'btn full ' + (el.dataset.confirmSoft != null ? 'main-btn' : 'solid-danger');
      var res = false;
      ok.onclick = function () { res = true; close(d); };
      d.addEventListener('close', function () { done(res); }, { once: true });
      open(d);
    });
  }

  /* ---------- envoi d'un formulaire sans perdre la saisie ---------- */
  function send(form, submitter) {
    var data = new URLSearchParams(new FormData(form));
    if (submitter && submitter.name) data.set(submitter.name, submitter.value);
    var btns = $$('button', form).concat(submitter && !form.contains(submitter) ? [submitter] : []);
    btns.forEach(function (b) { b.setAttribute('aria-busy', 'true'); });
    var err = $('.form-err', form); if (err) err.classList.remove('show');
    var fail = function (msg) {
      btns.forEach(function (b) { b.removeAttribute('aria-busy'); });
      if (err) { $('span', err).textContent = msg; err.classList.add('show'); err.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } else toast(msg, true);
    };
    fetch(form.action, { method: 'POST', body: data, credentials: 'same-origin', headers: { 'X-Requested-With': 'fetch' } }).then(function (r) {
      if (r.status === 401) { location.href = '/login?why=session'; return; }
      return r.json().catch(function () { return { error: 'Le panel n\'a pas pu répondre (erreur ' + r.status + ').' }; }).then(function (j) {
        if (!j.to) return fail(j.error || 'L\'action n\'a pas abouti.');
        var here = location.pathname + location.search;
        if (j.to === here || j.to === location.pathname) { history.replaceState(null, '', j.to); location.reload(); } else location.href = j.to;
      });
    }).catch(function () { fail('Connexion impossible. Vérifiez votre réseau, puis réessayez.'); });
  }

  document.addEventListener('submit', function (e) {
    var f = e.target;
    if (f.method !== 'post' || f.dataset.plain != null) return;
    e.preventDefault();
    if (f.dataset.sending) return;
    var go = function () { send(f, e.submitter); };
    var el = e.submitter && e.submitter.dataset.confirm ? e.submitter : f;
    if (el.dataset.confirm) ask(el).then(function (ok) { if (ok) go(); }); else go();
  });

  /* ---------- clics ---------- */
  function copy(text, label) {
    var ok = function () { toast(label || 'Copié'); };
    var old = function () {
      var a = document.createElement('textarea'); a.value = text; a.style.cssText = 'position:fixed;opacity:0;font-size:16px';
      ($('dialog[open]') || document.body).appendChild(a); a.select(); try { document.execCommand('copy'); ok(); } catch (e) { toast('Copie impossible', true); } a.remove();
    };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(ok, old); else old();
  }
  S.copy = copy;

  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-load],[data-sheet],[data-close],[data-copy],[data-copy-from],[data-share],[data-eye],[data-fill],[data-theme-set],[data-random]');
    if (!t) return;
    var d = t.dataset;
    if (d.load != null) { e.preventDefault(); load(d.load || t.getAttribute('href'), d.wide != null); return; }
    if (d.sheet) { e.preventDefault(); var dl = $(d.sheet); wire(dl); open(dl); return; }
    if (d.close != null) { close(t.closest('dialog')); return; }
    if (d.copy != null) { copy(d.copy, d.copied); return; }
    if (d.copyFrom) { var src = $(d.copyFrom); copy(src.value != null && src.value !== undefined ? src.value : src.textContent, d.copied); return; }
    if (d.share != null) {
      if (navigator.share) navigator.share({ text: d.share, title: d.shareTitle || 'Surfeo' }).catch(function () { /* annulé */ }); else copy(d.share, 'Copié : collez-le où vous voulez');
      return;
    }
    if (d.eye != null) { var inp = $('input', t.parentNode); var show = inp.type === 'password'; inp.type = show ? 'text' : 'password'; t.innerHTML = icon(show ? 'eye-off' : 'eye'); t.setAttribute('aria-label', show ? 'Cacher le mot de passe' : 'Voir le mot de passe'); return; }
    if (d.fill) { var target = $(d.fill, t.closest('form') || document); target.value = d.value; target.dispatchEvent(new Event('input', { bubbles: true })); return; }
    if (d.random != null) {
      var a = 'abcdefghjkmnpqrstuvwxyz23456789', r = new Uint32Array(10), s = ''; crypto.getRandomValues(r); r.forEach(function (n) { s += a[n % a.length]; });
      var ri = $('input', t.parentNode); ri.value = s; ri.type = 'text'; return;
    }
    if (d.themeSet) setTheme(d.themeSet);
  });

  // valeur du jour touché ou survolé dans un historique
  ['click', 'mouseover', 'focusin'].forEach(function (ev) {
    document.addEventListener(ev, function (e) {
      var b = e.target.closest && e.target.closest('[data-day]'); if (!b) return;
      $('[data-day-val]', b.closest('[data-days]')).textContent = b.dataset.day;
    });
  });
  document.addEventListener('mouseout', function (e) {
    var w = e.target.closest && e.target.closest('[data-days]'); if (!w || w.contains(e.relatedTarget)) return;
    var v = $('[data-day-val]', w); v.textContent = v.dataset.total;
  });

  /* ---------- thème ---------- */
  function setTheme(v) {
    try { if (v === 'auto') localStorage.removeItem('surfeo-theme'); else localStorage.setItem('surfeo-theme', v); } catch (e) { /* stockage refusé */ }
    if (v === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = v;
  }
  S.theme = setTheme;
  document.addEventListener('change', function (e) {
    var el = e.target;
    if (el.name === 'surfeo-theme') setTheme(el.value);
    // champs affichés selon un choix : data-when="duree=date" (plusieurs valeurs : a|b)
    if (el.form) when(el.form);
    if (el.dataset && el.dataset.autosubmit != null) el.form.requestSubmit();
  });
  function when(form) {
    $$('[data-when]', form).forEach(function (box) {
      var p = box.dataset.when.split('='), c = form.elements[p[0]];
      // case à cocher accompagnée d'un champ caché « 0 » : c'est la case qui compte
      if (c && !c.type && c.length) c = [].filter.call(c, function (x) { return x.type === 'checkbox'; })[0] || c;
      var v = !c ? '' : (c.type === 'checkbox' ? (c.checked ? '1' : '0') : (c.value || ''));
      var up = box.parentNode.closest('[data-when]'); // un bloc dans un bloc caché reste caché
      var on = p[1].split('|').indexOf(v) >= 0 && !(up && up.hidden);
      box.hidden = !on;
      $$('input,select,textarea', box).forEach(function (i) { i.disabled = !on; });
    });
  }
  S.when = when;

  /* ---------- recherche et filtres ---------- */
  function lists(root) {
    $$('[data-list]', root).forEach(function (list) {
      var id = list.dataset.list, q = $('[data-find="' + id + '"]'), none = $('[data-none="' + id + '"]'), btns = $$('[data-filter="' + id + '"]');
      var items = $$('[data-name]', list), f = '';
      var norm = function (s) { return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); };
      var run = function () {
        var s = q ? norm(q.value.trim()) : '', n = 0;
        items.forEach(function (it) {
          var ok = (!s || norm(it.dataset.name).indexOf(s) >= 0) && (!f || (' ' + it.dataset.state + ' ').indexOf(' ' + f + ' ') >= 0);
          it.hidden = !ok; if (ok) n++;
        });
        $$('[data-group]', list).forEach(function (g) { g.hidden = !$('[data-name]:not([hidden])', g); });
        if (none) none.hidden = n > 0 || !items.length;
        list.hidden = !n;
        list.dispatchEvent(new Event('shown', { bubbles: true }));
      };
      if (q) q.addEventListener('input', run);
      btns.forEach(function (b) {
        b.addEventListener('click', function () { f = b.dataset.value; btns.forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); }); run(); });
        if (b.dataset.value && location.hash === '#' + b.dataset.value) b.click();
      });
    });
  }

  /* ---------- cocher plusieurs lignes ---------- */
  function picker(root) {
    $$('form[data-picker]', root).forEach(function (form) {
      var id = form.dataset.picker, btn = $('[data-pick="' + id + '"]'), bar = $('.pickbar', form), all = $('[data-pick-all]', bar), del = $('[type=submit]', bar);
      if (!btn) return;
      var rows = function () { return $$('.pk', form).filter(function (r) { return !r.hidden; }); };
      var box = function (r) { return $('input[type=checkbox]', r); };
      var show = function () {
        // une ligne cachée par un filtre n'est jamais supprimée à l'insu de la personne
        $$('.pk[hidden] input', form).forEach(function (i) { i.checked = false; });
        var r = rows(), n = r.filter(function (x) { return box(x).checked; }).length;
        del.disabled = !n; $('[data-pick-n]', del).textContent = n ? 'Supprimer (' + n + ')' : 'Supprimer';
        all.textContent = r.length && n === r.length ? 'Tout décocher' : 'Tout cocher';
        form.dataset.confirmTitle = 'Supprimer ' + n + (n > 1 ? ' types ?' : ' type ?');
      };
      var mode = function (on) {
        form.classList.toggle('picking', on); bar.hidden = !on;
        btn.setAttribute('aria-pressed', on ? 'true' : 'false'); btn.textContent = on ? 'Annuler' : 'Sélectionner';
        $$('.pk > a', form).forEach(function (a) { a.inert = on; });
        if (!on) $$('.pk input', form).forEach(function (i) { i.checked = false; });
        show();
      };
      btn.addEventListener('click', function () { mode(!form.classList.contains('picking')); });
      all.addEventListener('click', function () { var r = rows(), on = r.some(function (x) { return !box(x).checked; }); r.forEach(function (x) { box(x).checked = on; }); show(); });
      form.addEventListener('change', show); form.addEventListener('shown', show);
    });
  }

  /* ---------- chiffres en direct ---------- */
  function live() {
    var url = document.body.dataset.live; if (!url) return;
    var last = null;
    var tick = function () {
      if (document.hidden) return;
      fetch(url, { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Requested-With': 'fetch' } }).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
        if (!j) return;
        Object.keys(j.text || {}).forEach(function (k) { $$('[data-live="' + k + '"]').forEach(function (el) { if (el.textContent !== j.text[k]) el.textContent = j.text[k]; }); });
        Object.keys(j.on || {}).forEach(function (k) { $$('[data-live-on="' + k + '"]').forEach(function (el) { el.classList.toggle('on', !!j.on[k]); }); });
        Object.keys(j.pct || {}).forEach(function (k) {
          var p = j.pct[k];
          $$('[data-live-meter="' + k + '"]').forEach(function (m) {
            m.style.setProperty('--v', p + '%'); m.setAttribute('aria-valuenow', p); var b = $('b', m); if (b) b.textContent = p + ' %';
            m.classList.toggle('zero', !p); m.classList.toggle('bad', p >= 90); m.classList.toggle('warn', p >= 75 && p < 90);
          });
        });
        if (j.requests != null) {
          $$('[data-badge="requests"]').forEach(function (b) { b.textContent = j.requests; b.hidden = !j.requests; });
          if (last !== null && j.newest > last) toast(j.latest ? j.latest + ' demande un forfait' : 'Nouvelle demande');
          last = j.newest;
        }
      }).catch(function () { /* réessai au prochain passage */ });
    };
    tick(); setInterval(tick, 20000);
    document.addEventListener('visibilitychange', tick);
  }

  function init(root) {
    $$('dialog', root).forEach(wire); if (root.tagName === 'DIALOG') wire(root);
    $$('form', root).forEach(when);
    lists(root); picker(root);
    var t = null; try { t = localStorage.getItem('surfeo-theme'); } catch (e) { /* stockage refusé */ }
    $$('input[name="surfeo-theme"]', root).forEach(function (i) { i.checked = i.value === (t || 'auto'); });
    S.ready.forEach(function (fn) { fn(root); });
  }
  S.init = init;

  document.addEventListener('DOMContentLoaded', function () {
    init(document);
    var box = $('#toasts');
    if (box) { if (box.dataset.ok) toast(box.dataset.ok); if (box.dataset.bad) toast(box.dataset.bad, true); }
    var auto = $('dialog[data-auto]'); if (auto) { wire(auto); open(auto); }
    if (document.body.dataset.autoload) load(document.body.dataset.autoload);
    else if (/[?&]nouveau=1/.test(location.search)) { var n = $('[data-new]'); if (n) n.click(); history.replaceState(null, '', location.pathname); }
    live();
  });
})();
