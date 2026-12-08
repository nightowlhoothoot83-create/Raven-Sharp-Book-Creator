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
async function studio({ confirmDiscard = false, failUpdate = false, bookBrand = saved.brand_profile_id, failImage = false, failUpload = false } = {}) {
  const html = process.env.BOOK_STUDIO_HTML || fs.readFileSync('studio-v2.html', 'utf8');
  const source = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  const nodes = new Map(), calls = [], confirmations = [];
  let remainingUploadFailures=Number(failUpload);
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
    if (path === '/books/'+saved.id && method === 'GET') return respond({...saved,brand_profile_id:bookBrand});
    if (path === '/books/'+saved.id && method === 'PUT') return failUpdate ? respond({ detail: 'write failed' }, 500) : respond(saved);
    if (path === '/books' && method === 'POST') return respond({ id: 'fresh-book' });
    if (path === '/generate/text') return respond({ text: JSON.stringify({ title: 'Generated', pages: [{ text: 'Fixture page', image_prompt: 'Keep the art simple' }] }) });
    if (path === '/generate/image') return failImage ? respond({detail:'Rate limit reached'},429) : respond({imageB64:'Zml4dHVyZQ=='});
    if (path === '/brand-profiles/new-brand/upload-asset') return remainingUploadFailures-- > 0 ? respond({detail:'Upload failed'},500) : respond({url:'https://art.example/replacement.png'});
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

test('drafting performs one text request and zero illustration or storage requests', async () => {
  const t=await studio();
  t.node('idea').value='Story idea';
  t.node('make-images').checked=true;
  await t.context.generateBook();
  assert.deepEqual(t.calls.filter(r=>r.method==='POST').map(r=>r.path), ['/generate/text']);
  assert.match(t.node('pages').innerHTML, /Generate Page Art/);
});
test('generating one selected page requests one image and one upload, without changing any text or other artwork', async () => {
  const t=await studio({bookBrand:'new-brand'});
  await openExisting(t);
  await t.context.generatePageArt(0);
  assert.deepEqual(t.calls.filter(r=>r.method==='POST').map(r=>r.path), ['/generate/image','/brand-profiles/new-brand/upload-asset']);
  assert.equal(t.calls.find(r=>r.path==='/generate/image').body.prompt,'Use the reference shirt.');
  assert.match(t.node('pages').innerHTML, /replacement.png/);
  assert.match(t.node('pages').innerHTML, /First story page/);
  assert.match(t.node('pages').innerHTML, /art.example\/three.png/);
  assert.doesNotMatch(t.node('pages').innerHTML, /art.example\/one.png/);
});
test('reuse incurs zero API calls and does not change the selected page’s narration', async () => {
  const t=await studio();
  await openExisting(t);
  const before=t.calls.length;
  t.context.reusePageArt(1,'0');
  assert.equal(t.calls.length,before);
  const pages=t.node('pages').innerHTML;
  assert.equal((pages.match(/art.example\/one.png/g)||[]).length,2);
  assert.match(pages,/Page with no art/);
});
test('429 does not trigger automatic retries and existing art is retained', async () => {
  const t=await studio({bookBrand:'new-brand',failImage:true});
  await openExisting(t);
  await t.context.generatePageArt(0);
  assert.deepEqual(t.calls.filter(r=>r.method==='POST').map(r=>r.path), ['/generate/image']);
  assert.match(t.node('pages').innerHTML, /art.example\/one.png/);
  assert.match(t.node('status').textContent,/Rate limit reached/);
});
test('failed upload keeps the existing art and does not generate again', async () => {
  const t=await studio({bookBrand:'new-brand',failUpload:true});
  await openExisting(t);
  await t.context.generatePageArt(0);
  assert.deepEqual(t.calls.filter(r=>r.method==='POST').map(r=>r.path), ['/generate/image','/brand-profiles/new-brand/upload-asset']);
  assert.match(t.node('pages').innerHTML, /art.example\/one.png/);
  assert.match(t.node('status').textContent,/Upload failed/);
});

test('explicit upload retry reuses already generated bytes instead of spending another image request', async () => {
  const t=await studio({bookBrand:'new-brand',failUpload:true});
  await openExisting(t);
  await t.context.generatePageArt(0);
  assert.match(t.node('pages').innerHTML,/Retry Saving Page Art/);
  await t.context.generatePageArt(0);
  const writes=t.calls.filter(r=>r.method==='POST');
  assert.deepEqual(writes.map(r=>r.path),['/generate/image','/brand-profiles/new-brand/upload-asset','/brand-profiles/new-brand/upload-asset']);
  assert.equal(writes[1].body.image_base64,writes[2].body.image_base64);
  assert.match(t.node('pages').innerHTML,/replacement.png/);
});
