const $ = id => document.getElementById(id);
const labels = { running: '采集中', completed: '采集完成', partial: '部分失败', paused: '已暂停', cancelled: '已取消' };

async function download(id, format, token) {
  const filename = `cc98-full-${id}.${format}`;
  let handle;
  if (window.showSaveFilePicker) {
    try { handle = await window.showSaveFilePicker({ suggestedName: filename }); }
    catch (error) { if (error.name === 'AbortError') return; throw error; }
  }
  const response = await fetch(`/api/archives/${id}/export?format=${format}`, {
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!response.ok) throw new Error((await response.json()).error);
  if (handle) {
    await response.body.pipeTo(await handle.createWritable());
    return;
  }
  const link = document.createElement('a');
  link.download = filename;
  link.href = URL.createObjectURL(await response.blob());
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

export function archivePanel(api, guarded, refresh, getToken) {
  const start = $('archiveStart'), tasks = $('archiveTasks');
  let lastKey;
  start.addEventListener('click', guarded(async () => {
    start.disabled = true;
    try {
      await api(`jobs/${start.dataset.job}/archive`, { run: Number(start.dataset.run) });
      await refresh();
    } finally { start.disabled = false; }
  }));
  tasks.addEventListener('click', guarded(async event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { id, action } = button.dataset;
    button.disabled = true;
    try {
      if (action === 'json' || action === 'jsonl') return await download(id, action, getToken());
      await api(`archives/${id}/${action}`, {});
      await refresh();
    } finally { button.disabled = false; }
  }));

  return ({ job, total, archives = [] }, busy, connected) => {
    $('archivePanel').hidden = !archives.length && !total;
    start.dataset.job = job.id;
    start.dataset.run = job.run;
    start.hidden = !total || archives.some(task => task.run === job.run);
    start.disabled = busy || !connected || job.desiredRunning;
    const blocked = !connected ? '请在 Chrome 中登录原账号并连接扩展，已保存的内容可离线导出。'
      : job.desiredRunning ? '请先暂停搜索，再采集全文。'
      : busy ? '请先暂停正在运行的搜索或采集任务。' : '';
    const canContinue = archives.some(task => ['paused', 'cancelled', 'partial'].includes(task.status));
    $('archiveHint').textContent = blocked && (!start.hidden || canContinue) ? blocked
      : start.hidden ? 'JSON 按主题保留上下文，JSONL 每行一个楼层。'
      : `共 ${total} 个主题。优先复用本任务前几轮已采完的全文，补采新增或有变化的主题。`;
    const key = JSON.stringify([archives, blocked]);
    if (lastKey === key) return;
    lastKey = key;
    tasks.replaceChildren(...archives.map(task => {
      const section = document.createElement('section');
      const summary = document.createElement('p');
      summary.className = 'muted';
      summary.textContent = `第 ${task.run} 轮 · ${labels[task.status]} · 完成 ${task.completed} / ${task.total} 个主题 · 已保存 ${task.posts} 层`
        + (task.reused ? ` · 其中复用 ${task.reused} 个主题` : '')
        + (task.failed ? ` · ${task.failed} 个失败，详见 JSON` : '') + (task.message ? ' · ' + task.message : '');
      const bar = document.createElement('progress');
      bar.max = task.total;
      bar.value = task.completed + task.failed;
      bar.setAttribute('aria-label', '已处理主题数');
      const actions = document.createElement('div');
      actions.className = 'actions';
      function add(action, label, disabled = false) {
        const button = document.createElement('button');
        button.className = 'secondary';
        button.type = 'button';
        button.dataset.action = action;
        button.dataset.id = task.id;
        button.textContent = label;
        button.disabled = disabled;
        actions.append(button);
      }
      if (task.status === 'running') add('pause', '暂停采集');
      if (task.status === 'running' || task.status === 'paused') add('cancel', '取消采集');
      if (['paused', 'cancelled'].includes(task.status)) add('resume', '继续采集', !!blocked);
      if (task.status === 'partial') add('retry', '重试失败主题', !!blocked);
      add('json', '导出全文 JSON');
      add('jsonl', '导出 JSONL', !task.posts);
      section.append(summary, bar, actions);
      return section;
    }));
  };
}
