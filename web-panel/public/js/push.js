/* Notifications du téléphone (Web Push), pour le client et pour le revendeur.
   <button data-push="/client/xxx/push" data-push-scope="/client/"> */
(function () {
  'use strict';
  var bytes = function (b64) { var p = '='.repeat((4 - b64.length % 4) % 4), r = atob((b64 + p).replace(/-/g, '+').replace(/_/g, '/')), a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a; };
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('[data-push]').forEach(function (btn) {
      var url = btn.dataset.push, box = btn.closest('[data-push-box]') || btn, hint = box.querySelector('[data-push-hint]');
      var say = function (t) { if (hint) { hint.textContent = t || ''; hint.hidden = !t; } };
      var set = function (on) { btn.setAttribute('aria-checked', on ? 'true' : 'false'); };
      var post = function (path, body) { return fetch(url + path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' }, body: JSON.stringify(body) }); };
      var ok = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
      var ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
      var app = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
      fetch(url, { cache: 'no-store', credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (info) {
        if (!info || !info.available || info.unlimited) return;
        box.hidden = false;
        if (!ok) {
          btn.disabled = true;
          say(ios && !app ? 'Sur iPhone : touchez Partager, puis « Sur l\'écran d\'accueil ». Ouvrez ensuite la page depuis cette icône.' : 'Ce navigateur ne permet pas les notifications. Essayez avec Chrome.');
          return;
        }
        return navigator.serviceWorker.register('/sw-client.js', { scope: btn.dataset.pushScope }).then(function (reg) {
          return reg.pushManager.getSubscription().then(function (s) {
            set(!!s && Notification.permission === 'granted');
            btn.addEventListener('click', function () {
              btn.disabled = true; say('');
              reg.pushManager.getSubscription().then(function (cur) {
                if (cur && btn.getAttribute('aria-checked') === 'true') return post('/unsubscribe', { endpoint: cur.endpoint }).then(function () { return cur.unsubscribe(); }).then(function () { set(false); });
                return Notification.requestPermission().then(function (perm) {
                  if (perm !== 'granted') { say('Les notifications sont bloquées. Autorisez-les dans les réglages du navigateur, puis réessayez.'); return; }
                  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(info.publicKey) }).then(function (ns) {
                    return post('/subscribe', { subscription: ns.toJSON() }).then(function (r) {
                      if (r.status === 429) { ns.unsubscribe(); say('Déjà activées sur 5 appareils.'); return; }
                      if (!r.ok) throw new Error('subscribe');
                      set(true);
                    });
                  });
                });
              }).catch(function () { say('Activation impossible pour le moment. Réessayez.'); }).then(function () { btn.disabled = false; });
            });
          });
        });
      }).catch(function () { /* notifications indisponibles : la carte reste cachée */ });
    });
  });
})();
