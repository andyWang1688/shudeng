import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { providerBoundaryError } from './provider-transport.js';
import { createChatModel, type AgentModelConfig, type ProviderStreamEnd } from './providers.js';
import { contentText } from './request-context.js';
import { ProviderWebSearch, resolveWebSearchPolicy } from './web-search.js';

type SearchCheck = { ok: true } | { ok: false; message: string };
const failure = (message: string): SearchCheck => ({ ok: false, message });
const cancelled = '联网测试已取消。';

function providerFailure(error: unknown, search: ProviderWebSearch): SearchCheck {
  const boundary = providerBoundaryError(error);
  if (boundary) return failure(boundary.message);
  const status = (error as { status?: unknown } | null)?.status;
  const code = (error as { code?: unknown } | null)?.code;
  if (status === 401 || status === 403 || code === 'invalid_api_key') {
    return failure('AI 服务验证失败，请检查 API Key 和访问权限。');
  }
  if (status === 402 || status === 429 || code === 'insufficient_quota') {
    return failure('服务繁忙或额度不足，请检查额度或稍后重试。');
  }
  if (search.isUnsupportedRequest(error)) {
    return failure('当前模型或服务不支持联网搜索，请更换支持联网的模型后重试。');
  }
  if (status === 404 || code === 'model_not_found') {
    return failure('找不到模型或服务地址，请检查设置后重试。');
  }
  if (typeof status === 'number') {
    return failure('AI 服务未能完成联网测试，请检查模型与服务设置或稍后重试。');
  }
  return failure('联网测试连接失败，请检查网络后重试。');
}

export async function checkProviderWebSearch(
  config: Pick<AgentModelConfig, 'provider' | 'baseUrl' | 'model' | 'apiKey' | 'fetch'>,
  signal?: AbortSignal,
): Promise<SearchCheck> {
  if (signal?.aborted) return failure(cancelled);
  if (!config.apiKey.trim()) return failure('请填写 API Key 后重试。');
  const webSearch = { enabled: true, maxUses: 1 };
  const policy = resolveWebSearchPolicy(config.provider, config.baseUrl, webSearch, config.model);
  if (!policy.provider) {
    return failure(policy.state.message === '需使用 deepseek-flash'
      ? '当前模型不支持联网搜索，请改用 deepseek-flash。'
      : '当前服务未确认支持联网搜索，请使用支持联网的服务。');
  }
  const search = new ProviderWebSearch(policy, () => {});
  const controller = new AbortController();
  let stop!: (result: SearchCheck) => void;
  const stopped = new Promise<SearchCheck>(resolve => { stop = resolve; });
  const cancel = () => { stop(failure(cancelled)); controller.abort(); };
  const timer = setTimeout(() => {
    stop(failure('联网测试在 10 秒内未完成，请检查网络或稍后重试。'));
    controller.abort();
  }, 10_000);
  signal?.addEventListener('abort', cancel, { once: true });

  const run = async (): Promise<SearchCheck> => {
    try {
      const handle = createChatModel({ ...config, maxTokens: 64, maxRetries: 0, thinking: false, webSearch });
      const model = handle.langChainModel as BaseChatModel;
      const callOptions = {
        signal: controller.signal,
        shudengWebSearchBudget: webSearch.maxUses,
      };
      if (!model.bindTools) return failure('当前服务未确认支持联网搜索，请使用支持联网的服务。');
      const stream = await model.bindTools(search.tools()).stream('请只回复 OK。', callOptions);
      let end: ProviderStreamEnd | undefined;
      let answer = '';
      for await (const chunk of stream) {
        end = handle.streamEnd?.(chunk) ?? end;
        answer += contentText(chunk.content);
        search.observeMessage(chunk);
      }
      search.finish();
      if (search.snapshot.status === 'failed') {
        return failure('服务商未完成联网搜索，请检查联网权限或稍后重试。');
      }
      if (end === 'finished' && /^ok[.!。！]?$/i.test(answer.trim())) return { ok: true };
      if (!end) return failure('联网测试传输中断，请检查网络后重试。');
      return failure('AI 服务未返回预期的测试回复，请检查模型设置后重试。');
    } catch (error) {
      return providerFailure(error, search);
    }
  };
  try {
    return await Promise.race([stopped, run()]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
