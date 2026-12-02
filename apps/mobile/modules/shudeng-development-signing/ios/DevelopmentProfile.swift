import Foundation

enum DevelopmentProfile {
  static let installedExpiration: Date? = {
    guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
          let data = try? Data(contentsOf: url) else { return nil }
    return expiration(in: data)
  }()

  // Apple's provisioning profile is a CMS SignedData envelope. Read its plist
  // payload for display only. iOS is responsible for validating the signature.
  static func expiration(in data: Data) -> Date? {
    var contents = DERReader(data)
    guard var envelope = contents.read(0x30), contents.isEmpty,
          envelope.read(0x06)?.bytes.elementsEqual([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 7, 2]) == true,
          var wrapper = envelope.read(0xa0), envelope.isEmpty,
          var signedData = wrapper.read(0x30), wrapper.isEmpty,
          signedData.read(0x02) != nil,
          signedData.read(0x31) != nil,
          var payload = signedData.read(0x30),
          payload.read(0x06)?.bytes.elementsEqual([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 1, 7, 1]) == true,
          var explicitContent = payload.read(0xa0), payload.isEmpty,
          let octets = explicitContent.read(0x04), explicitContent.isEmpty,
          let profile = (try? PropertyListSerialization.propertyList(from: octets.bytes, format: nil)) as? [String: Any],
          let entitlements = profile["Entitlements"] as? [String: Any],
          entitlements["get-task-allow"] as? Bool == true else { return nil }
    return profile["ExpirationDate"] as? Date
  }
}

private struct DERReader {
  private(set) var bytes: Data
  var isEmpty: Bool { bytes.isEmpty }

  init(_ bytes: Data) { self.bytes = bytes }

  mutating func read(_ tag: UInt8) -> DERReader? {
    guard bytes.first == tag, let lengthByte = bytes.dropFirst().first else { return nil }
    var value = bytes.dropFirst(2)
    var length = Int(lengthByte)
    if lengthByte >= 0x80 {
      let count = Int(lengthByte & 0x7f)
      guard (1...4).contains(count), value.count >= count else { return nil }
      length = value.prefix(count).reduce(0) { ($0 << 8) | Int($1) }
      value = value.dropFirst(count)
    }
    guard length <= value.count else { return nil }
    bytes = value.dropFirst(length)
    return DERReader(value.prefix(length))
  }
}
