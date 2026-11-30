import { Alert, Linking, Pressable, Text, View } from "react-native";
import { ExternalLinkIcon } from "lucide-react-native";
import { Icon } from "@/components/ui/icon";
import type { WebSource } from "@shudeng/core";
import type { ChatTurn } from "./types";

function webSourceURL(source: WebSource): URL | undefined {
  try {
    const url = new URL(source.url);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url;
  } catch { /* Invalid saved URLs remain inspectable. */ }
}

export function openWebSource(source: WebSource) {
  const target = webSourceURL(source);
  if (!target) {
    Alert.alert("无法打开来源", "这条来源没有有效的网页链接。");
    return;
  }
  void Linking.openURL(target.toString()).catch(() => {
    Alert.alert("无法打开来源", "请检查网络后重试。");
  });
}

/** Native Elements has no sources component; book-specific links use its tokens. */
export function AssistantWebSources({
  turn,
  placed,
}: {
  readonly turn: ChatTurn;
  readonly placed?: ReadonlySet<number>;
}) {
  const sources = turn.webSources?.filter((_, index) => !placed?.has(index)) ?? [];
  const search = turn.webSearchStatus;
  let notice: string | undefined;
  if (turn.status === "done" && search?.status === "failed") {
    notice = search.message?.trim() || "本次联网搜索未完成。";
  } else if (turn.status === "done" && search?.status === "complete" && !turn.webSources?.some(webSourceURL)) {
    notice = search.message?.trim();
  }
  if (!sources.length && !notice) return null;
  return (
    <View testID={`question-web-sources-${turn.id}`} className="mt-2 gap-1">
      {notice ? (
        <Text testID={`question-web-notice-${turn.id}`} accessibilityLiveRegion="polite" className="text-muted-foreground text-xs leading-5">
          {notice}
        </Text>
      ) : null}
      {sources.length ? (
        <Text className="text-muted-foreground mb-1 text-xs font-medium">
          {sources.every(source => source.kind === "search-result") ? "搜索到的网页" : "网页来源"}
        </Text>
      ) : null}
      {sources.map((source) => {
        const target = webSourceURL(source);
        return (
          <Pressable
            key={source.id}
            accessibilityRole="link"
            accessibilityLabel={`打开网页来源：${source.title || source.url}`}
            onPress={() => openWebSource(source)}
            className="active:bg-muted min-h-11 flex-row items-center gap-2 rounded-lg py-2"
          >
            <Icon
              as={ExternalLinkIcon}
              className="text-muted-foreground size-3.5"
            />
            <View className="flex-1">
              <Text
                numberOfLines={2}
                className="text-foreground text-[13px] leading-5"
              >
                {source.title || source.url}
              </Text>
              <Text numberOfLines={1} className="text-muted-foreground text-xs">
                {target?.hostname.replace(/^www\./, "") ?? "链接不可用"}
              </Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}
