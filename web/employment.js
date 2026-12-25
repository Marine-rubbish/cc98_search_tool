const $ = id => document.getElementById(id);
const scanLabels = { paused: '暂停时', cancelled: '取消时', partial: '部分完成', finished_unverified: '搜索完成' };
let drawnAnswers;
const stages = { plan: '检索规划', review: '证据审核', answer: '最终回答' };
const modelNames = { 'deepseek-flash': 'Flash', 'deepseek-v4-pro': 'V4 Pro' };
const thinkingNames = { enabled: '开启', disabled: '关闭', auto: '自动' };
const preferenceKey = 'cc98.employment.models';
const reviewNames = { smart: '智能审核', quick: '快速回答', full: '深度调研', custom: '自定义' };

function reviewHint() {
  const mode = $('reviewMode').value;
  $('reviewLimitLabel').hidden = $('reviewLimit').disabled = mode !== 'custom';
  $('reviewHint').textContent = ({
    smart: '通过至少 30 条且每组至少 5 条，或连续 3 批无新增时停止。稀疏结果可能提前停止。',
    full: '包含补充候选，审核每个主题已保存的去重片段，耗时和费用可能较高。',
    quick: '优先送审排名靠前和各分类的代表片段。',
    custom: '限制送审片段总数，包含已缓存的片段。',
  })[mode] + ' 每批最多 12 条，DeepSeek 按用量计费。';
}
$('reviewMode').addEventListener('change', reviewHint);
reviewHint();

export function selectedModels() {
  if ($('modelSettings').hidden) return;
  return Object.fromEntries(Object.keys(stages).map(stage => [stage, {
    model: $(stage + 'Model').value, thinking: $(stage + 'Thinking').value,
  }]));
}

export function setupModels(defaults) {
  const panel = $('modelSettings');
  if (!panel.hidden) return;
  let saved;
  try { saved = JSON.parse(localStorage.getItem(preferenceKey)); } catch { /* 浏览器可能禁用本地存储。 */ }
  function addSelect(id, label, choices, value, fallback) {
    const select = document.createElement('select');
    select.id = id;
    select.setAttribute('aria-label', label);
    for (const [key, name] of Object.entries(choices)) select.add(new Option(name, key));
    select.value = Object.hasOwn(choices, value) ? value : fallback;
    $('modelGrid').append(select);
  }
  for (const [stage, name] of Object.entries(stages)) {
    const label = document.createElement('span');
    label.textContent = name;
    $('modelGrid').append(label);
    addSelect(stage + 'Model', name + '模型', modelNames, saved?.[stage]?.model, defaults[stage].model);
    const choices = stage === 'answer' ? thinkingNames : { enabled: '开启', disabled: '关闭' };
    addSelect(stage + 'Thinking', name + '思考', choices, saved?.[stage]?.thinking, defaults[stage].thinking);
  }
  function update() {
    const models = selectedModels();
    try { localStorage.setItem(preferenceKey, JSON.stringify(models)); } catch { /* 当前页面仍可使用。 */ }
    $('modelHint').textContent = '仅用于新问答。' + (models.answer.thinking === 'auto' ? '复杂问题自动开启回答思考。' : '')
      + (models.review.thinking === 'enabled' || models.review.model === 'deepseek-v4-pro'
        ? '审核按批调用，当前设置可能增加耗时和费用。' : '');
  }
  panel.hidden = false;
  panel.addEventListener('change', update);
  $('resetModels').addEventListener('click', () => {
    for (const stage of Object.keys(stages)) {
      $(stage + 'Model').value = defaults[stage].model;
      $(stage + 'Thinking').value = defaults[stage].thinking;
    }
    update();
  });
  update();
}

export function employmentProgress(job, active) {
  const research = job.research;
  const ms = research.elapsedMs + (active ? Math.max(0, Date.now() - research.updatedAt) : 0);
  const secs = Math.floor(ms / 1000);
  const time = secs < 60 ? `${secs} 秒` : `${Math.floor(secs / 60)} 分 ${secs % 60} 秒`;
  const stage = !research.plan ? '正在生成检索词' : !research.native.done ? '站内检索与相关楼层核实中'
    : '正在补查版面目录和楼层';
  return `${job.message || stage} · 累计 ${time} · 论坛请求 ${job.requests} 次 · 已发现 ${job.counts.total} 个主题`;
}

function answerView(answer) {
  const section = document.createElement('section');
  const coverage = document.createElement('p');
  coverage.className = 'muted';
  const used = new Set(answer.evidence.map(source => source.topicId)).size;
  coverage.textContent = `第 ${answer.run} 轮 · ${scanLabels[answer.scanStatus]} · 已发现 ${answer.discoveredTopics} 个主题，`
    + `高相关 ${answer.matchedTopics} 个`
    + (answer.evidence.length ? `，本次取材 ${used} 个主题 / ${answer.evidence.length} 个楼层` : '')
    + (answer.readIssues ? ` · ${answer.readIssues} 项读取问题` : '');
  section.append(coverage);
  if (answer.review) {
    const { checked, total, cached, accepted, coverage: groups } = answer.review;
    const line = document.createElement('p');
    line.className = 'muted';
    line.textContent = `已审核 ${checked} / ${total} 条` + (cached ? `，复用 ${cached} 条` : '')
      + `，通过 ${accepted} 条，过滤 ${checked - accepted} 条`
      + groups.map(({ group, count }) => ` · ${group} ${count} 条`).join('')
      + (answer.review.reason ? ' · ' + answer.review.reason : '');
    section.append(line);
    if (!answer.reviewed && total) {
      const progress = document.createElement('progress');
      progress.max = total;
      progress.value = checked;
      progress.setAttribute('aria-label', '证据审核进度');
      section.append(progress);
    }
  }
  if (answer.status !== 'ready') {
    const status = document.createElement('p');
    status.textContent = answer.message || answer.stage || (answer.review && !answer.reviewed ? '正在核实楼层是否符合条件…' : '正在根据本轮已保存的楼层生成回答…');
    section.append(status);
    return section;
  }
  const findings = answer.findings;
  if (findings.insufficientEvidence) {
    const note = document.createElement('p');
    note.className = 'evidence-gap';
    note.textContent = answer.evidence.length ? '现有证据不足以完整回答这个问题。'
      : answer.reviewed ? '本轮送审的楼层均未通过条件审核，可继续搜索更多证据。' : '证据不足。本轮还没有核实到可引用的楼层。';
    section.append(note);
  }
  if (findings.items.length) {
    const list = document.createElement('ul');
    const sources = new Map(answer.evidence.map(source => [source.id, source]));
    for (const item of findings.items) {
      const li = document.createElement('li');
      li.textContent = item.heading ? `【${item.heading}】${item.text}` : item.text;
      for (const id of item.sourceIds) {
        const source = sources.get(id);
        if (!source || new URL(source.url).protocol !== 'https:') continue;
        const link = document.createElement('a');
        link.href = source.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        link.textContent = `[${id}] ${source.title} · ${source.floor} 楼`;
        link.title = source.text;
        li.append(link);
      }
      list.append(li);
    }
    section.append(list);
  }
  return section;
}

export function drawEmployment(job, answers = []) {
  $('employmentResult').hidden = !job.research;
  if (!job.research) return;
  const { plan, native } = job.research;
  const scope = plan?.scope;
  const conditions = scope ? [
    ...scope.requirements, scope.cohort && scope.cohort + ' 届',
    scope.from && `首发自 ${scope.from}${scope.inferredFrom ? '（按届次推算）' : ''}`,
    scope.to && '首发截至 ' + scope.to,
    scope.groups.length && '分类：' + scope.groups.join('、'),
    scope.dimensions.length && '分析：' + scope.dimensions.join('、'),
    job.research.excludedByDate && `已排除首发时间不符或未知的 ${job.research.excludedByDate} 个主题`,
  ].filter(Boolean) : [];
  $('researchScope').hidden = !conditions.length;
  $('researchScope').textContent = conditions.join(' · ');
  if (plan?.grouped) {
    const required = plan.facets.filter(f => f.role !== 'detail').map(f => f.terms.join(' 或 '));
    const details = plan.facets.filter(f => f.role === 'detail').flatMap(f => f.terms);
    if (details.length) required.push(details.join(' 或 '));
    $('planTerms').textContent = '高相关条件 · ' + required.map(group => '（' + group + '）').join(' 且 ')
      + '。站内检索词 · ' + plan.searches.join(' / ');
  } else $('planTerms').textContent = plan
    ? '旧版检索计划 · ' + plan.searches.join(' / ') + '。新建问答可使用分组匹配。'
    : '检索计划尚未生成。';
  const notes = [plan?.note, native.note].filter(Boolean).join(' ');
  $('nativeNote').hidden = !notes;
  $('nativeNote').textContent = notes;
  const current = answers.find(answer => answer.run === job.run);
  const policy = job.options.review ?? { mode: 'quick', concurrency: 1 };
  $('taskModels').hidden = !job.options.models;
  if (job.options.models) {
    $('taskModels').textContent = Object.entries(stages).map(([stage, label]) => {
      const { model, thinking } = job.options.models[stage];
      const resolved = stage === 'answer' && thinking === 'auto' && typeof current?.thinking === 'boolean'
        ? (current.thinking ? '自动开启' : '自动关闭') : thinkingNames[thinking];
      return label + ' ' + modelNames[model] + '（思考' + resolved + '）';
    }).join(' · ') + ' · ' + reviewNames[policy.mode] + (policy.limit ? '上限 ' + policy.limit + ' 条' : '') + ' · 审核并发 ' + policy.concurrency;
  }
  const canAnswer = !job.desiredRunning && Object.hasOwn(scanLabels, job.status);
  $('answerHint').textContent = current?.status === 'generating' ? (current.reviewed ? '正在汇总通过审核的材料。' : '审核期间可以暂停，或使用已通过的材料提前回答。')
    : !canAnswer ? '暂停后可以先看已有证据。搜索完成时会自动回答。'
    : job.status === 'paused' && !plan ? '还未开始读取帖子。点击「继续搜索」可重新生成检索词。'
    : job.status === 'paused' ? '搜索已暂停。基于已保存楼层回答，或继续查找更多证据。' : '';
  const reviewing = canAnswer && current?.review && !current.reviewed && current.status !== 'ready';
  $('pauseReview').hidden = !reviewing || current.status !== 'generating';
  $('finishReview').hidden = !reviewing || !current.review.accepted;
  $('answerAction').hidden = !canAnswer || !!current && !['paused', 'failed'].includes(current.status);
  $('answerAction').textContent = current?.status === 'paused' ? '继续审核' : current?.status === 'failed' ? '重试生成回答' : '基于已有结果回答';
  $('answerAction').dataset.run = job.run;
  const key = JSON.stringify([job.id, job.run, answers.map(answer => [answer.run, answer.status, answer.message, answer.review, answer.reviewed, answer.stage])]);
  if (key === drawnAnswers) return;
  drawnAnswers = key;
  $('answers').replaceChildren(...answers.map(answer => {
    if (answer.run === job.run) return answerView(answer);
    const details = document.createElement('details'), label = document.createElement('summary');
    label.textContent = `查看第 ${answer.run} 轮的回答 · ${scanLabels[answer.scanStatus]}`;
    details.append(label, answerView(answer));
    return details;
  }));
}
