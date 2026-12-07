const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

function studio({ existingId = null, failUpdate = false } = {}) {
  const html = process.env.BOOK_STUDIO_HTML || fs.readFileSync('studio-v2.html', 'utf8');
  const source = html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  const functions = source.slice(source.indexOf('async function saveBook()'), source.lastIndexOf('\ninit();'));
  const calls = [];
  const location = { href: 'https://books.raven-sharp.com/studio-v2.html' };
  const draft = { title: 'Older title', pages: [
    { text: 'Page 1 revised', image_url: 'https://art.example/one.png', image_prompt: 'Keep Rizzy on the left.' },
    { text: 'Page 2', image_url: null, image_prompt: '' },
    { text: 'Page 3 revised', image_url: 'https://art.example/three.png', image_prompt: 'Preserve the same clothes.' },
  ] };
  const context = vm.createContext({
    savedBookId: existingId, draft, selectedProfile: { id: 'brand-1' },
    $: () => ({ value: 'New Title' }), cleanTitle: s => s,
    status() {}, location,
    async api(path, { method, body }) {
      calls.push({ path, method, body: JSON.parse(body) });
      if (path === '/books/book-1' && failUpdate) throw Error('write failed');
      if (path.includes('video-handoff')) return { target_url: 'https://content.raven-sharp.com/?book_handoff=fake' };
      return { id: 'book-1' };
    },
  });
  vm.runInContext(functions, context);
  return { context, calls, location, draft };
}

test('existing books save latest ordered page text, art and prompts before handoff', async () => {
  const { context, calls, location, draft } = studio({ existingId: 'book-1' });
  await context.sendToVideo();
  assert.deepEqual(calls.map(({ path, method }) => [path, method]), [
    ['/books/book-1', 'PUT'],
    ['/v2/books/book-1/video-handoff', 'POST'],
  ]);
  assert.equal(calls[0].body.title, 'New Title');
  assert.deepEqual(calls[0].body.pages, draft.pages.map(p => ({ ...p, image_prompt: p.image_prompt || null })));
  assert.match(location.href, /content\.raven-sharp\.com/);
});

test('new books are created once before the handoff', async () => {
  const { context, calls } = studio();
  await context.sendToVideo();
  assert.deepEqual(calls.map(({ path, method }) => [path, method]), [
    ['/books', 'POST'],
    ['/v2/books/book-1/video-handoff', 'POST'],
  ]);
});

test('a failed update never sends the previously saved version', async () => {
  const { context, calls, location } = studio({ existingId: 'book-1', failUpdate: true });
  await context.sendToVideo();
  assert.equal(calls.length, 1);
  assert.match(location.href, /books\.raven-sharp\.com/);
});
