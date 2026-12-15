import Foundation
#if targetEnvironment(simulator)
import Darwin
import os
#endif

enum PdfNavigationTrace {
  enum LayoutTrial: Int { case off, early, late }

  #if targetEnvironment(simulator)
  static let enabled = ProcessInfo.processInfo.environment["SHUDENG_PDF_NAVIGATION_TRACE"] == "1"
  static let layoutTrial: LayoutTrial = {
    guard enabled else { return .off }
    switch ProcessInfo.processInfo.environment["SHUDENG_PDF_NAVIGATION_LAYOUT_TRIAL"] {
    case "early": return .early
    case "late": return .late
    default: return .off
    }
  }()
  private static let logger = Logger(subsystem: "dev.shudeng.pdf", category: "NavigationTrace")
  private static let lock = NSLock()
  private static var views = 0
  private static var events = 0
  private static var activeRoute = 0
  private static var liveViews: [Int: (Int, Int)] = [:]
  private static let limit = 512
  private static let jsEvents: Set<String> = [
    "js-url", "route-active", "route-transition-start", "route-transition-end",
    "route-mount", "route-unmount", "route-param", "route-location", "exit-flush-start",
    "exit-flush-end", "exit-back", "save-queued", "save-retired", "sql-begin", "sql-done",
    "js-goto", "js-entry", "js-pdf-event"
  ]

  static func recordJS(_ name: String, _ fields: [Int]) {
    guard enabled, jsEvents.contains(name), fields.count <= 8 else { return }
    record(name, fields)
    guard layoutTrial != .off, let route = fields.first else { return }
    if name == "route-active" {
      lock.lock()
      activeRoute = route
      lock.unlock()
    } else if name == "js-pdf-event", fields.count == 7 {
      lock.lock()
      let active = activeRoute
      let current = liveViews[active] ?? (0, 0)
      let handler = liveViews[route] ?? (0, 0)
      lock.unlock()
      record("js-pdf-owner", [route, fields[3], active, current.0, current.1, handler.0, handler.1])
    }
  }

  static func updateView(route: Int, view: Int, generation: Int, live: Bool) {
    guard layoutTrial != .off, route > 0 else { return }
    lock.lock()
    defer { lock.unlock() }
    if live { liveViews[route] = (view, generation) }
    else if liveViews[route]?.0 == view { liveViews.removeValue(forKey: route) }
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
  static let layoutTrial: LayoutTrial = .off
  static func updateView(route: Int, view: Int, generation: Int, live: Bool) {}
  static func viewNumber() -> Int { 0 }
  static func recordJS(_ name: String, _ fields: [Int]) {}
  @discardableResult
  static func record(_ name: String, _ fields: [Int]) -> Int? { nil }
  #endif
}
