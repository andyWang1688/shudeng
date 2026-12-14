#if targetEnvironment(simulator)
import Foundation
import OSLog
import QuartzCore

/// A process-local trace for a short simulator reproduction. Log I/O stays off reader threads.
final class PdfScrollTrace {
  static let enabled = ProcessInfo.processInfo.environment["SHUDENG_PDF_SCROLL_TRACE"] == "1"
  static let shared = PdfScrollTrace()
  static var now: Double { CACurrentMediaTime() * 1_000 }

  private let started = PdfScrollTrace.now
  private let lock = NSLock()
  private let timer: DispatchSourceTimer
  private let logger = Logger(subsystem: "dev.shudeng.pdf", category: "scroll-trace")
  private var rows: [String] = []
  private var timelineCount = 0
  private var drawCount = 0
  private var viewportCount = 0
  private var droppedTimeline = 0
  private var droppedDraw = 0
  private var droppedViewport = 0
  private var reportedExpiry = false

  private init() {
    let queue = DispatchQueue(label: "dev.shudeng.pdf.scroll-trace", qos: .utility)
    timer = DispatchSource.makeTimerSource(queue: queue)
    rows.append("t=\(started) traceStart pid=\(ProcessInfo.processInfo.processIdentifier) timelineLimit=2048 drawLimit=768 viewportLimit=750 timeoutMs=120000")
    timer.schedule(deadline: .now() + 0.5, repeating: .milliseconds(500))
    timer.setEventHandler { [weak self] in self?.flush() }
    timer.resume()
  }

  @discardableResult
  func timeline(_ fields: @autoclosure () -> String) -> Bool {
    let time = Self.now
    lock.lock()
    defer { lock.unlock() }
    guard isActive(at: time) else { return false }
    guard timelineCount < 2_048 else { droppedTimeline += 1; return false }
    timelineCount += 1
    rows.append("t=\(time) \(fields())")
    return true
  }

  func reserveDraw() -> Int? {
    let time = Self.now
    lock.lock()
    defer { lock.unlock() }
    guard isActive(at: time) else { return nil }
    guard drawCount < 768 else { droppedDraw += 1; return nil }
    drawCount += 1
    return drawCount
  }

  func draw(_ fields: String) {
    let time = Self.now
    lock.lock()
    rows.append("t=\(time) \(fields)")
    lock.unlock()
  }

  // Append the snapshot and all of its page rows together. Publish its ID to draw
  // callbacks only if the recording budget accepted the full snapshot.
  func viewport(at time: Double, fields: [String]) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    guard isActive(at: time) else { return false }
    guard viewportCount < 750 else { droppedViewport += 1; return false }
    viewportCount += 1
    rows.append(contentsOf: fields.map { "t=\(time) \($0)" })
    return true
  }

  // Called under lock. After expiry, the remainder of the process is outside the sample.
  private func isActive(at time: Double) -> Bool {
    guard time - started > 120_000 else { return true }
    if !reportedExpiry {
      reportedExpiry = true
      rows.append("t=\(time) traceExpired afterMs=120000")
    }
    return false
  }

  private func flush() {
    lock.lock()
    let batch = rows
    let timeline = droppedTimeline
    let drawing = droppedDraw
    let viewport = droppedViewport
    rows.removeAll(keepingCapacity: true)
    droppedTimeline = 0
    droppedDraw = 0
    droppedViewport = 0
    lock.unlock()
    for row in batch { logger.notice("\(row, privacy: .public)") }
    if timeline > 0 || drawing > 0 || viewport > 0 {
      logger.notice("traceDropped t=\(Self.now, privacy: .public) timeline=\(timeline, privacy: .public) drawCallbacks=\(drawing, privacy: .public) viewportSamples=\(viewport, privacy: .public)")
    }
  }
}
#endif
