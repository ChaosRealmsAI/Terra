// The desktop client, standalone study and Android WebView all use this renderer.
// Only trusted icon names and route actions come from the caller. All message data
// goes through markdown-it (raw HTML off) or its escaping utility.
function createTerraMarkdown({ tr = (s) => s, icon, routes: mdRoutes = new Map(), externalTarget = false }) {
  const md = new TerraMarkdown.Markdown({ html: false, linkify: true, breaks: true, typographer: false });
  const { hljs } = TerraMarkdown;
  const esc = md.utils.escapeHtml;
  md.validateLink = (href) => {
    if (mdRoutes.has(href)) return true;
    if (!/^https?:\/\/[^\s<>]+$/i.test(href)) return false;
    try {
      const url = new URL(href);
      return !!url.hostname && !url.username && !url.password;
    } catch {
      return false;
    }
  };
  md.renderer.rules.link_open = (tokens, i) => {
    const token = tokens[i],
      href = token.attrGet('href') || '',
      act = mdRoutes.get(href);
    const extra = act
      ? 'data-act="' + act + '" aria-haspopup="dialog"'
      : 'rel="noopener noreferrer" referrerpolicy="no-referrer"';
    const target = !act && externalTarget ? ' target="_blank"' : '';
    return `<a href="${esc(href)}" ${extra}${target} title="${esc(token.attrGet('title') || (act ? tr("在当前页面查看") : href))}">`;
  };
  // Remote illustrations stay as descriptions. Actual pictures use the attachment viewer.
  md.renderer.rules.image = (tokens, i) =>
    `<span class="md-image">${icon('image')}${esc(tokens[i].content || tr("图片"))}</span>`;
  md.renderer.rules.table_open = () =>
    `<div class="md-table" tabindex="0" role="region" aria-label="${tr("表格")}"><table>`;
  md.renderer.rules.table_close = () => '</table></div>';
  function renderCode(tokens, i) {
    const token = tokens[i],
      raw = token.content.replace(/\n$/, '');
    const lang = token.info.trim().split(/\s+/)[0].slice(0, 64).toLowerCase();
    let html = esc(raw);
    if (lang && lang.length < 32 && raw.length < 50000 && hljs.getLanguage(lang)) {
      try {
        html = hljs.highlight(raw, { language: lang, ignoreIllegals: true }).value;
      } catch {}
    }
    return `<div class="md-code"><header><span class="truncate">${esc(lang || tr("代码"))}</span>
    <button data-act="copy-code" aria-label="${tr("复制代码")}">${icon('copy')}${tr("复制")}</button></header>
    <pre tabindex="0"><code>${html}</code></pre></div>`;
  }
  md.renderer.rules.code_block = md.renderer.rules.fence = renderCode;
  // Task lists are read-only. A checkbox represents the state the assistant reported.
  md.core.ruler.after('inline', 'task-list', (state) => {
    const list = state.tokens;
    for (let n = 2; n < list.length; n++) {
      if (
        list[n].type !== 'inline' ||
        list[n - 1].type !== 'paragraph_open' ||
        list[n - 2].type !== 'list_item_open'
      )
        continue;
      const head = list[n].children?.[0];
      if (head?.type !== 'text') continue;
      const match = head.content.match(/^\[([ xX])\]\s+/);
      if (!match) continue;
      list[n - 2].attrJoin('class', 'md-task');
      const mark = new state.Token('task_mark', '', 0);
      mark.meta = match[1] !== ' ';
      head.content = head.content.slice(match[0].length);
      list[n].children.unshift(mark);
    }
  });
  md.renderer.rules.task_mark = (tokens, i) =>
    `<span class="md-check${tokens[i].meta ? ' checked' : ''}" role="img" aria-label="${tokens[i].meta ? tr("已完成") : tr("待办")}">${tokens[i].meta ? icon('check') : ''}</span>`;
  function render(text) {
    const env = {},
      tokens = md.parse(String(text || ''), env);
    const single = tokens.length === 3 && tokens[0].type === 'paragraph_open';
    return {
      single,
      html: single
        ? md.renderer.renderInline(tokens[1].children, md.options, env)
        : md.renderer.render(tokens, md.options, env),
    };
  }
  // A malformed partial reply must never blank the rest of the chat.
  function markdownParts(text) {
    try {
      return render(text);
    } catch {
      return { single: true, html: esc(String(text || '')).replace(/\r?\n/g, '<br>') };
    }
  }
  function plainPreview(text) {
    try {
      return stripped(text);
    } catch {
      return String(text || '');
    }
  }
  function stripped(text) {
    const parts = [];
    for (const token of md.parse(String(text || '').slice(0, 800), {})) {
      if (token.type === 'inline') {
        for (const child of token.children) if (child.content) parts.push(child.content);
        parts.push(' ');
      } else if (['code_block', 'fence'].includes(token.type)) parts.push(token.content);
      if (parts.join('').length > 90) break;
    }
    return parts.join('').replace(/\s+/g, ' ').trim() || text;
  }

  return { markdownParts, plainPreview };
}

async function putClipboard(value) {
  if (!value) return false;
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    const field = document.createElement('textarea'),
      active = document.activeElement;
    field.readOnly = true;
    field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    (
      document.querySelector('dialog[open]:last-of-type') ||
      document.querySelector('dialog[open]') ||
      document.body
    ).appendChild(field);
    field.value = value;
    field.select();
    field.setSelectionRange(0, value.length);
    try {
      return document.execCommand('copy');
    } catch {
      return false;
    } finally {
      field.remove();
      active?.focus({ preventScroll: true });
    }
  }
}
