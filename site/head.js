document.documentElement.classList.add('js')
try {
  if (document.documentElement.hasAttribute('data-theme-picker')) {
    var chosen = window.sessionStorage.getItem('bos-site-theme')
    if (chosen === 'ink' || chosen === 'gold' || chosen === 'navy') document.documentElement.setAttribute('data-theme', chosen)
  }
} catch (e) { /* storage blocked: the default theme stays */ }
