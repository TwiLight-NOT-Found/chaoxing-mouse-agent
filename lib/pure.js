/* 纯函数工具：无 DOM 依赖，可在 Node 中单测 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CXAPure = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  /** 形如 1.1 / 2.3.1 开头的章节标题 */
  const CHAPTER_TITLE_RE = /^\d+(?:\.\d+)+\s*\S/;

  /** 章节测验标签文本（允许前置任务序号） */
  function isQuizTabLabel(text) {
    return /^(\d+)?章节测验$/.test(norm(text).replace(/\s+/g, ''));
  }

  function bezier(a, b, c, d, t) {
    const u = 1 - t;
    return u * u * u * a + 3 * u * u * t * b + 3 * u * t * t * c + t * t * t * d;
  }

  function chapterTitleOk(text, regexStr) {
    const t = norm(text);
    if (!CHAPTER_TITLE_RE.test(t)) return false;
    if (!regexStr) return true;
    try {
      return new RegExp(regexStr).test(t);
    } catch (e) {
      return false;
    }
  }

  function buildQuizPrompt(questions) {
    const lines = ['请解答以下测验题。'];
    lines.push('输出格式：JSON 数组，每项 {"index": 题号数字, "answer": "..."}。');
    lines.push('单选题 answer 为大写字母（如 "A"）；多选题按字母顺序拼接（如 "AC"）；判断题 answer 为 "对" 或 "错"；填空题按空顺序用 "；" 分隔；简答题给出简洁答案文本。');
    lines.push('index 与下方【第N题】的 N 一致。只输出 JSON 数组本身。');
    lines.push('');
    for (const q of questions || []) {
      lines.push(`【第${q.index}题】类型:${q.type || '未知'}`);
      lines.push(q.title || '');
      if (q.options && q.options.length) {
        lines.push(q.options.map((o) => `${o.label}. ${o.text}`).join('\n'));
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  function tryJson(s) {
    try {
      return JSON.parse(s);
    } catch (e) {
      return null;
    }
  }

  /**
   * 解析 DeepSeek 返回内容为 [{index, answer}]。
   * 兼容 Markdown 代码围栏、对象映射、数组对象等形态。
   */
  function parseAnswers(content, count) {
    if (content == null) return [];
    let txt = String(content).trim();
    txt = txt.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    const normalize = (j) => {
      if (!j) return null;
      if (Array.isArray(j)) return j;
      if (Array.isArray(j.answers)) return j.answers;
      if (Array.isArray(j.result)) return j.result;
      if (typeof j === 'object') {
        const arr = Object.entries(j)
          .filter(([k, v]) => /\d/.test(k) && v != null && typeof v !== 'object')
          .map(([k, v], i) => ({ index: Number(String(k).replace(/\D/g, '')) || i + 1, answer: v }));
        return arr.length ? arr : null;
      }
      return null;
    };

    let arr = normalize(tryJson(txt));
    if (!arr) {
      const a = txt.indexOf('[');
      const b = txt.lastIndexOf(']');
      if (a >= 0 && b > a) arr = normalize(tryJson(txt.slice(a, b + 1)));
    }
    if (!arr) {
      const a = txt.indexOf('{');
      const b = txt.lastIndexOf('}');
      if (a >= 0 && b > a) arr = normalize(tryJson(txt.slice(a, b + 1)));
    }

    const out = [];
    if (arr) {
      for (const it of arr) {
        if (it == null) continue;
        let idx;
        let ans;
        if (typeof it === 'object') {
          idx = Number(it.index ?? it.id ?? it.no ?? it.question ?? it.q);
          ans = it.answer ?? it.ans ?? it.value ?? it.result ?? '';
          if (Array.isArray(ans)) ans = ans.join('');
          if (ans && typeof ans === 'object') ans = ans.answer ?? ans.text ?? '';
        } else if (typeof it === 'string' && count === 1) {
          idx = 1;
          ans = it;
        } else {
          continue;
        }
        idx = Number(idx);
        ans = String(ans == null ? '' : ans).trim();
        if (!Number.isFinite(idx) || !ans) continue;
        out.push({ index: idx, answer: ans });
      }
    }

    if (!out.length && count === 1) {
      const m = txt.match(/^([A-H]|对|错|正确|错误|[^\s].{0,300})$/);
      if (m) out.push({ index: 1, answer: m[1].trim() });
    }
    return out;
  }

  /**
   * 依据答案文本与选项数组，返回需要点击的选项下标。
   * options: [{label:'A', text:'...'}]
   */
  function chooseOptionIndexes(options, answer) {
    const a = String(answer == null ? '' : answer).trim();
    if (!Array.isArray(options) || !options.length || !a) return [];
    const labels = options.map((o) => String(o.label || '').trim().toUpperCase());

    if (/^[A-H](?:\s*[,，、/]?\s*[A-H])*$/i.test(a)) {
      const letters = a.toUpperCase().replace(/[^A-H]/g, '');
      const idx = [];
      let ok = true;
      for (const ch of new Set(letters.split(''))) {
        const i = labels.indexOf(ch);
        if (i < 0) {
          ok = false;
          break;
        }
        idx.push(i);
      }
      if (ok && idx.length) return idx;
    }

    const positive = /^(对|正确|√|T|TRUE|是)/i.test(a);
    const negative = /^(错|错误|×|F|FALSE|否)/i.test(a);
    if (positive || negative) {
      const pos = [];
      const neg = [];
      options.forEach((o, i) => {
        const t = `${o.text || ''} ${o.label || ''}`;
        if (/对|正确|√|true|是/i.test(t)) pos.push(i);
        else if (/错|错误|×|false|否/i.test(t)) neg.push(i);
      });
      if (positive && pos.length) return pos;
      if (negative && neg.length) return neg;
    }

    const squash = (s) => String(s || '').replace(/[\s，。；：、,.;:]/g, '');
    const k = squash(a);
    if (k) {
      const byText = options.findIndex((o) => {
        const t = squash(o.text);
        return t && (t.includes(k) || (k.includes(t) && t.length > 1));
      });
      if (byText >= 0) return [byText];
    }
    return [];
  }

  return {
    norm,
    CHAPTER_TITLE_RE,
    isQuizTabLabel,
    bezier,
    chapterTitleOk,
    buildQuizPrompt,
    parseAnswers,
    chooseOptionIndexes,
  };
});
