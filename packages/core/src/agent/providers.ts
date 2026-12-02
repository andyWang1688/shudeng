/**
 * Provider 适配：OpenAI / Anthropic / DeepSeek。
 *
 * 对外只暴露不透明 `AgentModelHandle`（provider/model 标签 + 内部 LangChain 实例），
 * LangChain 类型不进入 packages/core 的公共 API。
 *
 * DeepSeek：
 * - 请求显式带 `thinking: {type:"enabled"}` + `reasoning_effort`（直接复用官方 OpenAI 兼容接口）。
 * - 响应流里的 `delta.reasoning_content` 会被 @langchain/openai 放进
 *   `AIMessage.additional_kwargs.reasoning_content`（已核对 1.8.0 源码），Agent 层转 reasoningDelta。
 * - 工具循环的下一轮请求必须回传 assistant 的 `reasoning_content`（DeepSeek 官方要求，否则 400），
 *   而 @langchain/openai 的默认消息转换器不会回传该字段（已核对 converters/completions 源码），
 *   所以在 DeepSeek 适配器里通过自定义 fetch 在请求体上补回（纯函数 injectReasoningContent，单测覆盖）。
 */
import { ChatAnthropic } from '@langchain/anthropic';
import { ChatOpenAICompletions, ChatOpenAIResponses } from '@langchain/openai';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { BaseMessage } from '@langchain/core/messages';
import type { ChatGenerationChunk, ChatResult } from '@langchain/core/outputs';
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager';
import { resolveProviderEndpoint } from './provider-endpoint.js';
import { createProviderFetch, type ProviderFetch } from './provider-transport.js';
import { ProviderAsyncCaller } from './provider-retry.js';
import { observeResponseActivity } from './response-activity.js';
import { contentText } from './request-context.js';
import { isDeepSeekWebTool, resolveWebSearchPolicy, type AgentWebSearchConfig, type WebSearchPolicy } from './web-search.js';

export type AgentProvider = 'openai' | 'anthropic' | 'deepseek';

export interface AgentModelConfig {
  provider: AgentProvider;
  model: string;
  apiKey: string;
  /** 自定义 OpenAI 兼容网关地址（DeepSeek 默认 https://api.deepseek.com）。 */
  baseUrl?: string;
  /** Native callers inject expo/fetch; it blocks redirects in the URLSession delegate. */
  fetch?: ProviderFetch;
  temperature?: number;
  maxTokens?: number;
  maxRetries?: number;
  /** DeepSeek 原生思考开关（默认开启；其它 provider 忽略）。 */
  thinking?: boolean;
  reasoningEffort?: 'low' | 'high' | 'max';
  webSearch?: AgentWebSearchConfig;
}

/**
 * 不透明模型句柄：公共 API 只看到 provider/model 标签。
 * `langChainModel` 仅供 agent 模块内部转换为 LangChain BaseChatModel，调用方不要使用。
 */
export interface AgentModelHandle {
  readonly provider: string;
  readonly model: string;
  /** @internal */
  readonly langChainModel: unknown;
  /** @internal Raw response bytes include SSE comments/pings hidden by SDK parsers. */
  readonly subscribeActivity?: (listener: () => void) => () => void;
  /** @internal Read the provider's terminal status from a LangChain message or chunk. */
  readonly streamEnd?: (message: ProviderMessageMetadata) => ProviderStreamEnd | undefined;
  /** @internal Candidate protocol support; each run owns its budget and sources. */
  readonly webSearch?: WebSearchPolicy;
}

type ProviderMessageMetadata = Readonly<{
  response_metadata: Record<string, unknown>;
  additional_kwargs: Record<string, unknown>;
}>;

export type ProviderStreamEnd = 'finished' | 'output-limit' | 'incomplete';

function completionsEnd({ response_metadata }: ProviderMessageMetadata): ProviderStreamEnd | undefined {
  const reason = response_metadata.finish_reason;
  if (reason === 'length') return 'output-limit';
  if (reason === 'content_filter') return 'incomplete';
  if (typeof reason === 'string' && reason.length > 0) return 'finished';
}

function responsesEnd({ response_metadata }: ProviderMessageMetadata): ProviderStreamEnd | undefined {
  if (response_metadata.status === 'completed') return 'finished';
  if (response_metadata.status === 'incomplete') {
    const details = response_metadata.incomplete_details as { reason?: unknown } | null | undefined;
    return details?.reason === 'max_output_tokens' ? 'output-limit' : 'incomplete';
  }
}

function anthropicEnd({ additional_kwargs }: ProviderMessageMetadata): ProviderStreamEnd | undefined {
  const reason = additional_kwargs.stop_reason;
  if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'output-limit';
  if (typeof reason === 'string' && reason.length > 0) return 'finished';
}

class BudgetedOpenAIResponses extends ChatOpenAIResponses {
  override invocationParams(options?: this['ParsedCallOptions']): ReturnType<ChatOpenAIResponses['invocationParams']> {
    const params = super.invocationParams(options);
    const budget = (options as Record<string, unknown> | undefined)?.shudengWebSearchBudget;
    if (typeof budget === 'number' && budget > 0) params.max_tool_calls = Math.floor(budget);
    return params;
  }
}

/** DeepSeek 思考模式的请求参数（纯函数，便于单测与文档对齐）。 */
export function deepSeekThinkingParams(
  thinking: boolean,
  effort: 'low' | 'high' | 'max' = 'high',
): Record<string, unknown> {
  if (!thinking) return {};
  return { thinking: { type: 'enabled' }, reasoning_effort: effort };
}

function reasoningOf(message: BaseMessage): string | undefined {
  if (message.getType() !== 'ai') return undefined;
  const kwargs = message.additional_kwargs as Record<string, unknown>;
  const direct = kwargs.reasoning_content ?? kwargs.reasoning;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const content = message.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const value = block as Record<string, unknown>;
      const type = value.type;
      if ((type === 'thinking' || type === 'reasoning') && typeof value.thinking === 'string') {
        return value.thinking;
      }
    }
  }
  return undefined;
}

/**
 * 把 LangChain 历史里的 assistant reasoning 回填进 OpenAI Chat Completions 请求体的
 * 对应 assistant 消息（按 assistant 出现顺序对齐）。保持 provider 原样，不拼接/截断。
 */
export function injectReasoningContent(
  openAIMessages: ReadonlyArray<Record<string, unknown>>,
  langChainMessages: ReadonlyArray<BaseMessage>,
): Array<Record<string, unknown>> {
  const assistantMessages = langChainMessages.filter(message => message.getType() === 'ai');
  let cursor = 0;
  return openAIMessages.map((message) => {
    const copy = { ...message };
    if (copy.role === 'assistant' && cursor < assistantMessages.length) {
      const assistant = assistantMessages[cursor++]!;
      const value = reasoningOf(assistant);
      if (value && copy.reasoning_content === undefined) copy.reasoning_content = value;
      const serverCalls = assistant.additional_kwargs.server_tool_calls;
      if (Array.isArray(serverCalls)) copy.server_tool_calls = serverCalls;
    }
    return copy;
  });
}

interface DeepSeekReasoningState {
  lastMessages: BaseMessage[];
}

/** DeepSeek expects plain system text and the original assistant reasoning in tool loops. */
async function deepSeekRequestFetch(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  state: DeepSeekReasoningState,
  fetch: ProviderFetch,
): Promise<Response> {
  let nextInit = init;
  if (typeof init?.body === 'string') {
    try {
      const body: unknown = JSON.parse(init.body);
      if (typeof body === 'object' && body !== null) {
        const record = body as Record<string, unknown>;
        if (Array.isArray(record.messages)) {
          const messages = injectReasoningContent(
            record.messages as Array<Record<string, unknown>>,
            state.lastMessages,
          );
          record.messages = messages.map(message =>
            message.role === 'system' && Array.isArray(message.content)
              ? { ...message, content: message.content.map(block => contentText([block])).join('\n\n') }
              : message);
          nextInit = { ...init, body: JSON.stringify(record) };
        }
      }
    } catch {
      // 请求体不可解析时原样透传，不影响主流程。
    }
  }
  return fetch(input, nextInit);
}

class DeepSeekChatOpenAI extends ChatOpenAICompletions {
  readonly #state: DeepSeekReasoningState;

  constructor(fields: ConstructorParameters<typeof ChatOpenAICompletions>[0], state: DeepSeekReasoningState) {
    super(fields);
    this.#state = state;
  }

  protected override _convertChatOpenAIToolToCompletionsTool(
    ...args: Parameters<ChatOpenAICompletions['_convertChatOpenAIToolToCompletionsTool']>
  ): ReturnType<ChatOpenAICompletions['_convertChatOpenAIToolToCompletionsTool']> {
    const [tool] = args;
    // The OpenAI SDK's tool union omits DeepSeek's Chat Completions extension.
    if ('type' in tool && isDeepSeekWebTool(tool.type))
      return tool as ReturnType<ChatOpenAICompletions['_convertChatOpenAIToolToCompletionsTool']>;
    return super._convertChatOpenAIToolToCompletionsTool(...args);
  }

  protected override _convertCompletionsDeltaToBaseMessageChunk(
    ...args: Parameters<ChatOpenAICompletions['_convertCompletionsDeltaToBaseMessageChunk']>
  ) {
    const [delta, response] = args;
    const message = super._convertCompletionsDeltaToBaseMessageChunk(...args);
    const choice = response.choices[0] as { server_tool_event?: { type?: string; call?: { type?: string } } } | undefined;
    const event = choice?.server_tool_event;
    if (event?.type === 'call_started' && isDeepSeekWebTool(event.call?.type))
      message.additional_kwargs.deepseekWebStarted = true;
    if (Array.isArray(delta.server_tool_calls)) message.additional_kwargs.server_tool_calls = delta.server_tool_calls;
    if (Array.isArray(delta.annotations)) message.additional_kwargs.annotations = delta.annotations;
    return message;
  }

  override async _generate(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    this.#state.lastMessages = messages;
    return super._generate(messages, options, runManager);
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this['ParsedCallOptions'],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    this.#state.lastMessages = messages;
    yield* super._streamResponseChunks(messages, options, runManager);
  }
}

function requireApiKey(config: AgentModelConfig): string {
  const key = config.apiKey.trim();
  if (!key) throw new Error('缺少 API Key：请先在 AI 服务里配置密钥');
  return key;
}

/** 按配置创建不透明模型句柄；测试/评测可用 testing.ts 的 ScriptedChatModel 替代。 */
export function createChatModel(config: AgentModelConfig): AgentModelHandle {
  const apiKey = requireApiKey(config);
  const maxTokens = config.maxTokens ?? 8_192;
  const caller = new ProviderAsyncCaller(config.maxRetries === undefined ? {} : { maxRetries: config.maxRetries });
  const webSearch = resolveWebSearchPolicy(config.provider, config.baseUrl, config.webSearch, config.model);
  const provider = webSearch.provider === 'deepseek' ? 'deepseek' : config.provider;
  const address = webSearch.provider === 'openai' ? config.baseUrl?.replace(/\/responses\/?$/, '') : config.baseUrl;
  const textEndpoint = resolveProviderEndpoint(provider, address);
  const endpoint = webSearch.provider === 'openai' ? { ...textEndpoint,
    endpoint: textEndpoint.endpoint.replace(/\/chat\/completions$/, '/responses'),
    sdkEndpoint: textEndpoint.sdkEndpoint.replace(/\/chat\/completions$/, '/responses'),
  } : textEndpoint;
  const nativeFetch = createProviderFetch(endpoint, config.fetch);
  const activity = new Set<() => void>();
  const fetch: ProviderFetch = async (input, init) => {
    const response = await nativeFetch(input, init);
    if (!activity.size || !response.body) return response;
    // Freeze the request's observer set: late bytes from an earlier request must
    // never reset a subsequent run's timer when a model handle is reused.
    const requestActivity = [...activity];
    const notifyActivity = () => { for (const listener of requestActivity) if (activity.has(listener)) listener(); };
    notifyActivity();
    return observeResponseActivity(response, notifyActivity);
  };
  const subscribeActivity = (listener: () => void) => { activity.add(listener); return () => { activity.delete(listener); }; };
  switch (provider) {
    case 'openai': {
      if (webSearch.provider === 'openai') {
        const model = new BudgetedOpenAIResponses({
          apiKey, model: config.model, streaming: true, maxTokens,
          ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
          modelKwargs: { store: false },
          configuration: { baseURL: endpoint.sdkBaseURL, fetch },
        });
        model.caller = caller;
        return { provider: 'openai', model: config.model, langChainModel: model satisfies BaseChatModel, subscribeActivity, webSearch,
          streamEnd: responsesEnd };
      }
      // The native address contract is Chat Completions for every configured model name.
      // The generic ChatOpenAI facade otherwise switches some model names to /responses.
      const model = new ChatOpenAICompletions({
        apiKey,
        model: config.model,
        streaming: true,
        maxTokens,
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
        configuration: { baseURL: endpoint.sdkBaseURL, fetch },
      });
      model.caller = caller;
      return { provider: 'openai', model: config.model, langChainModel: model satisfies BaseChatModel, subscribeActivity, webSearch, streamEnd: completionsEnd };
    }
    case 'anthropic': {
      const model = new ChatAnthropic({
        apiKey,
        model: config.model,
        streaming: true,
        maxTokens,
        ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
        clientOptions: { baseURL: endpoint.sdkBaseURL, fetch },
      });
      model.caller = caller;
      return { provider: 'anthropic', model: config.model, langChainModel: model satisfies BaseChatModel, subscribeActivity, webSearch,
        streamEnd: anthropicEnd };
    }
    case 'deepseek': {
      const thinking = config.thinking ?? true;
      const state: DeepSeekReasoningState = { lastMessages: [] };
      const model = new DeepSeekChatOpenAI(
        {
          apiKey,
          model: config.model,
          streaming: true,
          timeout: 180_000,
          maxTokens: config.maxTokens ?? 16_384,
          modelKwargs: !thinking && webSearch.provider === 'deepseek'
            ? { thinking: { type: 'disabled' } }
            : deepSeekThinkingParams(thinking, config.reasoningEffort ?? 'high'),
          configuration: {
            baseURL: endpoint.sdkBaseURL,
            fetch: (input: RequestInfo | URL, init?: RequestInit) =>
              deepSeekRequestFetch(input, init, state, fetch),
          },
        },
        state,
      );
      model.caller = caller;
      return { provider: 'deepseek', model: config.model, langChainModel: model satisfies BaseChatModel, subscribeActivity, webSearch, streamEnd: completionsEnd };
    }
    default: {
      const exhaustive: never = provider;
      throw new Error(`不支持的 provider: ${String(exhaustive)}`);
    }
  }
}
