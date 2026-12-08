import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createAppServer } from './server.mjs';

const server = createAppServer();
let url;
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = `http://127.0.0.1:${server.address().port}/api/triage`;
});
after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});
async function post(body) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
  return { status: response.status, body: await response.json() };
}

test('Некорректный ввод возвращает HTTP 400', async () => {
  for (const body of ['', '{', 'null', '{}', '[]', '123', '{"text":null}', '{"text":42}', '{"text":false}', '{"text":[]}', '{"text":""}', '{"text":"  "}']) {
    assert.deepEqual(await post(body), { status: 400, body: { status: 'invalid_input' } }, body);
  }
});
test('Корректный ответ содержит тему и непустой черновик', async () => {
  for (const [text, topic] of [['  доставка  ', 'delivery'], ['цена', 'pricing'], ['Здравствуйте', 'other']]) {
    const result = await post(JSON.stringify({ text }));
    assert.equal(result.status, 200);
    assert.equal(result.body.status, 'ready');
    assert.equal(result.body.topic, topic);
    assert.equal(typeof result.body.draft, 'string');
    assert.ok(result.body.draft.trim());
  }
});
for (const marker of ['timeout', 'error', 'bad-json', 'bad-topic', 'empty-draft']) {
  test(`Сбой [${marker}] требует ручного разбора без черновика`, async () => {
    const start = performance.now();
    assert.deepEqual(await post(JSON.stringify({ text: `[${marker}]` })), {
      status: 200, body: { status: 'manual_review', topic: null, draft: null },
    });
    if (marker === 'timeout') {
      const elapsed = performance.now() - start;
      assert.ok(elapsed >= 250 && elapsed < 1000, `Ответ за ${elapsed} мс вместо ожидания модели 1200 мс`);
    }
  });
}

test('Страница очищает успешный черновик при сбое и восстанавливает кнопку', async () => {
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  const elements = Object.fromEntries(['form', '#result', '#message', 'button', '#status', '#topic', '#draft'].map(key => [key, {
    textContent: '', value: 'Заявка', hidden: true, disabled: false, setAttribute() {}, focus() {},
  }]));
  let submit;
  elements.form.addEventListener = (_, handler) => { submit = handler; };
  elements.form.querySelector = () => elements.button;
  let response = { ok: true, status: 200, json: async () => ({ status: 'ready', topic: 'delivery', draft: 'Черновик' }) };
  let calls = 0;
  const context = vm.createContext({
    document: { querySelector: key => elements[key] },
    fetch: async () => { calls++; if (response instanceof Error) throw response; return response; },
    AbortController, setTimeout, clearTimeout,
  });
  vm.runInContext(html.match(/<script type="module">([\s\S]*?)<\/script>/)[1], context);
  const send = () => submit({ preventDefault() {} });
  for (const failure of [
    { ok: true, status: 200, json: async () => ({ status: 'manual_review', topic: null, draft: null }) },
    new Error('Сеть недоступна'),
    { ok: true, status: 200, json: async () => { throw new SyntaxError('Битый JSON'); } },
  ]) {
    response = { ok: true, status: 200, json: async () => ({ status: 'ready', topic: 'delivery', draft: 'Черновик' }) };
    await send();
    assert.equal(elements['#draft'].textContent, 'Черновик');
    assert.equal(elements['#result'].hidden, false);
    response = failure;
    const pending = send();
    assert.equal(elements['#draft'].textContent, '', 'Черновик очищается сразу');
    assert.equal(elements.button.disabled, true);
    await pending;
    assert.equal(elements['#topic'].textContent, '');
    assert.equal(elements['#result'].hidden, true);
    assert.match(elements['#status'].textContent, /вручную/);
    assert.equal(elements.button.disabled, false);
  }
  elements['#message'].value = '  ';
  const previousCalls = calls;
  await send();
  assert.equal(calls, previousCalls, 'Пустой ввод не отправляется');
  assert.match(elements['#status'].textContent, /Введите/);
});
