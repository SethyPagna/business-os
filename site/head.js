document.documentElement.classList.add('js')
try {
  if (window.localStorage.getItem('bos-site-theme') === 'dark') {
    document.documentElement.setAttribute('data-theme', 'dark')
    const scheme = document.querySelector('meta[name="color-scheme"]')
    if (scheme) scheme.setAttribute('content', 'dark')
  }
} catch (e) { /* storage blocked: the light theme stays */ }
