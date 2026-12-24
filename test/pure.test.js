const assert = require('assert');
const P = require('../lib/pure.js');

// 章节标题匹配
assert.strictEqual(P.chapterTitleOk('1.3 养成健康的生活习惯', '^1\\.\\d+'), true);
assert.strictEqual(P.chapterTitleOk('1.1 大学生活与健康成长', '^1\\.\\d+'), true);
assert.strictEqual(P.chapterTitleOk('2.1 范围外章节', '^1\\.\\d+'), false);
assert.strictEqual(P.chapterTitleOk('绪论', '^1\\.\\d+'), false);

// 任务标签
assert.strictEqual(P.isQuizTabLabel('2 章节测验'), true);
assert.strictEqual(P.isQuizTabLabel('2章节测验'), true);
assert.strictEqual(P.isQuizTabLabel('章节测验'), true);
assert.strictEqual(P.isQuizTabLabel('章节测验（2题）'), false);

// 贝塞尔端点
assert.strictEqual(P.bezier(0, 10, 20, 30, 0), 0);
assert.strictEqual(P.bezier(0, 10, 20, 30, 1), 30);

// 解析答案：数组
let a = P.parseAnswers('[{"index":1,"answer":"A"},{"index":2,"answer":"错"}]', 2);
assert.deepStrictEqual(a, [
  { index: 1, answer: 'A' },
  { index: 2, answer: '错' },
]);

// 解析答案：Markdown 代码围栏
a = P.parseAnswers('```json\n[{"index":1,"answer":["A","C"]}]\n```', 1);
assert.deepStrictEqual(a, [{ index: 1, answer: 'AC' }]);

// 解析答案：对象映射
a = P.parseAnswers('{"1":"B","2":"对"}', 2);
assert.deepStrictEqual(a, [
  { index: 1, answer: 'B' },
  { index: 2, answer: '对' },
]);

// 解析答案：前后夹杂文字 + answers 字段
a = P.parseAnswers('好的，答案如下：{"answers":[{"index":1,"answer":"A"}]} 完毕', 1);
assert.deepStrictEqual(a, [{ index: 1, answer: 'A' }]);

// 解析答案：单题裸字母
a = P.parseAnswers('A', 1);
assert.deepStrictEqual(a, [{ index: 1, answer: 'A' }]);

// 选项匹配：单选字母
const opts = [
  { label: 'A', text: '合理膳食、适量运动' },
  { label: 'B', text: '熬夜刷题' },
  { label: 'C', text: '暴饮暴食' },
  { label: 'D', text: '从不体检' },
];
assert.deepStrictEqual(P.chooseOptionIndexes(opts, 'A'), [0]);
assert.deepStrictEqual(P.chooseOptionIndexes(opts, 'a'), [0]);
assert.deepStrictEqual(P.chooseOptionIndexes(opts, 'A,C'), [0, 2]);
assert.deepStrictEqual(P.chooseOptionIndexes(opts, 'AC'), [0, 2]);

// 选项匹配：判断题
const judge = [
  { label: 'A', text: '对' },
  { label: 'B', text: '错' },
];
assert.deepStrictEqual(P.chooseOptionIndexes(judge, '错'), [1]);
assert.deepStrictEqual(P.chooseOptionIndexes(judge, '对'), [0]);
assert.deepStrictEqual(P.chooseOptionIndexes(judge, 'B'), [1]);
assert.deepStrictEqual(P.chooseOptionIndexes(judge, '正确'), [0]);

// 选项匹配：文本包含
assert.deepStrictEqual(P.chooseOptionIndexes(opts, '暴饮暴食'), [2]);

// Prompt 构建包含题号与选项
const prompt = P.buildQuizPrompt([
  {
    index: 1,
    type: 'single',
    title: '以下哪项正确',
    options: opts,
  },
]);
assert.ok(prompt.includes('【第1题】'));
assert.ok(prompt.includes('A. 合理膳食、适量运动'));
assert.ok(prompt.includes('JSON'));

console.log('pure tests passed');
