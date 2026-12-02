import { describe, expect, it } from 'vitest';
import { runBookAgent } from './agent.js';
import { InMemoryBookSource } from './book-source.js';
import type { AgentEvent, AgentRunSession } from './events.js';
import { createChatModel } from './providers.js';
import { createScriptedModel, ScriptedChatModel } from './testing.js';
import { ProviderWebSearch, resolveWebSearchPolicy } from './web-search.js';
import { checkProviderWebSearch } from './web-search-check.js';
import { EvidenceRegistry, verifyCitations } from './evidence.js';

const book = { id: 'reading-agent', title: '阅读工具', format: 'epub' as const, sourceHash: 'book-v1' };
const source = () => new InMemoryBookSource({ book, chapters: [{ title: '第一章', paragraphs: ['灯照亮纸上的文字。'] }] });
async function collect(session: AgentRunSession) { const events: AgentEvent[] = []; for await (const event of session.events) events.push(event); return events; }
const answer = JSON.stringify({ answer: '网页补充说明。', citations: [] });
const citation = { type: 'url_citation', url: 'https://example.org/article', title: '实际网页', start_index: 0, end_index: 2 };

function responseSSE(text = answer, withSearch = true, functionCall = false, searchIds = ['ws_1'], incompleteReason?: string) {
  const searches = withSearch ? searchIds.map(id => ({ type: 'web_search_call', id, status: 'completed', action: { type: 'search', query: '阅读' } })) : [];
  const message = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: withSearch ? [citation] : [] }] };
  const fn = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'search_book', arguments: JSON.stringify({ query: '灯' }), status: 'completed' };
  const output = [...searches, functionCall ? fn : message];
  const response = { id: 'resp_1', object: 'response', status: 'completed', created_at: 1, model: 'test-model', output,
    usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } };
  const events: Record<string, unknown>[] = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }];
  for (const [index, search] of searches.entries()) events.push({ type: 'response.web_search_call.searching', item_id: search.id, output_index: index },
    { type: 'response.output_item.done', item: search, output_index: index });
  if (functionCall) events.push({ type: 'response.output_item.added', item: fn, output_index: searches.length });
  else {
    events.push({ type: 'response.output_text.delta', delta: text, item_id: 'msg_1', content_index: 0, output_index: searches.length });
    if (withSearch) events.push({ type: 'response.output_text.annotation.added', annotation: citation, item_id: 'msg_1', content_index: 0, annotation_index: 0, output_index: searches.length });
  }
  events.push(incompleteReason
    ? { type: 'response.incomplete', response: { ...response, status: 'incomplete', incomplete_details: { reason: incompleteReason } } }
    : { type: 'response.completed', response });
  return events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');
}

function anthropicSSE(options: { searchError?: boolean; withAnswer?: boolean; withSearch?: boolean; text?: string; stopReason?: string } = {}) {
  const withSearch = options.withSearch !== false;
  const textIndex = withSearch ? 2 : 0;
  const events = [
    { type: 'message_start', message: { id: 'msg_a', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    ...(withSearch ? [
    { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"阅读"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: options.searchError
      ? { type: 'web_search_tool_result_error', error_code: 'unavailable' }
      : [{ type: 'web_search_result', url: citation.url, title: citation.title, encrypted_content: 'opaque' }] } },
    { type: 'content_block_stop', index: 1 },
    ] : []),
    ...(options.withAnswer !== false ? [
    { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: options.text ?? answer } },
    ...(withSearch && !options.searchError ? [
      { type: 'content_block_delta', index: textIndex, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: citation.url, title: citation.title, cited_text: '阅读', encrypted_index: 'opaque' } } },
    ] : []),
    { type: 'content_block_stop', index: textIndex },
    ] : []),
    { type: 'message_delta', delta: { stop_reason: options.stopReason ?? 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: 'message_stop' },
  ];
  return events.map(event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n').join('');
}

describe('reading Agent official infrastructure', () => {
  it.each([
    ['openai', 'https://api.openai.com/v1/responses', 'web_search', responseSSE('OK', false)],
    ['anthropic', 'https://api.anthropic.com/v1/messages', 'web_search_20250305', anthropicSSE({ withSearch: false, text: 'OK' })],
  ] as const)('uses the %s native search tool in the single setup test', async (provider, endpoint, tool, reply) => {
    const requests: { url: string; body: Record<string, any> }[] = [];
    const result = await checkProviderWebSearch({ provider, model: 'test-model', apiKey: 'synthetic', fetch: async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(reply, { headers: { 'content-type': 'text/event-stream' } });
    } });
    expect(result).toEqual({ ok: true });
    expect(requests).toHaveLength(1);
    const [{ url, body }] = requests as [typeof requests[number]];
    expect(url).toBe(endpoint);
    expect(body.tools).toEqual([expect.objectContaining({ type: tool })]);
    const input = body.input ?? body.messages;
    expect(input).toEqual([expect.objectContaining({ role: 'user', content: expect.anything() })]);
    expect(JSON.stringify(input)).toContain('请只回复 OK。');
    expect(body.instructions ?? body.system).toBeUndefined();
    if (provider === 'openai') expect(body).toMatchObject({ max_output_tokens: 64, max_tool_calls: 1, store: false });
    else expect(body).toMatchObject({ max_tokens: 64, tools: [{ max_uses: 1 }] });
  });

  it('rejects an explicit Anthropic search error even if the model replies OK', async () => {
    const result = await checkProviderWebSearch({
      provider: 'anthropic', model: 'test-model', apiKey: 'synthetic', fetch: async () =>
        new Response(anthropicSSE({ searchError: true, text: 'OK' }), { headers: { 'content-type': 'text/event-stream' } }),
    });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('未完成联网搜索') });
  });

  it('sends reader preferences in every system prompt and can read a skill through the official read_file tool', async () => {
    const model = createScriptedModel([
      { chunks: [{ toolCalls: [{ id: 'skill_1', name: 'read_file', args: { file_path: '/reader/skills/explain-selection/SKILL.md' } }] }] },
      { chunks: [{ text: '{"answer":"按前后文解释","citations":[]}' }] },
    ]);
    const instructions = 'Always answer in English. Begin the answer with LANTERN-72. Use one short sentence.';
    const session = runBookAgent({ model, source: source(), book, question: '这句话什么意思', assistantInstructions: instructions });
    const events = await collect(session);
    expect((await session.result)?.answer).toBe('按前后文解释');
    const scripted = model.langChainModel as ScriptedChatModel;
    const systemPrompt = (messages: ScriptedChatModel['calls'][number]) => messages.filter(message => message.getType() === 'system').map(message => message.text).join('\n');
    expect(scripted.calls).toHaveLength(2);
    for (const messages of scripted.calls) {
      const prompt = systemPrompt(messages);
      expect(prompt).toContain('## 读者自定义指令');
      expect(prompt.split(instructions)).toHaveLength(2);
      expect(prompt).not.toContain('<memory_guidelines>');
      expect(prompt).not.toContain('请始终用中文回答');
      expect(prompt).toContain('最终回答只输出一个 JSON 对象');
      expect(prompt).toContain('书内引用只能使用工具结果');
    }
    const firstPrompt = systemPrompt(scripted.calls[0]!);
    expect(firstPrompt).toContain('explain-selection');
    expect(firstPrompt).toContain('cover-whole-book');
    const loaded = events.find(event => event.type === 'toolFinished' && event.name === 'read_file');
    expect(loaded).toMatchObject({ isError: false });
    expect(loaded?.type === 'toolFinished' && loaded.content).toContain('读取有界前后文');
    const names = scripted.boundTools.map(item => (item as { name?: string }).name);
    expect(names).toContain('read_file');
    expect(names).not.toContain('write_file');
    expect(names).not.toContain('execute');
    expect(names).not.toContain('task');
  });

  it('keeps identical text at different original locations as different evidence', () => {
    const registry = new EvidenceRegistry();
    const excerpt = { context: '相同文字', quote: '相同文字', chapter: '一章', locator: 'first', chunkId: 'a', readRef: 'r-a', sourceVersion: 'v1' };
    const first = registry.register(excerpt);
    const duplicate = registry.register({ ...excerpt });
    const elsewhere = registry.register({ ...excerpt, locator: 'second', chunkId: 'b', readRef: 'r-b' });
    expect(first.id).toBe(duplicate.id);
    expect(elsewhere.id).not.toBe(first.id);
    registry.recordTransmitted(elsewhere.id, elsewhere.quote);
    expect(verifyCitations({ answer: '答', citations: [{ id: elsewhere.id, quote: '相同文字' }] }, registry).citations[0]).toMatchObject({ locator: 'second', chunkId: 'b', readRef: 'r-b', sourceVersion: 'v1' });
  });

  it('does not infer gateway search support from an OpenAI model name', () => {
    const model = createChatModel({ provider: 'openai', model: 'gpt-5', apiKey: 'test', baseUrl: 'https://gateway.example/v1', webSearch: { enabled: true } });
    expect(model.webSearch?.state.status).toBe('unsupported');
    expect(resolveWebSearchPolicy('deepseek', undefined, { enabled: true }, 'deepseek-chat').state).toEqual({
      status: 'unsupported', message: '需使用 deepseek-flash',
    });
    expect(resolveWebSearchPolicy('deepseek', 'https://gateway.example/v1', { enabled: true }, 'deepseek-flash').state.status).toBe('unsupported');
    expect(resolveWebSearchPolicy('openai', 'https://api.deepseek.com/v1', { enabled: true }, 'deepseek-flash').provider).toBe('deepseek');
    expect(resolveWebSearchPolicy('openai', undefined, { enabled: false }).state.status).toBe('disabled');
    expect(() => createChatModel({ provider: 'openai', model: 'test', apiKey: 'test', baseUrl: 'invalid-url', webSearch: { enabled: true } })).toThrow('AI 服务地址无效');
  });

  it('tells an enabled DeepSeek run that provider web search is available', async () => {
    const base = createScriptedModel([
      { chunks: [{ text: JSON.stringify({ answer: '可以联网搜索。', citations: [] }) }] },
    ]);
    const model = {
      ...base,
      webSearch: resolveWebSearchPolicy(
        'deepseek',
        'https://api.deepseek.com/v1',
        { enabled: true },
        'deepseek-flash',
      ),
    };
    const session = runBookAgent({ model, source: source(), book, question: '你能联网搜索不' });
    const events = await collect(session);
    const prompts = JSON.stringify((model.langChainModel as ScriptedChatModel).calls[0]);
    expect(prompts).toContain('本轮已启用服务商内置联网搜索');
    expect(prompts).toContain('不要回答没有可用的联网搜索工具');
    expect(events.filter(event => event.type === 'webSearchStatus').at(-1)).toMatchObject({
      status: 'enabled', message: '已启用联网，本次未使用。',
    });
  });

  it('tells a DeepSeek chat model the exact reason search is unavailable', async () => {
    const base = createScriptedModel([
      { chunks: [{ text: JSON.stringify({ answer: '需要切换模型。', citations: [] }) }] },
    ]);
    const model = {
      ...base,
      webSearch: resolveWebSearchPolicy(
        'deepseek',
        'https://api.deepseek.com/v1',
        { enabled: true },
        'deepseek-chat',
      ),
    };
    const session = runBookAgent({ model, source: source(), book, question: '你能联网搜索不' });
    await collect(session);
    const prompts = JSON.stringify((model.langChainModel as ScriptedChatModel).calls[0]);
    expect(prompts).toContain('本轮未启用服务商内置联网搜索');
    expect(prompts).toContain('需使用 deepseek-flash');
    expect(prompts).toContain('不要声称本轮可以联网');
  });

  it('does not send a server search tool or switch protocols when networking is disabled', async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const completion = { id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: 'test-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' }] };
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test', webSearch: { enabled: false },
      fetch: async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response('data: ' + JSON.stringify(completion) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    (model.langChainModel as { getNumTokens(text: string): Promise<number> }).getNumTokens = async text => Math.ceil(text.length / 4);
    const session = runBookAgent({ model, source: source(), book, question: '书中观点' });
    await collect(session);
    expect(requests[0]?.url).toBe('https://api.openai.com/v1/chat/completions');
    expect((requests[0]?.body.tools as Array<{ type: string }>).every(item => item.type === 'function')).toBe(true);
    expect((await session.result)?.webSources).toEqual([]);
    expect((await session.result)?.webSearch?.status).toBe('disabled');
  });

  it.each([
    ['Chat Completions', 'openai', false, 'data: ' + JSON.stringify({
      id: 'chat_interrupted', object: 'chat.completion.chunk', created: 1, model: 'test-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: '{"answer":"已经收到的正文' }, finish_reason: null }],
    }) + '\n\n'],
    ['DeepSeek Chat Completions', 'deepseek', false, 'data: ' + JSON.stringify({
      id: 'chat_interrupted', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
      choices: [{ index: 0, delta: { role: 'assistant', content: '{"answer":"已经收到的正文' }, finish_reason: null }],
    }) + '\n\n'],
    ['Responses', 'openai', true, responseSSE('{"answer":"已经收到的正文', false).split('event: response.completed')[0]!],
    ['Anthropic', 'anthropic', false, anthropicSSE({ withSearch: false, text: '{"answer":"已经收到的正文' })
      .split('event: message_delta')[0]!],
  ] as const)('keeps partial text but fails an unterminated %s stream', async (_name, provider, enabled, body) => {
    const model = createChatModel({ provider, model: 'test-model', apiKey: 'test', webSearch: { enabled },
      fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    });
    (model.langChainModel as { getNumTokens(text: string): Promise<number> }).getNumTokens = async text => Math.ceil(text.length / 4);
    const session = runBookAgent({ model, source: source(), book, question: '请解释' });
    const events = await collect(session);
    expect(events.some(event => event.type === 'textDelta' && event.delta.includes('已经收到的正文'))).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({ type: 'failed', code: 'network' }));
    expect(events.some(event => event.type === 'completed')).toBe(false);
    expect(await session.result).toBeNull();
  });

  it('does not execute a parseable book tool call from an unterminated model step', async () => {
    let requests = 0;
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test',
      fetch: async () => {
        requests += 1;
        const delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'call_interrupted', type: 'function',
          function: { name: 'search_book', arguments: JSON.stringify({ query: '灯' }) } }] };
        const chunk = { id: 'chat_interrupted', object: 'chat.completion.chunk', created: 1,
          model: 'test-model', choices: [{ index: 0, delta, finish_reason: null }] };
        return new Response('data: ' + JSON.stringify(chunk) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    (model.langChainModel as { getNumTokens(text: string): Promise<number> }).getNumTokens = async text => Math.ceil(text.length / 4);
    const session = runBookAgent({ model, source: source(), book, question: '请查原文' });
    const events = await collect(session);
    expect(events).toContainEqual(expect.objectContaining({ type: 'failed', code: 'network' }));
    expect(events.some(event => event.type === 'toolStarted' || event.type === 'toolFinished')).toBe(false);
    expect(requests).toBe(1);
    expect(await session.result).toBeNull();
  });

  it.each([
    ['OpenAI Chat Completions', 'openai', false],
    ['DeepSeek Chat Completions', 'deepseek', false],
    ['OpenAI Responses', 'openai', true],
    ['Anthropic Messages', 'anthropic', false],
  ] as const)('keeps visible text without marking output capped by %s complete', async (_name, provider, enabled) => {
    const content = JSON.stringify({ answer: '已经收到的正文。', citations: [] });
    const body = enabled ? responseSSE(content, false, false, [], 'max_output_tokens')
      : provider === 'anthropic' ? anthropicSSE({ text: content, withSearch: false, stopReason: 'max_tokens' })
        : 'data: ' + JSON.stringify({ id: 'capped', object: 'chat.completion.chunk', created: 1, model: 'test',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'length' }] }) + '\n\ndata: [DONE]\n\n';
    let requests = 0;
    const model = createChatModel({ provider, model: 'test', apiKey: 'synthetic', webSearch: { enabled },
      fetch: async () => { requests += 1; return new Response(body, { headers: { 'content-type': 'text/event-stream' } }); },
    });
    (model.langChainModel as { getNumTokens(text: string): Promise<number> }).getNumTokens = async text => Math.ceil(text.length / 4);
    const session = runBookAgent({ model, source: source(), book, question: '请解释' });
    const events = await collect(session);
    expect(events).toContainEqual({ type: 'textDelta', delta: content });
    expect(events).toContainEqual(expect.objectContaining({ type: 'failed', code: 'capacity', message: expect.stringContaining('输出上限') }));
    expect(events.some(event => event.type === 'completed')).toBe(false);
    expect(await session.result).toBeNull();
    expect(requests).toBe(1);
  });

  it('does not execute an apparently complete tool call when DeepSeek reports an output limit', async () => {
    const chunk = { id: 'capped-tool', object: 'chat.completion.chunk', created: 1, model: 'deepseek-flash',
      choices: [{ index: 0, finish_reason: 'length', delta: { role: 'assistant', tool_calls: [{
        index: 0, id: 'capped-call', type: 'function', function: { name: 'search_book', arguments: '{"query":"灯"}' },
      }] } }] };
    let requests = 0;
    const model = createChatModel({ provider: 'deepseek', model: 'deepseek-flash', apiKey: 'synthetic',
      fetch: async () => { requests += 1; return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }); },
    });
    (model.langChainModel as { getNumTokens(text: string): Promise<number> }).getNumTokens = async text => Math.ceil(text.length / 4);
    const session = runBookAgent({ model, source: source(), book, question: '请查原文' });
    const events = await collect(session);
    expect(events).toContainEqual(expect.objectContaining({ type: 'failed', code: 'capacity' }));
    expect(events.some(event => event.type === 'toolStarted' || event.type === 'toolFinished')).toBe(false);
    expect(requests).toBe(1);
  });

  it('lets the model decide when to answer after more than the old budget and framework default', async () => {
    const requests: Record<string, unknown>[] = [];
    const toolRounds = 16;
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test',
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push(body);
        const needsEvidence = requests.length <= toolRounds;
        const delta = needsEvidence && body.tools?.length
          ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + requests.length, type: 'function',
            function: { name: 'search_book', arguments: JSON.stringify({ query: requests.length === toolRounds ? '灯' : '没有匹配的线索' }) } }] }
          : { role: 'assistant', content: JSON.stringify({ answer: needsEvidence ? '资料还不够。' : '灯照亮纸上的文字。',
            citations: [{ id: 'E1', quote: '灯照亮纸上的文字' }] }) };
        const chunk = { id: 'chat_' + requests.length, object: 'chat.completion.chunk', created: 1, model: 'test-model',
          choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] };
        return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    (model.langChainModel as { getNumTokens(text: string): Promise<number> }).getNumTokens = async text => Math.ceil(text.length / 4);
    const session = runBookAgent({ model, source: source(), book, question: '为什么会这样？' });
    const events = await collect(session);
    expect(events.filter(event => event.type === 'failed')).toEqual([]);
    expect(events.filter(event => event.type === 'toolFinished')).toHaveLength(toolRounds);
    expect(requests).toHaveLength(toolRounds + 1);
    expect(requests.at(-1)?.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'search_book' }) }));
    expect(await session.result).toMatchObject({
      answer: '灯照亮纸上的文字。',
      citations: [expect.objectContaining({ id: 'E1', quote: '灯照亮纸上的文字' })],
      warnings: [],
    });
  });

  it('uses the official Responses search tool, forwards a bounded budget and streams actual annotations', async () => {
    const requests: { url: string; body: Record<string, unknown> }[] = [];
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test', webSearch: { enabled: true, maxUses: 2 },
      fetch: async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) });
        return new Response(responseSSE(), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const session = runBookAgent({ model, source: source(), book, question: '补充最新资料' });
    const events = await collect(session);
    expect(requests[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect(requests[0]?.body.max_tool_calls).toBe(2);
    expect(requests[0]?.body.store).toBe(false);
    expect(requests[0]?.body.tools).toContainEqual(expect.objectContaining({ type: 'web_search' }));
    const result = await session.result;
    expect(result?.answer).toBe('网页补充说明。');
    expect(result?.webSources).toEqual([{ id: 'W1', url: citation.url, title: citation.title, provider: 'openai' }]);
    expect(events.findIndex(event => event.type === 'webSource')).toBeLessThan(events.findIndex(event => event.type === 'completed'));
    expect(result?.webSearch?.status).toBe('complete');
  });

  it('removes server search after its per-run budget is spent while allowing book tools to continue', async () => {
    const requests: Record<string, unknown>[] = [];
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test', webSearch: { enabled: true, maxUses: 1 },
      fetch: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return new Response(responseSSE(answer, requests.length === 1, requests.length === 1), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const session = runBookAgent({ model, source: source(), book, question: '查书并补充' });
    await collect(session);
    expect((await session.result)?.answer).toBe('网页补充说明。');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0])).toContain('本轮已启用服务商内置联网搜索');
    expect(JSON.stringify(requests[1])).not.toContain('本轮已启用服务商内置联网搜索');
    expect(JSON.stringify(requests[1])).toContain('本步骤不能再发起联网搜索');
    expect(requests[1]?.tools).not.toContainEqual(expect.objectContaining({ type: 'web_search' }));
    expect(requests[1]?.tools).toContainEqual(expect.objectContaining({ name: 'search_book' }));
  });

  it('fails outside SDK callbacks if a provider returns more searches than the requested budget', async () => {
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test', webSearch: { enabled: true, maxUses: 1 },
      fetch: async () => new Response(responseSSE(answer, true, false, ['ws_1', 'ws_2']), { headers: { 'content-type': 'text/event-stream' } }),
    });
    const session = runBookAgent({ model, source: source(), book, question: '联网补充' });
    const events = await collect(session);
    expect(await session.result).toBeNull();
    expect(events).toContainEqual(expect.objectContaining({ type: 'failed', message: '服务商返回的联网搜索次数超过本次预算' }));
    expect(events.some(event => event.type === 'completed')).toBe(false);
    expect(events.filter(event => event.type === 'webSearchStatus').at(-1)).toMatchObject({ status: 'failed' });
  });

  it('continues with book tools after an explicit unsupported search request and keeps networking marked failed', async () => {
    const requests: Record<string, unknown>[] = [];
    const model = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test', webSearch: { enabled: true },
      fetch: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return requests.length === 1
          ? new Response(JSON.stringify({ error: { message: 'web_search is not supported by this model', type: 'invalid_request_error' } }),
            { status: 400, headers: { 'content-type': 'application/json' } })
          : new Response(responseSSE(answer, false), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const session = runBookAgent({ model, source: source(), book, question: '联网补充' });
    const events = await collect(session);
    expect((await session.result)?.answer).toBe('网页补充说明。');
    expect((await session.result)?.webSearch?.status).toBe('failed');
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0])).toContain('本轮已启用服务商内置联网搜索');
    expect(JSON.stringify(requests[1])).not.toContain('本轮已启用服务商内置联网搜索');
    expect(JSON.stringify(requests[1])).toContain('本轮联网搜索不可用或未完成');
    expect(requests[1]?.tools).not.toContainEqual(expect.objectContaining({ type: 'web_search' }));
    expect(requests[1]?.tools).toContainEqual(expect.objectContaining({ name: 'search_book' }));
    expect(events.filter(event => event.type === 'webSearchStatus').at(-1)).toMatchObject({ status: 'failed' });
    expect(events.some(event => event.type === 'failed' || event.type === 'webSource')).toBe(false);
  });

  it('does not retry unrelated bad requests or unsupported search failures after text has already streamed', async () => {
    let requests = 0;
    const invalid = createChatModel({ provider: 'openai', model: 'test-model', apiKey: 'test', webSearch: { enabled: true },
      fetch: async () => {
        requests += 1;
        return new Response(JSON.stringify({ error: { message: 'max_output_tokens must be a positive integer', type: 'invalid_request_error' } }),
          { status: 400, headers: { 'content-type': 'application/json' } });
      },
    });
    const session = runBookAgent({ model: invalid, source: source(), book, question: '联网补充' });
    await collect(session);
    expect(await session.result).toBeNull();
    expect(requests).toBe(1);

    const scripted = createScriptedModel([{ chunks: [{ text: '已输出的部分答案' }] }]);
    const model = scripted.langChainModel as ScriptedChatModel;
    const generate = model._generate.bind(model);
    model._generate = async (...args: Parameters<typeof generate>) => {
      await generate(...args);
      throw Object.assign(new Error('web_search is not supported by this model'), { status: 400 });
    };
    const partial = runBookAgent({ model: { ...scripted, webSearch: resolveWebSearchPolicy('openai', undefined, { enabled: true }) }, source: source(), book, question: '联网补充' });
    const events = await collect(partial);
    expect(await partial.result).toBeNull();
    expect(model.calls).toHaveLength(1);
    expect(events.filter(event => event.type === 'textDelta')).toHaveLength(1);
    expect(events.some(event => event.type === 'completed')).toBe(false);
  });

  it('can fall back to book evidence if the next request rejects search after the model only reasoned and read the book', async () => {
    const scripted = createScriptedModel([
      { chunks: [{ reasoning: '先查书。', toolCalls: [{ id: 'read', name: 'search_book', args: { query: '灯' } }] }] },
      { chunks: [{ text: JSON.stringify({ answer: '灯照亮纸上的文字。', citations: [{ id: 'E1', quote: '灯照亮纸上的文字。' }] }) }] },
    ]);
    const model = scripted.langChainModel as ScriptedChatModel;
    const generate = model._generate.bind(model);
    let calls = 0;
    model._generate = async (...args: Parameters<typeof generate>) => {
      if (++calls === 2) throw Object.assign(new Error('web_search is not supported by this model'), { status: 400 });
      return generate(...args);
    };
    const session = runBookAgent({ model: { ...scripted, webSearch: resolveWebSearchPolicy('openai', undefined, { enabled: true }) },
      source: source(), book, question: '先查书，再联网补充' });
    await collect(session);
    expect(calls).toBe(3);
    expect(await session.result).toMatchObject({ answer: '灯照亮纸上的文字。', citations: [expect.objectContaining({ id: 'E1' })],
      webSearch: { status: 'failed' } });
  });

  it('uses Anthropic server search and preserves actual tool-result and citation sources', async () => {
    const requests: Record<string, unknown>[] = [];
    const model = createChatModel({ provider: 'anthropic', model: 'claude-test', apiKey: 'test', webSearch: { enabled: true, maxUses: 2 },
      fetch: async (_input, init) => { requests.push(JSON.parse(String(init?.body))); return new Response(anthropicSSE(), { headers: { 'content-type': 'text/event-stream' } }); },
    });
    const session = runBookAgent({ model, source: source(), book, question: '查最新资料' });
    await collect(session);
    expect(requests[0]?.tools).toContainEqual(expect.objectContaining({ type: 'web_search_20250305', name: 'web_search', max_uses: 2 }));
    expect((await session.result)?.webSources).toEqual([{ id: 'W1', url: citation.url, title: citation.title, provider: 'anthropic' }]);
  });

  it('continues after a native search-tool failure, retrying only when no answer has been returned', async () => {
    for (const withAnswer of [false, true]) {
      const requests: Record<string, unknown>[] = [];
      const model = createChatModel({ provider: 'anthropic', model: 'claude-test', apiKey: 'test', webSearch: { enabled: true },
        fetch: async (_input, init) => {
          requests.push(JSON.parse(String(init?.body)));
          return new Response(anthropicSSE(requests.length === 1
            ? { searchError: true, withAnswer } : { withSearch: false }), { headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const session = runBookAgent({ model, source: source(), book, question: '查最新资料' });
      const events = await collect(session);
      expect((await session.result)?.answer).toBe('网页补充说明。');
      expect((await session.result)?.webSearch?.status).toBe('failed');
      expect((await session.result)?.webSources).toEqual([]);
      expect(requests).toHaveLength(withAnswer ? 1 : 2);
      if (!withAnswer) {
        expect(JSON.stringify(requests[0])).toContain('本轮已启用服务商内置联网搜索');
        expect(JSON.stringify(requests[1])).not.toContain('本轮已启用服务商内置联网搜索');
        expect(JSON.stringify(requests[1])).toContain('本轮联网搜索不可用或未完成');
        expect(requests[1]?.tools).not.toContainEqual(expect.objectContaining({ name: 'web_search' }));
        expect(requests[1]?.tools).toContainEqual(expect.objectContaining({ name: 'search_book' }));
      }
      expect(events.some(event => event.type === 'failed')).toBe(false);
    }
  });

  it('separates DeepSeek search hits from answer citations when no native annotation arrives', () => {
    const official = { url: 'https://docs.example/search', title: 'API 文档' };
    const unused = { url: 'https://another.example/', title: '其他命中' };
    const unverified = 'https://not-returned.example/';
    const run = (url: string) => {
      const runtime = new ProviderWebSearch(resolveWebSearchPolicy('deepseek', undefined, { enabled: true }, 'deepseek-flash'), () => {});
      runtime.observeMessage({ additional_kwargs: { server_tool_calls: [{ calls: [
        { id: 's', type: 'deepseek_web_search', status: 'completed', sources: [official, unused, official] },
        { id: 'f', type: 'deepseek_web_search', status: 'failed', page: { url: unverified } },
      ] }] } });
      runtime.finish([{ url }]);
      return runtime.allSources;
    };
    expect(run(official.url)).toEqual([{ ...official, id: 'W1', provider: 'deepseek' }]);
    expect(run(unverified)).toEqual([official, unused].map((source, index) =>
      ({ ...source, id: 'W' + (index + 1), provider: 'deepseek', kind: 'search-result' })));
  });

  it('ignores model-written URLs and rejects unsafe provider citation URLs', () => {
    const events: AgentEvent[] = [];
    const runtime = new ProviderWebSearch(resolveWebSearchPolicy('openai', undefined, { enabled: true }), event => events.push(event));
    runtime.observeMessage({ content: 'https://fabricated.example' });
    runtime.observeMessage({ content: [{ type: 'text', text: 'text', annotations: [
      { type: 'url_citation', url: 'javascript:alert(1)' }, { type: 'url_citation', url: 'https://user:pass@example.org' },
    ] }] });
    expect(runtime.allSources).toEqual([]);
    expect(events).toEqual([]);
  });

  it('terminates searching status on cancellation or failure', () => {
    const runtime = new ProviderWebSearch(resolveWebSearchPolicy('openai', undefined, { enabled: true }), () => {});
    runtime.observeMessage({ additional_kwargs: { tool_outputs: [{ type: 'web_search_call', id: 'ws1', status: 'in_progress' }] } });
    expect(runtime.snapshot.status).toBe('searching');
    runtime.failed(new Error('已取消'));
    expect(runtime.snapshot.status).toBe('failed');
  });
});
