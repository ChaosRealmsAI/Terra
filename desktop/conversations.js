// Keep the target independent of the selected room. Opening the context
// menu on another conversation must not move the draft or mark it as read.
function conversationOptions(room, screen = 'menu') {
  const id = room.id;
  const name = '<p class="room-target">' + esc(room.title) + '</p>';
  const cancel = `<button type="button" class="sub-button" data-act="dismiss">${tr("取消")}</button>`;
  if (screen === 'rename') {
    panel(tr("重命名会话"), `<form id="edit-conversation" class="room-edit">
      <input aria-label="${tr("会话名称")}" value="${esc(room.title)}" maxlength="68" required autocomplete="off">
      <div class="form-actions">${cancel}<button type="submit" class="primary">${tr("保存")}</button></div>
    </form>`, 'info-dialog', 'room-edit', id);
    const form = $('#edit-conversation');
    const field = form.querySelector('input');
    field.focus(); field.select();
    field.oninput = () => { form.querySelector('.primary').disabled = !field.value.trim() };
    form.onsubmit = e => {
      e.preventDefault();
      if (field.value.trim()) submit(form.querySelector('.primary'), 'rename', {title:field.value.trim()});
    };
  } else if (screen === 'delete') {
    panel(tr("删除会话？"), name + `<p class="room-warning">${tr("将删除 Terra 中的消息、子会话、附件和定时任务。原始 Codex 记录和项目文件会保留。此操作无法撤销。")}</p>
      <div class="form-actions">${cancel}<button type="button" class="primary room-delete" id="confirm-delete">${tr("确认删除")}</button></div>`, 'info-dialog', 'room-delete', id);
    $('#confirm-delete').onclick = e => submit(e.currentTarget, 'delete', {confirmed:true, title:room.title, at:room.at});
  } else {
    panel(tr("会话操作"), name + `<div class="room-options">
      <button type="button" id="room-name">${icon('edit')}${tr("重命名")}</button>
      <button type="button" id="room-remove">${icon('trash')}${tr("删除会话")}</button>
    </div>`, 'info-dialog', 'room-menu', id);
    $('#room-name').onclick = () => conversationOptions(room, 'rename');
    $('#room-remove').onclick = () => conversationOptions(room, 'delete');
  }
  function submit(button, op, fields) {
    if (button.disabled) return;
    button.disabled = true;
    run(async () => {
      try {
        await call(op, {room:id, ...fields});
        if (button.isConnected) dialog.close();
        await sync();
      } finally {
        button.disabled = false;
      }
    });
  }
}

function installConversationMenu() {
  const list = $('#conversations');
  let hold, suppress, previous;
  function target(event) {
    const el = event.target.closest('.thread-main');
    if (!el) return;
    const r = getRoom(el.dataset.id);
    if (r && !sample(r) && !r.external) return r;
  }
  function cancelHold() {
    if (hold) clearTimeout(hold.timer);
    hold = null;
  }
  function open(r, mode) {
    cancelHold();
    previous = null;
    if (!r || dialog.open || !getRoom(r.id)) return;
    suppress = {id:r.id, until:performance.now()+900};
    conversationOptions(getRoom(r.id), mode);
  }
  list.addEventListener('pointerdown', e => {
    cancelHold();
    suppress = null;
    const r = target(e);
    if (!r || e.button !== 0 || !e.isPrimary) return;
    hold = {x:e.clientX,y:e.clientY,timer:setTimeout(() => open(r),520)};
  });
  document.addEventListener('pointermove', e => {
    if (hold && Math.hypot(e.clientX-hold.x,e.clientY-hold.y)>9) cancelHold();
  });
  for (const event of ['pointerup','pointercancel','scroll']) document.addEventListener(event, cancelHold, true);
  window.addEventListener('blur', cancelHold);
  list.addEventListener('contextmenu', e => {
    const r=target(e);
    if (r) { e.preventDefault(); open(r); }
  });
  list.addEventListener('keydown', e => {
    const r=target(e);
    if (!r || !['F2','Delete','ContextMenu'].includes(e.key)) return;
    e.preventDefault();
    open(r, e.key==='F2'?'rename':e.key==='Delete'?'delete':'menu');
  });
  // Selecting an unselected room can replace its DOM before the native
  // dblclick event. Compare stable IDs as well as accepting native dblclicks.
  list.addEventListener('click', e => {
    const r=target(e);
    if (!r) return;
    const now=performance.now();
    if (suppress?.id===r.id && now<suppress.until) {
      e.preventDefault(); e.stopPropagation(); return;
    }
    if (!e.target.closest('.thread-top b') || !e.detail) {previous=null;return;}
    if (previous?.id===r.id && now-previous.at<480) {
      e.preventDefault(); e.stopPropagation(); open(r,'rename');
    } else previous={id:r.id,at:now};
  },true);
  list.addEventListener('dblclick', e => {
    const r=target(e);
    if (r && e.target.closest('.thread-top b')) { e.preventDefault(); open(r,'rename'); }
  });
}
installConversationMenu();
