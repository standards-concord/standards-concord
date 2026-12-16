import type { Page } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { test, expect, settle, signIn, uniq } from './fixtures';

/**
 * Expected answers for competency questions. A question used to pass whenever its SPARQL returned
 * any row (or ASK said yes), even the wrong rows. Now its author or an editor can say what it should
 * return, and it passes only on that answer; the use case page and the ontology's health show what
 * differed. Questions without an expected answer keep the old rule.
 */

type Text = { content: { type: string; text: string }[]; isError?: boolean };
const parse = (r: unknown) => JSON.parse((r as Text).content[0].text);

const X = 'https://example.org/expected#';
const DATA = `@prefix ex: <${X}> . ex:a ex:p "1" . ex:b ex:p "2" .`;

async function setUp(page: Page) {
  const owner = await signIn(page, { name: `Expected owner ${uniq()}`, role: 'owner' });
  const o = await (await page.request.post('/api/ontologies', { data: { title: `Expected answers ${uniq()}`, description: 'A throwaway standard for expected answers.', prefix: `ea${uniq()}` } })).json();
  const s = await (await page.request.post(`/api/ontologies/${o.id}/interviews`, { data: {} })).json();
  const rowsQ = `Which things have a p? ${uniq()}`;
  const askQ = `Does a have p 1? ${uniq()}`;
  const patched = await page.request.patch(`/api/use-cases/${s.useCaseId}`, {
    data: {
      sections: { name: `Expected answers use case ${uniq()}`, goal: 'Check answers' },
      competencyQuestions: [
        { id: `cq${uniq()}`, question: rowsQ, sparql: `SELECT ?thing WHERE { ?thing <${X}p> ?v }`, exampleData: DATA, status: 'untested' },
        { id: `cq${uniq()}`, question: askQ, sparql: `ASK { <${X}a> <${X}p> "1" }`, exampleData: DATA, status: 'untested' },
      ],
    },
  });
  expect(patched.ok(), await patched.text()).toBeTruthy();
  const uc = await patched.json();
  return { owner, o, useCaseId: s.useCaseId as string, rowsQ, askQ, rowsId: uc.competencyQuestions[0].id as string, askId: uc.competencyQuestions[1].id as string };
}

// Fresh testers cannot sign back in by id: keep their session instead.
async function rememberSession(page: Page) {
  const cookies = (await page.context().cookies()).filter((c) => c.name === 'concord_session');
  return async () => {
    await page.context().clearCookies({ name: 'concord_session' });
    await page.context().addCookies(cookies);
  };
}

async function openQuestion(page: Page, question: string) {
  await page.getByRole('button', { name: `Example answer, terms and test for “${question}”` }).click();
}

test('an editor sets expected answers, and a question passes only when its answer matches', async ({ page }) => {
  const { o, useCaseId, rowsQ, askQ } = await setUp(page);
  await page.goto(`/o/${o.id}/use-cases/${useCaseId}`);
  await settle(page);

  // Rows: fill in the current answer, then change one row so it no longer matches.
  await openQuestion(page, rowsQ);
  await expect(page.getByText('No expected answer: any answer passes.').first()).toBeVisible();
  await page.getByRole('button', { name: `Set expected answer for “${rowsQ}”` }).click();
  const form = page.getByRole('form', { name: `Expected answer for “${rowsQ}”` });
  await form.getByRole('button', { name: 'Fill in the current answer (2 rows)' }).click();
  await expect(form.getByRole('textbox', { name: '?thing, row 2' })).not.toHaveValue('');
  // ex: isn't one of the ontology's prefixes, so the IRIs are written in full (or in angle brackets).
  await form.getByRole('textbox', { name: '?thing, row 1' }).fill(`${X}a`);
  await form.getByRole('textbox', { name: '?thing, row 2' }).fill(`<${X}z>`);
  await form.getByRole('button', { name: 'Save expected answer' }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByText('Expected answer: Exactly these 2 rows')).toBeVisible();
  await expect(page.getByText('Fails on the working draft')).toBeVisible();
  const differed = page.getByRole('group', { name: 'What differed from the expected answer' });
  await expect(differed.getByRole('table').filter({ hasText: 'Expected but not returned (1)' })).toContainText(`${X}z`);
  await expect(differed.getByRole('table').filter({ hasText: 'Returned but not expected (1)' })).toContainText(`${X}b`);

  // At least the one right row passes, whatever else comes back.
  await page.getByRole('button', { name: `Change expected answer for “${rowsQ}”` }).click();
  await form.getByRole('combobox', { name: 'Rows to match' }).selectOption('at-least');
  await form.getByRole('button', { name: 'Remove row 2' }).click();
  await form.getByRole('button', { name: 'Save expected answer' }).click();
  await expect(page.getByText('Expected answer: At least this row')).toBeVisible();
  await expect(page.getByText('Passes on the working draft')).toBeVisible();

  // ASK: the query says yes, so expecting no fails and says why.
  await openQuestion(page, askQ);
  await page.getByRole('button', { name: `Set expected answer for “${askQ}”` }).click();
  const askForm = page.getByRole('form', { name: `Expected answer for “${askQ}”` });
  await expect(askForm.getByText('Now it answers yes.')).toBeVisible();
  await askForm.getByRole('radio', { name: 'No' }).check();
  await askForm.getByRole('button', { name: 'Save expected answer' }).click();
  await expect(page.getByText('Expected answer: No')).toBeVisible();
  await expect(page.getByText('Expected no, got yes')).toBeVisible();

  // Once the use case is shared, the ontology's health runs the questions against their expected answers.
  expect((await page.request.post(`/api/use-cases/${useCaseId}/visibility`, { data: { visibility: 'public' } })).ok()).toBeTruthy();
  const uc = await (await page.request.get(`/api/use-cases/${useCaseId}`)).json();
  if (uc.status === 'draft') expect((await page.request.post(`/api/use-cases/${useCaseId}/submit`)).ok()).toBeTruthy();
  await page.goto(`/o/${o.id}#health`);
  await settle(page);
  const questions = page.locator('#health').getByRole('button', { name: /^Competency questions/ });
  await expect(questions).toContainText('2 of 2 tested, 1 fail');
  const health = page.locator('#health');
  await expect(health.getByRole('img', { name: 'Does not give the expected answer' })).toBeVisible();
  await health.getByRole('button', { name: new RegExp(askQ.replace(/[?]/g, '\\?')) }).click();
  await expect(health.getByText('Expected no, got yes')).toBeVisible();

  // Removing it goes back to the old rule: yes passes.
  await page.goto(`/o/${o.id}/use-cases/${useCaseId}`);
  await settle(page);
  await openQuestion(page, askQ);
  await page.getByRole('button', { name: `Change expected answer for “${askQ}”` }).click();
  await page.getByRole('form', { name: `Expected answer for “${askQ}”` }).getByRole('button', { name: 'Remove expected answer' }).click();
  await expect(page.getByRole('button', { name: `Set expected answer for “${askQ}”` })).toBeVisible();
  await expect(page.getByText('Passes on the working draft')).toBeVisible();
});

test('only the author and editors set expected answers; a reviewer can run a test by API, outsiders can do neither', async ({ page }) => {
  const reviewer = await signIn(page, { name: `Expected reviewer ${uniq()}` });
  const asReviewer = await rememberSession(page);
  const { o, useCaseId, rowsQ, rowsId } = await setUp(page);
  expect((await page.request.put(`/api/ontologies/${o.id}/members/${reviewer.user.id}`, { data: { roles: ['reviewer'] } })).ok()).toBeTruthy();
  expect((await page.request.post(`/api/use-cases/${useCaseId}/visibility`, { data: { visibility: 'group' } })).ok()).toBeTruthy();
  const expected = { kind: 'rows', match: 'at-least', rows: [{ thing: `${X}a` }] };
  // A malformed expected answer is refused, and so is a body without one (it used to remove the saved answer).
  const put = (data: unknown) => page.request.put(`/api/use-cases/${useCaseId}/competency-questions/${rowsId}/expected`, { data });
  expect((await put({ expected: { kind: 'rows', match: 'sometimes', rows: [] } })).status()).toBe(400);
  expect((await put({ expected: { kind: 'rows', rows: [{ thing: '_:b0' }] } })).status()).toBe(400);
  expect((await put({ expected })).status()).toBe(200);
  expect((await put(expected)).status()).toBe(400);
  expect((await (await page.request.get(`/api/use-cases/${useCaseId}`)).json()).competencyQuestions[0].expected).toEqual(expected);

  // A reviewer still gets the question without its test or expected answer, as before; the API lets them run it.
  await asReviewer();
  await page.goto(`/o/${o.id}/use-cases/${useCaseId}`);
  await settle(page);
  await expect(page.getByText(rowsQ, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: `Example answer, terms and test for “${rowsQ}”` })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Set expected answer|Change expected answer|Run the test/ })).toHaveCount(0);
  const ran = await page.request.post(`/api/use-cases/${useCaseId}/competency-questions/${rowsId}/run`, { data: {} });
  expect(ran.status()).toBe(200);
  expect(await ran.json()).toMatchObject({ satisfied: true, check: { matched: true } });
  expect((await put({ expected: null })).status()).toBe(403);

  // Someone outside the working group can't see the use case at all.
  await signIn(page, { name: `Expected outsider ${uniq()}` });
  expect((await page.request.put(`/api/use-cases/${useCaseId}/competency-questions/${rowsId}/expected`, { data: { expected } })).status()).toBe(404);
  expect((await page.request.post(`/api/use-cases/${useCaseId}/competency-questions/${rowsId}/run`, { data: {} })).status()).toBe(404);
});

test('an agent lists competency questions and sets an expected answer over MCP', async ({ page, baseURL }) => {
  const { o, useCaseId, askQ, askId } = await setUp(page);
  const token = (await (await page.request.post('/api/agent-tokens', { data: { name: `Expected agent ${uniq()}` } })).json()).token as string;
  const client = new Client({ name: 'e2e-expected-agent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseURL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  try {
    const before = parse(await client.callTool({ name: 'competency_questions', arguments: { ontology: o.prefix } }));
    const ask = before.questions.find((q: { questionId: string }) => q.questionId === askId);
    expect(ask).toMatchObject({ useCase: useCaseId, question: askQ, passes: true });
    expect(ask.expected).toBeUndefined();

    const set = parse(await client.callTool({ name: 'set_expected_answer', arguments: { useCase: useCaseId, questionId: askId, expected: { kind: 'ask', value: false } } }));
    expect(set.expected).toEqual({ kind: 'ask', value: false });
    const after = parse(await client.callTool({ name: 'competency_questions', arguments: { ontology: o.prefix } }));
    expect(after.questions.find((q: { questionId: string }) => q.questionId === askId)).toMatchObject({ passes: false, expected: { kind: 'ask', value: false }, differences: { message: 'Expected no, got yes' } });

    const bad = await client.callTool({ name: 'set_expected_answer', arguments: { useCase: useCaseId, questionId: 'cq_nope', expected: null } });
    expect((bad as Text).isError).toBe(true);
  } finally {
    await client.close();
  }
  // The person sees what the agent set.
  await page.goto(`/o/${o.id}/use-cases/${useCaseId}`);
  await settle(page);
  await openQuestion(page, askQ);
  await expect(page.getByText('Expected answer: No')).toBeVisible();
});
