// Only assistant-authored messages are Markdown. Keep the source intact for copying.
const mdRoutes = new Map([
  ['#art', 'art-session'],
  ['#agents', 'agent-list'],
  ['#report', 'report-link'],
]);
const { markdownParts, plainPreview } = createTerraMarkdown({ tr, icon, externalTarget: true, routes: mdRoutes });
function copyAnswerButton() {
  return `<button data-act="copy-answer" title="${tr("复制 Markdown 原文")}" aria-label="${tr("复制 Markdown 原文")}">${icon('copy')}</button>`;
}
function aiBubble(p, time = '') {
  const output = markdownParts(p.text);
  if (output.single) return `<div class="bubble"><span class="md compact">${output.html}</span>${time}</div>`;
  const foot = time ? `<div class="md-foot">${copyAnswerButton()}${time}</div>` : '';
  return `<div class="bubble rich"><div class="md">${output.html}</div>${foot}</div>`;
}
async function copySnippet(button, answerById = (id) => current().messages.find((m) => m.id === id)?.text) {
  if (button.dataset.busy) return;
  button.dataset.busy = 'true';
  const type = button.dataset.act,
    original = button.innerHTML,
    label = button.getAttribute('aria-label');
  let ok = false;
  try {
    const text =
      type === 'copy-code'
        ? button.closest('.md-code').querySelector('code').textContent
        : type === 'copy-prompt'
          ? button.closest('.prompt-details').querySelector('.prompt-source').textContent
          : answerById(button.closest('[data-message]').dataset.message);
    ok = await putClipboard(typeof text === 'string' ? text : await text);
  } catch {}
  if (!button.isConnected) return;
  const caption = ok ? tr("已复制") : tr("复制失败");
  button.classList.toggle('copied', ok);
  button.setAttribute('aria-label', caption);
  button.innerHTML = icon(ok ? 'check' : 'alert') + (type === 'copy-answer' ? '' : caption);
  setTimeout(() => {
    button.innerHTML = original;
    button.classList.remove('copied');
    button.setAttribute('aria-label', label);
    delete button.dataset.busy;
  }, 1400);
}
