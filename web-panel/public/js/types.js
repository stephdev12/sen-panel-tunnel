/* Création guidée des types (applis classiques) et des connexions Surfeo :
   tout est prérempli avec les réglages du serveur choisi, et l'aperçu montre le résultat. */
(function () {
  'use strict';
  var S = window.Surfeo; if (!S) return;
  var $ = function (s, r) { return r.querySelector(s); }, $$ = function (s, r) { return [].slice.call(r.querySelectorAll(s)); };
  var NOTES = { user: 'le nom du client', pass: 'son mot de passe', expiry: 'sa date de fin', conn: 'son nombre d\'appareils', link: 'son lien personnel' };

  /** "vless://id@hôte:port?…#nom" -> réglages, ou null */
  function parseLink(text) {
    var m = String(text).trim().match(/^(vless|trojan):\/\/[^@\s]+@(\[[^\]]+\]|[^:/?#\s]+):(\d+)\/?(?:\?([^#\s]*))?/i);
    if (!m) return null;
    var q = new URLSearchParams(m[4] || ''), tls = /^(tls|reality)$/i.test(q.get('security') || '');
    return { protocol: m[1].toLowerCase(), address: m[2], port: m[3], tls: tls, host: q.get('host') || q.get('sni') || m[2], sni: q.get('sni') || '', path: (q.get('path') || '/').split('?')[0], ws: (q.get('type') || 'ws') === 'ws' };
  }
  function box(form, name) { return $('input[type=checkbox][name="' + name + '"]', form); }
  function put(form, name, v) { var el = $('[name="' + name + '"]:not([type=radio]):not([type=hidden])', form); if (el) el.value = v; }
  function pasted(form, done) {
    var inp = $('[data-paste]', form); if (!inp) return;
    inp.addEventListener('input', function () {
      var v = inp.value.trim(); if (v.length < 12) return;
      var l = parseLink(v);
      if (!l) { if (/^[a-z]+:\/\//i.test(v) && !/^(vless|trojan):/i.test(v)) { S.toast('Seuls les liens vless:// et trojan:// sont acceptés.', true); inp.value = ''; } return; }
      if (!l.ws) { S.toast('Ce lien n\'utilise pas WebSocket : il ne marchera pas avec vos serveurs.', true); inp.value = ''; return; }
      done(l); inp.value = ''; S.toast('Lien lu : les champs sont remplis');
    });
  }

  /* ---------- type de compte ---------- */
  function typeForm(form) {
    var conf = JSON.parse(form.dataset.conf), area = $('[name=lines]', form), list = $('[data-lines]', form), view = $('[data-preview]', form), hint = $('[data-preview-hint]', form);
    var kind = function () { return form.elements.kind.value; };
    var node = function () {
      if (conf.fixed) return conf.nodes.filter(function (n) { return n.id === conf.fixed.node; })[0] || conf.nodes[0];
      var c = $('[name=node_ids]:checked', form) || $('[name=node_ids]', form); return conf.nodes.filter(function (n) { return String(n.id) === c.value; })[0] || conf.nodes[0];
    };
    var touched = !!conf.fixed;
    if (!area.value.trim()) area.value = conf.defaults[kind()];

    function vars() {
      var n = node(), v = Object.assign({}, n.vars, { user: 'aicha2026', pass: 'k7m2p9xq', uuid: '5f1c…e2', expiry: new Date(Date.now() + 30 * 864e5).toLocaleDateString('fr-FR'), conn: '1' });
      if (kind().indexOf('v2ray') === 0) {
        var val = function (k) { return fill(form.elements['v2_' + k].value, v); }, tls = box(form, 'v2_tls').checked, path = val('path') || conf.paths[kind()];
        if (path[0] !== '/') path = '/' + path;
        v.path = path; v.host = val('host');
        v.link = (kind() === 'v2ray_vless' ? 'vless' : 'trojan') + '://5f1c…e2@' + val('address') + ':' + val('port') + '?security=' + (tls ? 'tls&sni=' + val('sni') + (box(form, 'v2_insecure').checked ? '&allowInsecure=1' : '') : 'none') + '&type=ws&host=' + val('host') + '&path=' + path;
      }
      return v;
    }
    function fill(s, v) { return String(s || '').replace(/\{(\w+)\}/g, function (all, k) { return k in v ? v[k] : all; }); }

    function row(label, value) {
      var d = document.createElement('div'); d.className = 'line';
      var w = document.createElement('div'), l = document.createElement('input'), x = document.createElement('button');
      w.className = 'grow'; l.className = 'l'; l.value = label; l.placeholder = 'Nom de la ligne'; l.setAttribute('aria-label', 'Nom de la ligne');
      x.type = 'button'; x.className = 'round'; x.innerHTML = S.icon('x'); x.setAttribute('aria-label', 'Retirer la ligne ' + label);
      x.addEventListener('click', function () { d.remove(); sync(); });
      w.appendChild(l);
      var v = document.createElement('input'); v.className = 'v'; v.value = value; v.placeholder = 'Vide : non envoyée'; v.autocapitalize = 'none'; v.spellcheck = false; v.setAttribute('aria-label', 'Contenu');
      var auto = value.match(/^\{(\w+)\}$/);
      if (auto) { // rempli tout seul : montré en clair, modifiable d'un toucher
        var b = document.createElement('button'); b.type = 'button'; b.className = 'auto'; b.dataset.key = auto[1]; v.hidden = true;
        b.addEventListener('click', function () { b.remove(); v.hidden = false; v.focus(); });
        w.appendChild(b);
      }
      w.appendChild(v); d.appendChild(w); d.appendChild(x); return d;
    }
    function build() {
      list.textContent = '';
      area.value.split('\n').forEach(function (t) { var i = t.indexOf(':'); if (i > 0) list.appendChild(row(t.slice(0, i).trim(), t.slice(i + 1).trim())); });
      draw();
    }
    function sync() {
      touched = true;
      area.value = $$('.line', list).map(function (d) { var l = $('.l', d).value.replace(/:/g, ' ').trim(); return l ? l + ': ' + $('.v', d).value.trim() : ''; }).filter(Boolean).join('\n');
      draw();
    }
    function draw() {
      var v = vars(), n = node();
      $$('.auto', list).forEach(function (b) { var k = b.dataset.key; b.textContent = 'Automatique : ' + (NOTES[k] || v[k] || 'adresse du serveur'); });
      view.textContent = '';
      area.value.split('\n').forEach(function (t) {
        var i = t.indexOf(':'); if (i <= 0) return; var val = fill(t.slice(i + 1).trim(), v); if (!val) return;
        var d = document.createElement('div'), g = document.createElement('span'), a = document.createElement('span'), c = document.createElement('span');
        g.className = 'grow'; a.className = 'k'; c.className = 'v'; a.textContent = t.slice(0, i).trim(); c.textContent = val; g.appendChild(a); g.appendChild(c); d.appendChild(g); view.appendChild(d);
      });
      hint.textContent = n.vars.cdn ? 'Exemple avec ' + n.name + '.' : n.name + ' n\'a pas encore d\'adresse : ajoutez son IP ou son domaine dans Serveurs.';
    }
    list.addEventListener('input', sync);
    $('[data-add-line]', form).addEventListener('click', function () { var r = row('', ''); list.appendChild(r); $('.l', r).focus(); });
    $('[data-reset-lines]', form).addEventListener('click', function () { area.value = conf.defaults[kind()]; touched = false; build(); });
    form.addEventListener('change', function (e) {
      if (e.target.name === 'kind') { if (!touched) area.value = conf.defaults[kind()]; else if (Object.keys(conf.defaults).some(function (k) { return area.value === conf.defaults[k]; })) area.value = conf.defaults[kind()]; build(); return; }
      if (e.target.name === 'v2_tls') { var p = form.elements.v2_port; if (e.target.checked && p.value === '80') p.value = '443'; if (!e.target.checked && p.value === '443') p.value = '80'; }
      draw();
    });
    form.addEventListener('input', function (e) { if (!list.contains(e.target)) draw(); });
    pasted(form, function (l) {
      var r = $('[name=kind][value=v2ray_' + l.protocol + ']', form); if (r && r.type === 'radio' && !r.checked) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); }
      put(form, 'v2_address', l.address); put(form, 'v2_port', l.port); put(form, 'v2_host', l.host); put(form, 'v2_sni', l.sni || l.host); put(form, 'v2_path', l.path); box(form, 'v2_tls').checked = l.tls; draw();
    });
    build();
  }

  /* ---------- connexion de l'appli Surfeo ---------- */
  function profileForm(form) {
    var conf = JSON.parse(form.dataset.conf); var dirty = {};
    var kind = function () { return form.elements.kind.value; };
    form.addEventListener('input', function (e) { if (e.target.name) dirty[e.target.name] = true; });
    var node = function () { var v = $('[data-node]', form).value; return conf.nodes.filter(function (n) { return String(n.id) === String(v); })[0]; };
    var soft = function (name, v) { if (!dirty[name]) put(form, name, v); }; // ne remplace jamais ce que l'admin a tapé
    function prefill() {
      var n = node(), v = n ? n.vars : {}, k = kind(), t = box(form, 'tls');
      soft('host', (k === 'udp' ? v.ip : v.cdn) || '');
      if (!dirty.tls) t.checked = k === 'v2ray';
      soft('port', k === 'udp' ? 7300 : (t.checked ? 443 : 80));
      var proto = $('[name=protocol]:checked', form).value;
      soft('path', k === 'v2ray' ? conf.paths[proto] : (v.path || '/sen'));
      soft('payload', k === 'ssh' ? conf.payload.replace('{path}', v.path || '/sen') : '');
    }
    form.addEventListener('change', function (e) {
      var n = e.target.name; if (n) dirty[n] = true;
      // le chemin SSH est écrit dans le payload : changer l'un change l'autre
      if (n === 'path' && kind() === 'ssh') { var pl = form.elements.payload, to = e.target.value || '/sen'; pl.value = /^\S+\s+\S+\s+HTTP/.test(pl.value) ? pl.value.replace(/^(\S+\s+)\S+/, function (a, b) { return b + to; }) : conf.payload.replace('{path}', to); }
      if (conf.edit) {
        if (n !== 'tls') return;
        var p = form.elements.port; if (e.target.checked && p.value === '80') p.value = 443; if (!e.target.checked && p.value === '443') p.value = 80; return;
      }
      if (n === 'kind' || n === 'node_id' || n === 'tls' || n === 'protocol') prefill();
    });
    pasted(form, function (l) {
      $('[name=protocol][value=' + l.protocol + ']', form).checked = true;
      put(form, 'host', l.host); put(form, 'address', l.address === l.host ? '' : l.address); put(form, 'port', l.port); put(form, 'sni', l.sni); put(form, 'path', l.path); box(form, 'tls').checked = l.tls;
      ['protocol', 'host', 'address', 'port', 'sni', 'path', 'tls'].forEach(function (k) { dirty[k] = true; });
    });
    if (!conf.edit) prefill();
  }

  S.ready.push(function (root) {
    $$('form[data-guide]', root).forEach(function (f) {
      if (f.dataset.guided) return; f.dataset.guided = '1';
      (f.dataset.guide === 'type' ? typeForm : profileForm)(f);
    });
  });

  // page du client : bouton clair / sombre
  document.addEventListener('click', function (e) {
    if (!e.target.closest || !e.target.closest('[data-theme-toggle]')) return;
    var cur = document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    S.theme(cur === 'dark' ? 'light' : 'dark');
  });
})();
