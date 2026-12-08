/* Tema guardado antes de pintar (mismo que CONTROL: 'excavadora.theme'). Archivo externo porque la CSP no permite scripts en línea. */
try {
  document.documentElement.dataset.theme = localStorage.getItem('excavadora.theme')
    || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
} catch { /* tema oscuro */ }
