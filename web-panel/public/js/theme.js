// Chargé avant l'affichage : applique le thème choisi sans éclair blanc.
try {
  var t = localStorage.getItem('surfeo-theme');
  if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
} catch (e) { /* stockage refusé : thème du téléphone */ }
