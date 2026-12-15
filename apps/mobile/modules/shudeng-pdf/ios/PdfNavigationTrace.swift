import Foundation
#if targetEnvironment(simulator)
import Darwin
import os
#endif

enum PdfNavigationTrace {
  #if targetEnvironment(simulator)
  static let enabled = ProcessInfo.processInfo.environment["SHUDENG_PDF_NAVIGATION_TRACE"] == "1"
  private static let logger = Logger(subsystem: "dev.shudeng.pdf", category: "NavigationTrace")
  private static let lock = NSLock()
  private static var views = 0
  private static var events = 0
  private static let limit = 512
  private static let jsEvents: Set<String> = [
    "js-url", "route-active", "route-transition-start", "route-transition-end",
    "route-mount", "route-unmount", "route-param", "route-location", "exit-flush-start",
    "exit-flush-end", "exit-back", "save-queued", "save-retired", "sql-begin", "sql-done",
    "js-goto", "js-pdf-event"
  ]

  static func recordJS(_ name: String, _ fields: [Int]) {
    guard enabled, jsEvents.contains(name), fields.count <= 8 else { return }
    record(name, fields)
  }

  static func viewNumber() -> Int {
    guard enabled else { return 0 }
    lock.lock()
    defer { lock.unlock() }
    views += 1
    return views
  }

  @discardableResult
  static func record(_ name: String, _ fields: [Int]) -> Int? {
    guard enabled else { return nil }
    lock.lock()
    defer { lock.unlock() }
    guard events <= limit else { return nil }
    events += 1
    let stamp = mach_continuous_time()
    if events > limit {
      logger.notice("PDFNAV n=\(events) t=\(stamp) limit")
      return nil
    }
    let numbers = fields.map(String.init).joined(separator: ",")
    logger.notice("PDFNAV n=\(events) t=\(stamp) name=\(name, privacy: .public) fields=[\(numbers, privacy: .public)]")
    return events
  }
  #else
  static let enabled = false
  static func viewNumber() -> Int { 0 }
  static func recordJS(_ name: String, _ fields: [Int]) {}
  @discardableResult
  static func record(_ name: String, _ fields: [Int]) -> Int? { nil }
  #endif
}
