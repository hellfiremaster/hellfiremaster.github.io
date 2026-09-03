// Run with: node --test tests/loading.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8').replace(/\r\n/g, '\n');
function section(start, end) {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Source section: ${start}`);
  return html.slice(from, to);
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function element() {
  const nodes = new Map();
  return {
    children: [], textContent: '', hidden: false,
    classList: { add() {}, remove() {} },
    addEventListener() {}, setAttribute() {}, removeAttribute() {},
    appendChild(child) { this.children.push(child); },
    remove() { this.removed = true; },
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, element());
      return nodes.get(selector);
    },
    querySelectorAll() { return []; },
  };
}
function context(extra = {}) {
  const body = element();
  return vm.createContext({
    console: { warn() {}, error() {} },
    document: {
      head: element(), createElement: element,
      getElementById: (id) => body.querySelector(id),
    },
    ...extra,
  });
}
const userSource = section('    const userCache =', '    async function fetchUserNicknameAndScore');
const editorSource = section('    const scriptRequests =', '    function createImageUploadHook');
const quizSource = section('    let quizQuestionsAll =', '    async function awardQuizPoints');
const postSource = section('    async function createPostItem(', '    /********************************\n     * 마법 관련 함수');
const listSource = section('    async function loadMorePosts()', '    async function refreshPostsFromFirstPage');

test('simultaneous author reads share a request; failures can retry', async () => {
  let calls = 0;
  let pending = deferred();
  const ctx = context({ db: {}, doc: (_, type, uid) => uid, getDoc: () => { calls++; return pending.promise; } });
  vm.runInContext(userSource, ctx);
  const first = ctx.fetchUserDoc('same');
  const second = ctx.fetchUserDoc('same');
  assert.equal(calls, 1);
  pending.reject(new Error('offline'));
  await Promise.all([assert.rejects(first), assert.rejects(second)]);
  pending = deferred();
  const retry = ctx.fetchUserDoc('same');
  assert.equal(calls, 2);
  pending.resolve({ exists: () => true, data: () => ({ nickname: 'author' }) });
  await retry;
  assert.equal((await ctx.fetchUserDoc('same')).data().nickname, 'author');
  assert.equal(calls, 2);
});

test('posts render in order while author and quiz requests remain pending', async () => {
  const authors = new Map();
  let quizReads = 0;
  const postList = element();
  const docs = ['one', 'two'].map((id) => ({ id, data: () => ({ uid: id, nickname: id, content: '<p>body</p>' }) }));
  const ctx = context({
    auth: { currentUser: null }, admin: false, db: {}, doc: (_, type, uid) => uid,
    getDoc: (uid) => { const d = deferred(); authors.set(uid, d); return d.promise; },
    fetch: () => { quizReads++; return new Promise(() => {}); },
    DOMPurify: { sanitize: (s) => s }, convertYouTubeLinks: (s) => s,
    formatDateTime: () => '', requireLogin() {}, getRankByScore: () => ({ icon: '★' }),
    postList, buildPostsQuery() {}, getDocs: async () => ({ docs, empty: false }),
    fetchComment: async () => {}, Math: { random: () => 0 },
  });
  vm.runInContext('let isLoading = false, lastVisible = null;\n' + userSource + quizSource + postSource + listSource, ctx);
  await ctx.loadMorePosts();
  assert.deepEqual(postList.children.filter((c) => c.id).map((c) => c.id), ['postCard-one', 'postCard-two']);
  assert.equal(authors.size, 2);
  assert.equal(quizReads, 1);
  const card = postList.children.find((c) => c.id === 'postCard-one');
  assert.equal(card.querySelector('#authorName-one').textContent, 'one');
  authors.get('one').resolve({ exists: () => true, data: () => ({ nickname: 'updated', score: 100 }) });
  await new Promise(setImmediate);
  assert.equal(card.querySelector('#authorName-one').textContent, 'updated');
  assert.equal(card.querySelector('#rankIcon-one').textContent, '★');
});

test('quiz failure removes its placeholder and a subsequent card retries', async () => {
  let calls = 0;
  const ctx = context({ fetch: async () => { calls++; return { ok: false }; } });
  vm.runInContext(quizSource, ctx);
  const card = ctx.createQuizCard();
  await new Promise(setImmediate);
  assert.equal(card.removed, true);
  ctx.createQuizCard();
  await new Promise(setImmediate);
  assert.equal(calls, 2);
});

test('failed post request releases the loading lock and the next request succeeds', async () => {
  let calls = 0;
  const ctx = context({ postList: element(), buildPostsQuery() {}, getDocs: async () => {
    if (++calls === 1) throw new Error('offline');
    return { docs: [], empty: true };
  } });
  vm.runInContext('let isLoading = false, lastVisible = null;\n' + listSource, ctx);
  await ctx.loadMorePosts();
  assert.match(ctx.document.getElementById('postsStatus').textContent, /다시 시도/);
  await ctx.loadMorePosts();
  assert.equal(calls, 2);
  assert.match(ctx.document.getElementById('postsStatus').textContent, /아직 게시글/);
});

test('editor scripts load on demand, retry after failure, and are shared by both editors', async () => {
  const made = [];
  class Editor { constructor(options) { this.options = options; made.push(this); } }
  Editor.plugin = { codeSyntaxHighlight() {} };
  const ctx = context({ window: { toastui: { Editor }, matchMedia: () => ({ matches: true }) }, createImageUploadHook() {} });
  vm.runInContext(editorSource, ctx);
  const scripts = ctx.document.head.children;
  assert.equal(scripts.length, 0);
  const failed = ctx.ensureEditor('create');
  scripts[0].onerror();
  await assert.rejects(failed);
  const first = ctx.ensureEditor('create');
  const again = ctx.ensureEditor('create');
  const edit = ctx.ensureEditor('edit');
  assert.equal(first, again);
  assert.equal(scripts.length, 2); // one failed attempt + one shared retry
  scripts[1].onload();
  await new Promise(setImmediate);
  assert.equal(scripts.length, 3); // shared syntax plugin
  scripts[2].onload();
  const [createResult, editResult] = await Promise.all([first, edit]);
  assert.equal(made.length, 2);
  assert.equal(createResult.options.theme, 'dark');
  assert.equal(createResult.options.autofocus, false);
  assert.equal(editResult.options.autofocus, false);
  assert.notEqual(createResult, editResult);
  assert.equal(await ctx.ensureEditor('create'), createResult);
  assert.equal(scripts.length, 3);
});

test('background preload waits for paint and idle time and shares scripts with an early click', async () => {
  let frame, idle;
  const made = [];
  class Editor { constructor(options) { this.options = options; made.push(this); } }
  Editor.plugin = { codeSyntaxHighlight() {} };
  const ctx = context({
    window: {
      toastui: { Editor }, matchMedia: () => ({ matches: false }),
      requestAnimationFrame: (callback) => { frame = callback; },
      requestIdleCallback: (callback) => { idle = callback; },
    },
    createImageUploadHook() {},
  });
  vm.runInContext(editorSource, ctx);
  const scripts = ctx.document.head.children;
  ctx.scheduleEditorPreload();
  assert.equal(scripts.length, 0);
  frame();
  assert.equal(scripts.length, 0);
  idle();
  assert.equal(scripts.length, 1);
  assert.equal(made.length, 0);
  const click = ctx.ensureEditor('create');
  assert.equal(scripts.length, 1);
  scripts[0].onload();
  await new Promise(setImmediate);
  assert.equal(scripts.length, 2);
  scripts[1].onload();
  await click;
  assert.equal(made.length, 1);
  assert.equal(made[0].options.autofocus, false);
});
