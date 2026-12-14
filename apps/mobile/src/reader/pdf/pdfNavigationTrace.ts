import { requireOptionalNativeModule } from "expo";
import { Linking, Platform } from "react-native";
import { useEffect } from "react";
import { useRootNavigationState } from "expo-router";

type NativeTrace = {
  navigationTraceEnabled(): boolean;
  navigationTraceEvent(event: string, fields: number[]): void;
};

const native = Platform.OS === "ios"
  ? requireOptionalNativeModule<NativeTrace>("ShudengPdf")
  : null;
export const pdfNavigationTraceEnabled = native?.navigationTraceEnabled?.() === true;
const routeNumbers = new Map<string, number>();
let sequence = 0;

export type PdfNavigationTrace = {
  readonly route: number;
  record(event: string, ...fields: number[]): void;
  next(): number;
};

export function pdfTraceRoute(key: string): PdfNavigationTrace | undefined {
  if (!pdfNavigationTraceEnabled || !native) return;
  const sink = native;
  const route = routeNumbers.get(key) ?? routeNumbers.size + 1;
  if (route <= 64) routeNumbers.set(key, route);
  return {
    route,
    next: () => ++sequence,
    record: (event, ...fields) => {
      try {
        sink.navigationTraceEvent(event, [route, ...fields.map(field => Number.isSafeInteger(field) ? field : 0)]);
      } catch { /* Observation cannot interrupt reader actions or saves. */ }
    },
  };
}

export function PdfNavigationTraceObserver() {
  const state = useRootNavigationState();
  useEffect(() => {
    const trace = pdfTraceRoute("system");
    const subscription = Linking.addEventListener("url", ({ url }) => {
      // Recognize only the test ingress shape. Keep the source string out of all logs.
      if (!url.startsWith("shudeng:///reader/")) return;
      let page = 0;
      try {
        const locator = JSON.parse(new URL(url).searchParams.get("locator") ?? "null");
        if (locator?.type === "pdf" && Number.isSafeInteger(locator.page)) page = locator.page;
      } catch { /* a malformed locator is recorded as 0 */ }
      trace?.record("js-url", trace.next(), page);
    });
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    let entry = state?.routes[state.index];
    while (entry?.name === "__root" && entry.state) {
      entry = entry.state.routes[entry.state.index ?? 0] as typeof entry;
    }
    if (entry?.key) pdfTraceRoute(entry.key)?.record("route-active", entry.name === "reader/[id]" ? 1 : 0);
  }, [state]);
  return null;
}
