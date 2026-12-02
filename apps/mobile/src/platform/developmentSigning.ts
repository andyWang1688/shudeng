import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

const native = Platform.OS === "ios"
  ? requireOptionalNativeModule<{ getExpiration(): number | null }>("ShudengDevelopmentSigning")
  : null;

export function getSigningExpiration(): number | null {
  return native?.getExpiration() ?? null;
}
