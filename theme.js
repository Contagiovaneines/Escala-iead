// Antes do CSS, para a tela não piscar clara no modo noturno.
try { document.documentElement.dataset.theme = localStorage.getItem('escala-tema') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'); } catch { document.documentElement.dataset.theme = 'light'; }
