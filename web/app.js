import { QueryEditor } from './query-editor.js';
import { drawEmployment, employmentProgress, setupModels, selectedModels } from './employment.js';

/* 按元素 ID 获取页面控件。 */
const $ = id => document.getElementById(id);
let token, boards = [], selected = new Set([235, 459]), jobId = new URLSearchParams(location.search).get('job') || '',
  shown = 100, previousConnected = false, pollingError;
const activeStatuses = new Set(['queued', 'running', 'waiting_connection', 'waiting_login']);
const summaryStatuses = new Set(['finished_unverified', 'partial', 'paused', 'cancelled']);
const summaryReports = new Map();
let summaryEnabled = false, summaryConnected = false, summaryJob, drawSequence = 0, summaryBatchSize = 20;
let scannerBusy = false, collecting = false, legacyBusy = false, submitting = false, schedule, refreshSequence = 0;
const drawnSummaries = new Map();
const labels = {
  queued: '排队中',
  running: '扫描中',
  waiting_connection: '等待扩展',
  waiting_login: '等待登录',
  paused: '已暂停',
  cancelled: '已取消',
  finished_unverified: '扫描结束 · 覆盖未验证',
  partial: '扫描结束 · 有读取问题',
};

/* 显示或清空页面顶部错误信息。 */
const notice = error => { $('notice').textContent = error?.message || String(error || ''); $('notice').hidden = !error; };

/* 使用页面启动时取得的本地凭据调用 API，并将失败转换为异常。 */
async function api(path, data) {
  const response = await fetch(`/api/${path}`, { method: data === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
  return result;
}

/* 包装异步事件处理器，统一清空旧错误并显示新错误。 */
function guarded(fn) { return async event => { try { notice(null); await fn(event); } catch (error) { notice(error); } }; }

if (new URLSearchParams(location.search).get('mode') === 'employment') $('queryMode').value = 'employment';
const queryEditor = new QueryEditor(api, guarded);
let drawArchives;

function startControls() {
  const employment = $('queryMode').value === 'employment';
  $('start').disabled = submitting || !summaryConnected || collecting || legacyBusy || (employment && !summaryEnabled);
  $('start').firstChild.textContent = collecting ? '全文采集中 ' : legacyBusy ? '旧版服务正在搜索 ' : schedule && schedule.running >= schedule.capacity
    ? '加入搜索队列 ' : employment ? '开始问答搜索 ' : '开始搜索 ';
  $('employmentKeyHint').hidden = summaryEnabled;
}
function rememberSelection() {
  const url = new URL(location.href);
  if ($('queryMode').value === 'employment') url.searchParams.set('mode', 'employment');
  else url.searchParams.delete('mode');
  if (jobId) {
    url.hash = '';
    url.searchParams.set('job', jobId);
  }
  else url.searchParams.delete('job');
  history.replaceState(null, '', url);
}
$('queryMode').addEventListener('change', guarded(async () => {
  jobId = ''; shown = 100;
  rememberSelection();
  startControls();
  if (token) await refresh();
}));

/* 根据筛选词和当前选择集合重绘版面复选框列表。 */
function drawBoards() {
  const filter = $('boardFilter').value.trim().toLowerCase();
  $('boards').replaceChildren();
  for (const board of boards.filter(b => `${b.name} ${b.id}`.toLowerCase().includes(filter))) {
    const label = document.createElement('label');
    label.className = 'board-option';
    const check = document.createElement('input');
    check.type = 'checkbox'; check.checked = selected.has(board.id); check.disabled = board.canEntry === false;
    /* 选择集合是搜索范围的唯一状态，重绘不会丢失未被筛选词显示的选项。 */
    check.addEventListener('change', () => { check.checked ? selected.add(board.id) : selected.delete(board.id); scopeHint(); });
    const name = document.createElement('span'); name.textContent = board.name;
    const id = document.createElement('small'); id.textContent = board.groupName ? `${board.groupName} · ${board.id}` : String(board.id);
    label.append(check, name, id); $('boards').append(label);
  }
  if (!boards.length) { const p = document.createElement('p'); p.className = 'muted'; p.textContent = '连接 Chrome 后点击「刷新版面」。'; $('boards').append(p); }
  scopeHint();
}

/* 汇总当前选中版面名称，明确展示实际搜索范围。 */
function scopeHint() {
  const actual = boards.filter(b => selected.has(b.id)).map(b => b.name);
  $('scopeHint').textContent = actual.length ? `已选 ${actual.length} 个版面：${actual.join('、')}` : '请选择版面。就业组合只包含求职广场、实习兼职。';
}

/* 从论坛刷新版面目录，并移除已经不可见或不可访问的旧选择。 */
async function loadBoards(preferCached = false) {
  boards = await api(preferCached ? 'boards?cached=1' : 'boards');
  selected = new Set([...selected].filter(id => boards.some(b => b.id === id && b.canEntry !== false)));
  drawBoards();
}

function reportPath(job) {
  return `jobs/${job.id}/summarize?run=${job.run}`;
}

function drawSummary() {
  const job = summaryJob?.id === jobId ? summaryJob : undefined;
  $('summaryPanel').hidden = !job;
  const report = job?.report;
  const eligible = job && (report || (job.total > 0 && summaryStatuses.has(job.status)));
  const running = report?.status === 'running';
  const complete = report?.status === 'completed';
  const needsForum = !report || report.processed < report.total;
  $('summarize').hidden = running || complete;
  $('summarize').disabled = !eligible || !summaryEnabled || (needsForum && !summaryConnected) || !!job?.pending;
  $('summarize').textContent = job?.pending ? '正在提交…' : report?.needsRetry ? '确认重试本批' : report ? '继续生成摘要' : '生成全量摘要';
  $('pauseSummary').hidden = !running;
  $('pauseSummary').disabled = !!job?.pending;
  $('summaryHint').hidden = !eligible;
  if (eligible) {
    const total = report?.total ?? job.total;
    $('summaryHint').textContent = `目标 ${total} 个命中主题 · 至少 ${Math.ceil(total / summaryBatchSize)} 批取材。生成时会向 DeepSeek 发送查询词和选中的楼层材料，并按用量计费。`;
  }
  const progress = report && `已处理 ${report.processed} / ${report.total} 个主题 · ${report.batches} 批 · ${report.failed} 个回读失败`;
  const message = !job ? '' :
    job.error || (running ? `${progress} · ${report.processed === report.total ? '正在合并结论' : '正在分批生成'}` :
    report?.message ? `${progress} · ${report.message}${report.needsRetry ? ' · 上批请求可能已计费' : ''}` :
    complete ? (job.result ? '' : '正在读取已保存的报告…') :
    !summaryStatuses.has(job.status) ? '扫描结束或停止后，可以总结已有命中。' :
    !job.total ? '这个任务还没有可总结的命中。' :
    !summaryEnabled ? '请在数据目录（默认 .cc98）的 deepseek-key 文件中填入 DeepSeek API Key，然后重启本地服务。' :
    needsForum && !summaryConnected ? '请先连接已登录 CC98 的浏览器扩展。' : '');
  $('summaryStatus').hidden = !message;
  if ($('summaryStatus').textContent !== message) $('summaryStatus').textContent = message;
  $('summaryStatus').classList.toggle('summary-error', !!(job?.error || report?.message));
  drawSummaryResult('summary', job?.result?.summary);
  drawSummaryResult('detailed', job?.result?.detailed);
  const failures = job?.result?.failures;
  $('summaryReadIssues').hidden = !failures?.length;
  if (drawnSummaries.get('failures') !== failures) {
    drawnSummaries.set('failures', failures);
    $('summaryFailures').replaceChildren(...(failures ?? []).slice(0, 100).map(row => {
      const li = document.createElement('li');
      const why = row.outcome === 'empty' ? '无可用材料' : `${row.failedPages} 页回读失败`;
      li.textContent = `主题 #${row.topicId} · ${why}`;
      return li;
    }));
    $('summaryReadIssues').querySelector('summary').textContent = failures?.length > 100
      ? `查看摘要读取问题（显示前 100 项，共 ${failures.length} 项）` : '查看摘要读取问题';
  }
}

async function refreshReport(job) {
  if (job.pending || job.result) return;
  const version = job.actionVersion;
  const report = await api(reportPath(job));
  if (job.pending || job.actionVersion !== version || summaryJob !== job || job.id !== jobId) return;
  job.report = report;
  if (report?.status === 'completed' && !job.result) job.result = await api(`${reportPath(job)}&result=1`);
  if (summaryJob === job) drawSummary();
}

function summaryCoverage({ coverage, insufficientEvidence }) {
  const scanNote = {
    partial: '本轮扫描有读取问题',
    paused: '扫描已暂停，仅基于暂停前的命中',
    cancelled: '扫描已取消，仅基于取消前的命中',
  }[coverage.scanStatus];
  const notes = [
    `基于 ${coverage.usedTopics} / ${coverage.totalMatchedTopics} 个命中主题的 ${coverage.usedFloors} 个已读取楼层`,
    scanNote || (coverage.partial && '本轮扫描有遗漏'),
    coverage.readFailures > 0 && `${coverage.readFailures} 页楼层回读失败`,
    coverage.failed > 0 && `${coverage.failed} 个主题回读失败`,
    coverage.empty > 0 && `${coverage.empty} 个主题无可用材料`,
    coverage.droppedItems > 0 && `已略过 ${coverage.droppedItems} 条不符合摘要格式、引用或数量限制的要点`,
    insufficientEvidence && '现有证据不足以完整回答查询',
  ];
  return notes.filter(Boolean).join(' · ');
}

function drawSummaryResult(prefix, result) {
  const panel = $(`${prefix}Result`);
  panel.hidden = !result;
  if (drawnSummaries.get(prefix) === result) return;
  drawnSummaries.set(prefix, result);
  const list = $(`${prefix}Items`);
  list.replaceChildren();
  if (!result) return;
  if (prefix === 'detailed') panel.open = false;
  $(`${prefix}Coverage`).textContent = summaryCoverage(result);
  const usageLine = $(`${prefix}Usage`);
  usageLine.hidden = !result.usage;
  usageLine.textContent = result.usage
    ? `输入 token · 缓存命中 ${result.usage.cacheHit} · 未命中 ${result.usage.cacheMiss} · 输出 ${result.usage.output}`
    : '';
  const { items, sources } = result;
  const byId = new Map(sources.map(source => [source.id, source]));
  for (const item of items) {
    const row = document.createElement(item.heading ? 'section' : 'li');
    if (item.heading) {
      const heading = document.createElement('h4');
      heading.textContent = item.heading;
      const text = document.createElement('p');
      text.textContent = item.text;
      row.append(heading, text);
    } else row.textContent = item.text;
    for (const id of item.sourceIds) {
      const source = byId.get(id);
      if (!source) continue;
      const url = new URL(source.url);
      if (url.protocol !== 'https:') continue;
      const link = document.createElement('a');
      link.href = url.href; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.textContent = `[${id}] ${source.title} · ${source.floor} 楼`;
      row.append(link);
    }
    list.append(row);
  }
}

/* 读取当前任务及一页结果，刷新状态、计数、问题项和命中列表。 */
async function drawJob() {
  const id = jobId, sequence = ++drawSequence;
  $('empty').hidden = !!jobId; $('jobPanel').hidden = !jobId;
  if (summaryJob?.id !== id) {
    summaryJob = undefined;
    drawSummary();
  }
  if (!id) return;
  const result = await api(`jobs/${id}/results?limit=${shown}`);
  if (jobId !== id || sequence !== drawSequence) return;
  const job = result.job, counts = job.counts;
  const reportKey = `${id}:${job.run}`;
  summaryJob = undefined;
  if (!job.research) {
    summaryJob = summaryReports.get(reportKey) ?? { id, run: job.run };
    summaryReports.set(reportKey, summaryJob);
    Object.assign(summaryJob, { status: job.status, total: result.total, query: job.options.keyword });
  }
  drawSummary();
  drawEmployment(job, result.answers);
  if (result.archives) {
    if (!drawArchives) {
      const { archivePanel } = await import('./archive.js');
      if (jobId !== id || sequence !== drawSequence) return;
      drawArchives = archivePanel(api, guarded, refresh, () => token);
    }
    drawArchives(result, scannerBusy, summaryConnected);
  } else {
    $('archivePanel').hidden = false;
    $('archiveStart').hidden = true;
    $('archiveHint').textContent = '当前服务为旧版本，暂停搜索并重启本地服务后可采集全文。';
  }
  $('jobState').textContent = statusLabel(job);
  $('jobState').classList.toggle('waiting', ['queued', 'waiting_connection', 'waiting_login'].includes(job.status));
  $('jobQuery').textContent = `「${job.options.keyword}」`;
  $('jobScope').textContent = `范围：${job.boards.map(b => `${b.name} (${b.id})`).join('、')} · 并发 ${job.options.concurrency}`;
  $('matched').textContent = result.total;
  $('processed').textContent = counts.matched + (counts.candidate ?? 0) + counts.no_match + counts.out_of_scope;
  $('pending').textContent = counts.pending + counts.working;
  $('failed').textContent = counts.error + job.issues.length;
  const cursor = job.directoryCursor;
  const cursorBoard = cursor?.pass < 2 ? job.boards[cursor.boardIndex] : undefined;
  const directory = cursorBoard
    ? `目录第 ${cursor.pass + 1}/2 遍：${cursorBoard.name} ${cursor.from}/${cursorBoard.topicCount ?? '?'}`
    : `目录复查 ${job.directoryPasses}/2`;
  const activity = job.message || (cursorBoard && counts.pending + counts.working === 0 ? '正在读取目录' : '正在读取主题');
  $('progress').textContent = `已发现 ${counts.total} 个主题 · ${directory} · 请求 ${job.requests} 次 · ${activity}`;
  $('coverage').textContent = job.coverage.note;
  const awaitingRecovery = job.status === 'paused' && job.desiredRunning;
  const active = activeStatuses.has(job.status) || awaitingRecovery;
  if (awaitingRecovery) $('jobState').textContent = '等待恢复连接';
  if (job.research) $('progress').textContent = employmentProgress(job, activeStatuses.has(job.status));
  if (job.status === 'queued') $('progress').textContent = '有空位后会自动开始。暂停或取消可退出队列。';
  $('pause').hidden = !active; $('cancel').hidden = !active;
  $('resume').hidden = active || (!!job.research && job.status === 'finished_unverified');
  $('resume').disabled = collecting || legacyBusy || !!result.answers?.some(a => a.run === job.run && a.status === 'generating');
  const issues = [...job.issues.map(i => `${i.resource}：${i.message}`), ...job.failures.map(f => `主题 ${f.topicId}：${f.error}`)];
  $('failurePanel').hidden = !issues.length;
  $('failures').replaceChildren(...issues.map(text => { const li = document.createElement('li'); li.textContent = text; return li; }));
  const aliases = job.options.communityAliases ?? [];
  $('aliasScope').hidden = !job.options.includeCommunityAliases;
  const aliasLabels = new Map();
  for (const alias of aliases) {
    if (!aliasLabels.has(alias.company)) aliasLabels.set(alias.company, new Set());
    aliasLabels.get(alias.company).add(alias.alias);
  }
  $('aliasScope').textContent = aliasLabels.size
    ? '本次自动搜索的社区别称 · ' + [...aliasLabels].map(([company, words]) => company + '：' + [...words].join('、')).join(' · ')
    : '本次没有可用的公司社区别称。扫描中发现的新别称会用于下一次搜索。';
  const candidates = result.candidates ?? [];
  const candidateTotal = result.candidateTotal ?? 0;
  const panel = $('candidatePanel');
  if (panel.dataset.job !== reportKey) { panel.open = false; panel.dataset.job = reportKey; }
  panel.hidden = !candidateTotal;
  $('candidateHeading').textContent = (job.research ? '补充候选（主体匹配，其他条件待核实）' : '社区别称候选') + ' · ' + candidateTotal + ' 条';
  $('candidateCoverage').textContent = '显示 ' + candidates.length + ' / ' + candidateTotal + ' 条候选';
  $('results').replaceChildren(...result.results.map(renderSearchHit));
  $('candidates').replaceChildren(...candidates.map(renderSearchHit));
  $('noResults').textContent = job.research ? (result.total
    ? '显示 ' + result.results.length + ' / ' + result.total + (job.research.plan?.grouped ? ' 条高相关结果，回答仅引用审核通过的材料。' : ' 条结果')
    : '暂未找到高相关结果。' + (candidateTotal ? '可展开补充候选查看线索。' : '')) :
    result.total ? '显示 ' + result.results.length + ' / ' + result.total + ' 条已确认结果' :
    active ? '暂未发现已确认的匹配，任务仍在运行。' : '当前没有已确认的命中；请结合覆盖说明和读取问题判断。';
  $('more').hidden = (result.results.length >= result.total && candidates.length >= candidateTotal) || shown >= 1000;
  if (Math.max(result.total, candidateTotal) > 1000) $('noResults').textContent += '。完整结果请导出 JSON。';
  if (summaryJob) await refreshReport(summaryJob);
}

function renderSearchHit(hit) {
  /* 全部论坛数据使用 textContent 输出，链接只接受服务端生成的 HTTPS 地址。 */
  const article = document.createElement('article'); article.className = 'result';
  const meta = document.createElement('div'); meta.className = 'result-meta';
  meta.textContent = `${hit.boardName} / ${hit.kind === 'title' ? '标题命中' : `第 ${hit.floor} 楼命中`} / #${hit.topicId}`;
  const heading = document.createElement('h3'), link = document.createElement('a');
  const url = new URL(hit.url);
  if (url.protocol === 'https:') link.href = url.href;
  link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = hit.title; heading.append(link);
  article.append(meta, heading);
  if (hit.floors) {
    for (const floor of hit.floors) {
      const row = document.createElement('div'), link = document.createElement('a'), snippet = document.createElement('p');
      row.className = 'evidence';
      const floorUrl = new URL(`${Math.ceil(floor.floor / 10)}#${floor.floor % 10}`, hit.url);
      if (floorUrl.protocol === 'https:') link.href = floorUrl.href;
      link.target = '_blank'; link.rel = 'noopener noreferrer'; link.textContent = `第 ${floor.floor} 楼`;
      snippet.textContent = floor.snippet; row.append(link, snippet); article.append(row);
    }
  } else if (hit.evidence) {
    const hint = document.createElement('p'); hint.className = 'muted';
    hint.textContent = hit.candidate ? '社区别称候选，可能指其他含义' : '已确认的命中证据（满足条件后停止读取）';
    article.append(hint);
    for (const evidence of hit.evidence) {
      const item = document.createElement('div'); item.className = 'evidence';
      const source = document.createElement('a'), snippet = document.createElement('p');
      const url = new URL(evidence.url);
      if (url.protocol === 'https:') source.href = url.href;
      source.target = '_blank'; source.rel = 'noopener noreferrer';
      source.textContent = `组 ${evidence.groupIndex + 1} · ${evidence.keyword}${evidence.matchedKeyword !== evidence.keyword ? `（命中 ${evidence.matchedKeyword}）` : ''} · ${evidence.kind === 'title' ? '标题' : `第 ${evidence.floor} 楼`}`;
      snippet.textContent = evidence.snippet; item.append(source, snippet);
      if (evidence.communityAlias) {
        const reason = document.createElement('p'); reason.className = 'muted';
        reason.textContent = evidence.context ? '附近招聘线索 · ' + evidence.context : '仅匹配社区别称';
        item.append(reason);
        const provenance = document.createElement('p'); provenance.className = 'muted';
        const aliasUrl = evidence.communityAlias.url ? new URL(evidence.communityAlias.url) : undefined;
        if (aliasUrl?.protocol === 'https:') {
          const aliasSource = document.createElement('a');
          aliasSource.href = aliasUrl.href; aliasSource.target = '_blank'; aliasSource.rel = 'noopener noreferrer';
          aliasSource.textContent = '别称依据 · ' + evidence.communityAlias.source; provenance.append(aliasSource);
        } else provenance.textContent = '别称依据 · ' + evidence.communityAlias.source;
        item.append(provenance);
      }
      article.append(item);
    }
  } else {
    const snippet = document.createElement('p'); snippet.textContent = hit.snippet; article.append(snippet);
  }
  return article;
}

function statusLabel(job) {
  const position = job.status === 'queued' && schedule ? schedule.queue.indexOf(job.id) + 1 : 0;
  return position ? `排队第 ${position} 位` : labels[job.status] || job.status;
}

function drawSchedule(jobs) {
  $('schedule').hidden = !schedule;
  if (!schedule) return;
  const { running, capacity, queue, forum, models } = schedule;
  $('capacity').textContent = `搜索占用 ${running} / ${capacity} · 排队 ${queue.length}`;
  $('budget').textContent = `论坛并发 ${forum.active} / ${forum.concurrency} · 上限 ${forum.rate} 次/秒 · AI ${models.active} / ${models.limit}`;
  $('readStats').textContent = `本次服务已发出 ${forum.requests} 次论坛请求，合并 ${forum.joined} 次重复读取。`
    + (forum.cooldownMs ? ` 限流等待约 ${Math.ceil(forum.cooldownMs / 1000)} 秒。` : '');
  const current = jobs.filter(job => activeStatuses.has(job.status))
    .sort((a, b) => queue.indexOf(a.id) - queue.indexOf(b.id) || a.startedAt.localeCompare(b.startedAt));
  $('activeJobs').replaceChildren(...current.map(job => {
    const link = document.createElement('a'), state = document.createElement('span'), name = document.createElement('b');
    link.href = '/?job=' + encodeURIComponent(job.id) + (job.research ? '&mode=employment' : '');
    if (job.id === jobId) link.setAttribute('aria-current', 'page');
    if (job.status !== 'running') link.dataset.waiting = '';
    state.textContent = statusLabel(job);
    name.textContent = (job.research ? '问答 · ' : '') + job.options.keyword;
    link.title = name.textContent + ' · ' + job.id.slice(0, 8);
    link.append(state, name);
    return link;
  }));
}

/* 刷新连接状态和任务列表，并在首次连上 Chrome 时自动加载版面。 */
async function refresh() {
  const sequence = ++refreshSequence;
  const doctor = await api('doctor');
  if (sequence !== refreshSequence) return;
  if (doctor.defaultModels) setupModels(doctor.defaultModels);
  summaryEnabled = doctor.summaryEnabled;
  summaryBatchSize = doctor.summaryBatchSize ?? summaryBatchSize;
  summaryConnected = doctor.connected;
  $('connection').textContent = doctor.connected ? 'Chrome 已连接' : '等待扩展自动连接';
  $('connection').classList.toggle('connected', doctor.connected);
  $('setupHint').textContent = doctor.connected ? '已连接，可直接搜索' : '打开已登录的 CC98 即可自动连接';
  scannerBusy = doctor.busy;
  schedule = doctor.schedule;
  collecting = !!doctor.collecting;
  legacyBusy = !schedule && doctor.busy;
  $('legacyService').hidden = !!schedule;
  startControls();
  $('refreshBoards').disabled = !doctor.connected || collecting || legacyBusy;
  if (doctor.connected && (!previousConnected || (!boards.length && !collecting && !legacyBusy))) {
    $('setup').open = false;
    if (!legacyBusy && (!collecting || schedule)) await loadBoards(true);
  }
  previousConnected = doctor.connected;
  const allJobs = await api('jobs');
  if (sequence !== refreshSequence) return;
  const jobs = $('queryMode').value === 'employment' ? allJobs.filter(job => job.research) : allJobs;
  const blank = location.hash === '#new' && !jobId;
  if (!blank && !jobs.some(j => j.id === jobId)) jobId = jobs[0]?.id || '';
  $('jobSelect').replaceChildren();
  if (blank || !jobs.length) $('jobSelect').add(new Option(blank ? '新搜索' : '暂无任务', ''));
  for (const job of jobs) $('jobSelect').add(new Option(`${job.research ? '问答 · ' : ''}${job.options.keyword} · ${statusLabel(job)}`, job.id));
  $('jobSelect').value = jobId;
  drawSchedule(allJobs);
  await drawJob();
}

/* 提交搜索参数并切换到新任务；失败时恢复开始按钮。 */
$('searchForm').addEventListener('submit', guarded(async event => {
  event.preventDefault();
  if (submitting) return;
  submitting = true;
  startControls();
  try {
    const payload = queryEditor.payload();
    if (payload.mode === 'employment') {
      payload.models = selectedModels();
      const mode = $('reviewMode').value;
      payload.review = { mode, concurrency: $('reviewConcurrency').valueAsNumber,
        ...(mode === 'custom' && { limit: $('reviewLimit').valueAsNumber }) };
    }
    const job = await api('jobs', { ...payload, boardIds: [...selected],
      concurrency: Number($('concurrency').value), requestsPerSecond: Number($('rate').value),
      ...(!payload.mode && { caseSensitive: $('caseSensitive').checked, includeCommunityAliases: $('communityAliases').checked }) });
    jobId = job.id; shown = 100;
    rememberSelection();
    await refresh();
  } finally { submitting = false; startControls(); }
}));

/* 版面刷新、筛选和三个快捷选择操作。 */
$('refreshBoards').addEventListener('click', guarded(() => loadBoards()));
$('boardFilter').addEventListener('input', drawBoards);
$('employment').addEventListener('click', () => { selected = new Set([235, 459].filter(id => boards.some(b => b.id === id && b.canEntry !== false))); drawBoards(); });
$('allBoards').addEventListener('click', () => { selected = new Set(boards.filter(b => b.canEntry !== false).map(b => b.id)); drawBoards(); });
$('clearBoards').addEventListener('click', () => { selected.clear(); drawBoards(); });

/* 切换历史任务时回到前 100 条，并重新绘制任务详情。 */
$('jobSelect').addEventListener('change', guarded(async () => {
  jobId = $('jobSelect').value; shown = 100; rememberSelection(); await drawJob();
}));

/* 暂停、取消和恢复共用同一任务控制接口。 */
for (const action of ['pause', 'cancel', 'resume']) $(action).addEventListener('click', guarded(async () => {
  $(action).disabled = true;
  try { await api(`jobs/${jobId}/${action}`, {}); shown = 100; await refresh(); }
  finally { $(action).disabled = false; }
}));

for (const [id, action] of [['answerAction', 'resume'], ['pauseReview', 'pause'], ['finishReview', 'finish']]) {
  const button = $(id);
  button.addEventListener('click', guarded(async () => {
    button.disabled = true;
    try { await api(`jobs/${jobId}/answer`, { run: Number($('answerAction').dataset.run), action }); await drawJob(); }
    finally { button.disabled = false; }
  }));
}

/* 每次多显示 100 条，页面最多渲染 1000 条，更多结果通过导出获取。 */
$('more').addEventListener('click', guarded(async () => { shown = Math.min(1000, shown + 100); await drawJob(); }));

async function changeReport(pause = false) {
  const job = summaryJob;
  if (!job || job.id !== jobId || (pause ? $('pauseSummary').disabled : $('summarize').disabled)) return;
  const retry = !pause && job.report?.needsRetry;
  if (retry && !window.confirm('上次模型请求可能已计费。确认重新发送这一批？')) return;
  if (!pause && !job.report && job.total > summaryBatchSize &&
      !window.confirm(`将处理本轮全部 ${job.total} 个命中主题，分批调用 DeepSeek 并按用量计费。开始生成？`)) return;
  job.actionVersion = (job.actionVersion ?? 0) + 1;
  job.pending = true;
  job.error = undefined;
  drawSummary();
  try {
    job.report = await api(reportPath(job), { run: job.run, action: pause ? 'pause' : retry ? 'retry' : 'start' });
  } catch (error) {
    job.error = error.message;
  } finally {
    job.pending = false;
    drawSummary();
  }
}

$('summarize').addEventListener('click', () => changeReport());
$('pauseSummary').addEventListener('click', () => changeReport(true));

function downloadFile(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = document.createElement('a');
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('exportDetailed').addEventListener('click', () => {
  const job = summaryJob;
  if (!job || job.id !== jobId) return;
  const result = job.result?.detailed;
  if (!result) return;
  const markdownText = text => text.replace(/\s+/g, ' ').replace(/[\\`*_\[\]<>#!|~]/g, '\\$&');
  const byId = new Map(result.sources.map(source => [source.id, source]));
  const out = ['# CC98 详细总结', markdownText(job.query), summaryCoverage(result)];
  for (const item of result.items) {
    const links = item.sourceIds.flatMap(id => {
      const source = byId.get(id);
      if (!source) return [];
      const url = new URL(source.url);
      return url.protocol === 'https:' ? [`[${id} · ${markdownText(source.title)} · ${source.floor} 楼](<${url.href}>)`] : [];
    });
    out.push(`## ${markdownText(item.heading)}`, markdownText(item.text), links.join(' · '));
  }
  downloadFile(`cc98-summary-${job.id}.md`, out.join('\n\n') + '\n', 'text/markdown;charset=utf-8');
});

/* 获取完整结果并生成临时 Blob 下载，不在服务端额外写导出文件。 */
$('export').addEventListener('click', guarded(async () => {
  const data = await api(`jobs/${jobId}/export`);
  downloadFile(`cc98-${data.job.id}.json`, JSON.stringify(data, null, 2), 'application/json');
}));

/* 每两秒轮询连接和任务进度；单次失败只提示，不终止后续轮询。 */
async function poll() {
  try {
    await refresh();
    /* 自动恢复后清除这次轮询留下的错误，保留用户操作产生的其他提示。 */
    if (pollingError && $('notice').textContent === pollingError.message) notice(null);
    pollingError = null;
  } catch (error) { pollingError = error; notice(error); }
  setTimeout(poll, 2000);
}

/* 仅从同源 bootstrap 接口取得本地凭据；凭据不显示在页面中。 */
try {
  const response = await fetch('/api/bootstrap', { headers: { 'X-CC98-UI': '1' } });
  if (!response.ok) throw new Error('初始化失败，请双击启动文件重新打开搜索页');
  token = (await response.json()).token;
  await poll();
} catch (error) { notice(error); }
