const {tr, locale, setLanguage, activityText, roomStatus, eventLabel} = TerraLocale;

// Capture only the original, empty shell. Never crawl a rendered conversation,
// incoming message or attachment when the language changes.
function staticLabels() {
  const apply = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    if (node.parentElement.closest('script,style,svg')) continue;
    const value = node.data;
    if (/\p{Script=Han}/u.test(value)) {
      const label = value.trim(), text = node;
      apply.push(() => { text.data = value.replace(label, tr(label)); });
    }
  }
  for (const name of ['title','placeholder','aria-label']) {
    for (const el of document.querySelectorAll('['+name+']')) {
      const value = el.getAttribute(name);
      if (/\p{Script=Han}/u.test(value))
        apply.push(() => el.setAttribute(name, tr(value)));
    }
  }
  const language = document.getElementById('ui-language');
  language.addEventListener('change', () => setLanguage(language.value));
  function bind() {
    apply.forEach(fn => fn());
    language.value = locale();
    window.__TAURI__?.core?.invoke?.('tray_language', {language: locale()})?.catch(() => {});
  }
  bind();
  TerraLocale.subscribe(() => {
    bind();
    closed.clear();
    if (db) {
      render(false, true);
      displayDrafts();
    }
  });
}
staticLabels();
