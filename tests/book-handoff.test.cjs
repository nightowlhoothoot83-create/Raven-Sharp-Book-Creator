const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const saved = {
  id: 'existing-book', title: 'Original Book', brand_profile_id: 'older-missing-brand', output_format: 'paperback',
  pages: [
    { text: 'First story page', image_url: 'https://art.example/one.png', image_prompt: 'Use the reference shirt.' },
    { text: 'Page with no art' },
    { text: 'Third page', image_url: 'https://art.example/three.png', image_prompt: null },
  ],
};
async function studio({ confirmDiscard = false, failUpdate = false } = {}) {
  const html = process.env.BOOK_STUDIO_HTML || fs.readFileSync('studio-v2.html', 'utf8');
  const source = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  const nodes = new Map(), calls = [], confirmations = [];
  const location = { href: 'https://books.raven-sharp.com/studio-v2.html', search: '', hash: '' };
  const node = id => {
    if (nodes.has(id)) return nodes.get(id);
    const classes = new Set(['hidden']);
    const el = {
      value: '', options: [], style: {}, textContent: '', disabled: false,
      classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
      get innerHTML(){return this.html || '';},
      set innerHTML(value){ this.html=value; this.options=[...value.matchAll(/<option\b/g)]; },
    };
    nodes.set(id, el);
    return el;
  };
  const request = async (url, options) => {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/^\/api/, '') + parsed.search;
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method, body });
    const respond = (payload, status = 200) => ({ ok: status < 400, status, async json(){ return payload; } });
    if (path === '/auth/me') return respond({ email: 'reader@example.test' });
    if (path === '/brand-profiles') return respond([{ id: 'new-brand', name: 'Current Brand' }]);
    if (path === '/books?summary=true') return respond([{ id: saved.id, title: saved.title }]);
    if (path === '/books/'+saved.id && method === 'GET') return respond(saved);
    if (path === '/books/'+saved.id && method === 'PUT') return failUpdate ? respond({ detail: 'write failed' }, 500) : respond(saved);
    if (path === '/books' && method === 'POST') return respond({ id: 'fresh-book' });
    if (path === '/generate/text') return respond({ text: JSON.stringify({ title: 'Generated', pages: [{ text: 'Fixture page', image_prompt: 'Keep the art simple' }] }) });
    if (path.includes('video-handoff')) return respond({ target_url: 'https://content.raven-sharp.com/?book_handoff=fake' });
    assert.fail('Unexpected request: '+method+' '+path);
  };
  const context = vm.createContext({ URLSearchParams, location, fetch: request,
    document: { getElementById: node }, confirm(message){ confirmations.push(message); return confirmDiscard; } });
  vm.runInContext(source.replace(/\ninit\(\);\s*$/, '\nglobalThis.boot = init();'), context);
  await context.boot;
  return { context, calls, location, node, confirmations };
}
async function openExisting(t) {
  t.node('saved-book-select').value=saved.id;
  t.context.updateBookControls();
  assert.equal(t.node('open-book-btn').disabled,false);
  await t.context.openSavedBook();
}
test('signed-in studio lists and reopens books without generating or writing data', async () => {
  const t = await studio();
  assert.match(t.node('saved-book-select').innerHTML, /Original Book/);
  assert.equal(t.node('saved-book-select').disabled,false);
  await openExisting(t);
  assert.equal(t.node('book-title').value, 'Original Book');
  assert.equal(t.node('brand-select').value, '');
  assert.equal(t.node('book-card').classList.contains('hidden'),false);
  const pages = t.node('pages').innerHTML;
  const ordered = ['First story page','Page with no art','Third page'].map(text => pages.indexOf(text));
  assert.ok(ordered[0] >= 0 && ordered[0]<ordered[1] && ordered[1]<ordered[2]);
  assert.match(pages, /Use the reference shirt/);
  assert.ok(t.calls.every(r=>r.method==='GET'));
});
test('edition saves latest ordered pages to the existing ID without changing its brand or format', async () => {
  const t = await studio();
  await openExisting(t);
  t.node('book-title').value='New title';
  vm.runInContext("draft.pages[0].text='Updated narration'", t.context);
  await t.context.sendToVideo();
  const writes=t.calls.filter(r=>r.method!=='GET');
  assert.deepEqual(writes.map(r=>[r.method,r.path]), [['PUT','/books/'+saved.id],['POST','/v2/books/'+saved.id+'/video-handoff']]);
  assert.deepEqual(writes[0].body,{title:'New title',pages:[
    {...saved.pages[0],text:'Updated narration'},
    {text:'Page with no art',image_url:null,image_prompt:null},
    saved.pages[2],
  ]});
  assert.match(t.location.href,/content\.raven-sharp\.com/);
});
test('new drafts create one record and hand off the new ID', async () => {
  const t = await studio();
  t.node('idea').value='Story idea';
  await t.context.generateBook();
  await t.context.sendToVideo();
  const writes=t.calls.filter(r=>r.method!=='GET');
  assert.deepEqual(writes.map(r=>r.path), ['/generate/text','/books','/v2/books/fresh-book/video-handoff']);
  assert.equal(writes[1].body.brand_profile_id,'new-brand');
  assert.equal(writes[1].body.pages[0].image_prompt,'Keep the art simple');
});
test('cancelling a reopen preserves an unsaved edit', async () => {
  const t = await studio();
  await openExisting(t);
  t.node('book-title').value='Unsaved title';
  const calls=t.calls.length;
  await t.context.openSavedBook();
  assert.equal(t.confirmations.length,1);
  assert.equal(t.calls.length,calls);
  assert.equal(t.node('book-title').value,'Unsaved title');
});
test('a failed update never sends the previously saved version', async () => {
  const t = await studio({failUpdate:true});
  await openExisting(t);
  await t.context.sendToVideo();
  assert.deepEqual(t.calls.filter(r=>r.method!=='GET').map(r=>r.method), ['PUT']);
  assert.match(t.node('status').textContent,/write failed/);
  assert.match(t.location.href,/books\.raven-sharp\.com/);
});
