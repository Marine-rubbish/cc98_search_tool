const $ = id => document.getElementById(id);
const scanLabels = { paused: '暂停时', cancelled: '取消时', partial: '部分完成', finished_unverified: '搜索完成' };
let drawnAnswers;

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
    + `有楼层证据 ${answer.matchedTopics} 个，本次取材 ${used} 个主题 / ${answer.evidence.length} 个楼层`
    + (answer.readIssues ? ` · ${answer.readIssues} 项读取问题` : '');
  section.append(coverage);
  if (answer.status !== 'ready') {
    const status = document.createElement('p');
    status.textContent = answer.message || '正在根据本轮已保存的楼层生成回答…';
    section.append(status);
    return section;
  }
  const findings = answer.findings;
  if (findings.insufficientEvidence) {
    const note = document.createElement('p');
    note.className = 'evidence-gap';
    note.textContent = answer.evidence.length ? '现有证据不足以完整回答这个问题。' : '证据不足。本轮还没有核实到可引用的楼层。';
    section.append(note);
  }
  if (findings.items.length) {
    const list = document.createElement('ul');
    const sources = new Map(answer.evidence.map(source => [source.id, source]));
    for (const item of findings.items) {
      const li = document.createElement('li');
      li.textContent = item.text;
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
  $('planTerms').textContent = plan ? '本次站内检索词 · ' + plan.searches.join(' / ') : '检索计划尚未生成。';
  const notes = [plan?.note, native.note].filter(Boolean).join(' ');
  $('nativeNote').hidden = !notes;
  $('nativeNote').textContent = notes;
  const current = answers.find(answer => answer.run === job.run);
  const canAnswer = !job.desiredRunning && Object.hasOwn(scanLabels, job.status);
  $('answerHint').textContent = !canAnswer ? '暂停后可以先看已有证据。搜索完成时会自动回答。'
    : job.status === 'paused' && !plan ? '还未开始读取帖子。点击「继续搜索」可重新生成检索词。'
    : job.status === 'paused' ? '搜索已暂停。基于已保存楼层回答，或继续查找更多证据。' : '';
  $('answerAction').hidden = !canAnswer || (current && current.status !== 'failed');
  $('answerAction').textContent = current?.status === 'failed' ? '重试生成回答' : '基于已有结果回答';
  $('answerAction').dataset.run = job.run;
  const key = JSON.stringify([job.id, job.run, answers.map(answer => [answer.run, answer.status, answer.message])]);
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
