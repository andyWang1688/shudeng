import ExpoModulesCore
import Foundation

public final class ShudengDevelopmentSigningModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ShudengDevelopmentSigning")

    Function("getExpiration") { () -> Double? in
      DevelopmentProfile.installedExpiration.map { $0.timeIntervalSince1970 * 1_000 }
    }
  }
}
