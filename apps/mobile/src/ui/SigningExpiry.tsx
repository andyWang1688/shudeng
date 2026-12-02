import { useEffect, useState } from "react";
import { AppState, StyleSheet, Text } from "react-native";
import { getSigningExpiration } from "../platform/developmentSigning";
import { spacing, usePalette } from "./theme";

const warningWindow = 48 * 60 * 60 * 1000;
const maxTimeout = 2_147_483_647;

export function SigningExpiryNotice() {
  const [expiry] = useState(getSigningExpiration);
  const [now, setNow] = useState(Date.now);
  const palette = usePalette();

  useEffect(() => {
    if (expiry === null) return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") setNow(Date.now());
    });
    return () => subscription.remove();
  }, [expiry]);

  useEffect(() => {
    if (expiry === null || now >= expiry) return;
    const warningStart = expiry - warningWindow;
    const next = now < warningStart ? warningStart : expiry;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - now, maxTimeout));
    return () => clearTimeout(timer);
  }, [expiry, now]);

  if (expiry === null || now >= expiry || expiry - now > warningWindow) return null;

  return (
    <Text style={[styles.notice, { color: palette.lampInk }]}>
      开发签名将在 48 小时内到期
    </Text>
  );
}

const styles = StyleSheet.create({
  notice: { paddingVertical: spacing.xs, fontSize: 13, lineHeight: 20 },
});
