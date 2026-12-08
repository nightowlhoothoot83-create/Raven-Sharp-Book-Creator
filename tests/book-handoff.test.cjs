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
async function studio({ confirmDiscard = false, failUpdate = false, failArtPage = 0, illustrationFixture = false } = {}) {
  const html = process.env.BOOK_STUDIO_HTML || fs.readFileSync('studio-v2.html', 'utf8');
  const source = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  const nodes = new Map(), calls = [], confirmations = [];
  let record=JSON.parse(JSON.stringify({...saved,updated_at:'rev-1'})), revision=1;
  if(illustrationFixture)record.pages=[{text:'Scene 1',image_prompt:'Draw red kite'},{text:'Scene 2',image_prompt:'Draw blue cart'},{text:'Scene 3',image_prompt:'Draw pink bag'}];
  let failurePending=failArtPage;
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
    if (path === '/books/'+saved.id && method === 'GET') return respond(JSON.parse(JSON.stringify(record)));
    if (path === '/books/'+saved.id && method === 'PUT') {
      if(failUpdate)return respond({detail:'write failed'},500);
      if(body.expected_updated_at!==record.updated_at)return respond({detail:'stale revision'},409);
      record={...record,title:body.title,pages:body.pages,updated_at:'rev-'+(++revision)};
      return respond(record);
    }
    if (path === '/books' && method === 'POST') return respond({ id: 'fresh-book', updated_at:'new-rev' });
    if (path === '/generate/text') return respond({ text: JSON.stringify({ title: 'Generated', pages: [{ text: 'Fixture page', image_prompt: 'Keep the art simple' }] }) });
    const hit=path.match(/^\/v2\/books\/existing-book\/pages\/(\d+)\/illustrate$/);
    if(hit){
      const number=Number(hit[1]);
      if(body.expected_updated_at!==record.updated_at)return respond({detail:'stale revision'},409);
      if(number===failurePending){failurePending=0;return respond({detail:'Rate limit reached'},429);}
      const page=record.pages[number-1];
      assert.ok(!page.image_url,'completed page was requested again');
      page.image_url='https://art.example/page-'+number+'.png';
      record.updated_at='rev-'+(++revision);
      return respond({page:number,image_url:page.image_url,updated_at:record.updated_at});
    }
    if (path.includes('video-handoff')) return respond({ target_url: 'https://content.raven-sharp.com/?book_handoff=fake' });
    assert.fail('Unexpected request: '+method+' '+path);
  };
  const context = vm.createContext({ URLSearchParams, location, fetch: request,
    document: { getElementById: node, querySelectorAll:()=>[] }, confirm(message){ confirmations.push(message); return confirmDiscard; } });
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
  assert.deepEqual(writes[0].body,{title:'New title',expected_updated_at:'rev-1',pages:[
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

test('story drafting only requests text, and does not spend illustration calls before review', async () => {
  const t=await studio();
  t.node('idea').value='Story idea';
  await t.context.generateBook();
  assert.deepEqual(t.calls.filter(r=>r.method==='POST').map(r=>r.path), ['/generate/text']);
});
test('approved books draw and checkpoint each missing page once in order; duplicate run is ignored', async () => {
  const t=await studio({illustrationFixture:true,confirmDiscard:true});
  await openExisting(t);
  await Promise.all([t.context.illustrateMissingPages(),t.context.illustrateMissingPages()]);
  await t.context.illustrateMissingPages();
  const writes=t.calls.filter(r=>r.method!=='GET');
  assert.deepEqual(writes.map(r=>r.path),[1,2,3].map(i=>'/v2/books/existing-book/pages/'+i+'/illustrate'));
  assert.deepEqual(writes.map(r=>r.body.expected_updated_at), ['rev-1','rev-2','rev-3']);
  assert.match(t.node('pages').innerHTML,/Scene 1/);
  assert.match(t.node('pages').innerHTML,/Scene 3/);
  assert.match(t.node('pages').innerHTML,/page-3.png/);
});
test('429 stops the batch without automatic retries; reopen resumes at the failed page only', async () => {
  const t=await studio({illustrationFixture:true,confirmDiscard:true,failArtPage:2});
  await openExisting(t);
  await t.context.illustrateMissingPages();
  assert.match(t.node('status').textContent,/1 page saved this run. Rate limit reached/);
  assert.match(t.node('pages').innerHTML,/page-1.png/);
  assert.doesNotMatch(t.node('pages').innerHTML,/page-3.png/);
  await openExisting(t);
  await t.context.illustrateMissingPages();
  const artCalls=t.calls.filter(r=>r.method==='POST').map(r=>r.path);
  assert.deepEqual(artCalls,[1,2,2,3].map(i=>'/v2/books/existing-book/pages/'+i+'/illustrate'));
  const pages=t.node('pages').innerHTML;
  assert.match(pages,/page-1.png/);
  assert.match(pages,/page-2.png/);
  assert.match(pages,/page-3.png/);
});
test('declining approval sends no illustration request', async () => {
  const t=await studio({illustrationFixture:true});
  await openExisting(t);
  await t.context.illustrateMissingPages();
  assert.equal(t.calls.filter(r=>r.method==='POST').length,0);
});
