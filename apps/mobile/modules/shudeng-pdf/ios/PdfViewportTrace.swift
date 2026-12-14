#if targetEnvironment(simulator)
import PDFKit
import UIKit

struct PdfTraceViewportKey {
  let number: Int
  let layout: Int
  let displayBox: PDFDisplayBox
  let sampledAt: Double
}

/// A bounded main-thread observation of PDFKit's model geometry and a chrome-only video marker.
@MainActor
final class PdfViewportTrace: NSObject {
  private weak var view: PDFView?
  private let scope: (PDFDocument) -> (id: String, layout: Int)?
  private let publish: (PdfTraceViewportKey) -> Void
  private var link: CADisplayLink?
  private let attachedAt = PdfScrollTrace.now
  private var startedAt: Double?
  private var lastSample = -Double.infinity
  private var number = 0
  private var markerCode = 0
  private var lastDisplayBox: PDFDisplayBox?
  private var lastScale: CGFloat?
  private weak var markerHost: UIView?
  private let marker = CALayer()
  private let bits = (0..<7).map { _ in CALayer() }

  init(view: PDFView, scope: @escaping (PDFDocument) -> (id: String, layout: Int)?,
       publish: @escaping (PdfTraceViewportKey) -> Void) {
    self.view = view
    self.scope = scope
    self.publish = publish
    super.init()
    let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
    self.link = link
    link.preferredFramesPerSecond = 30
    link.add(to: .main, forMode: .common)
  }

  func stop() {
    link?.invalidate()
    link = nil
    marker.removeFromSuperlayer()
  }

  @objc private func tick(_ link: CADisplayLink) {
    let now = PdfScrollTrace.now
    guard now - attachedAt < 30_000, now - (startedAt ?? now) < 24_000,
          let view, let window = view.window else { stop(); return }
    guard now - lastSample >= 32, let document = view.document, let identity = scope(document) else { return }
    if startedAt == nil { startedAt = now }
    lastSample = now
    number += 1
    let box = view.displayBox
    let viewport = view.convert(view.bounds, to: window)
    let screenViewport = window.convert(viewport, to: window.screen.coordinateSpace)
    let pages = view.visiblePages
    let prefix = "scope=\(identity.id) layout=\(identity.layout) sample=\(number) box=\(box.rawValue)"
    let mappedPages = pages.prefix(8).compactMap { page -> String? in
      guard page.document === document, let ref = page.pageRef else { return nil }
      let bounds = page.bounds(for: box)
      guard !bounds.isEmpty else { return nil }
      let origin = CGPoint(x: bounds.minX, y: bounds.minY)
      let x = CGPoint(x: bounds.maxX, y: bounds.minY)
      let y = CGPoint(x: bounds.minX, y: bounds.maxY)
      func screenPoint(_ point: CGPoint) -> CGPoint {
        let inWindow = view.convert(view.convert(point, from: page), to: window)
        return window.convert(inWindow, to: window.screen.coordinateSpace)
      }
      let p0 = screenPoint(origin)
      let px = screenPoint(x)
      let py = screenPoint(y)
      let boxTransform = page.transform(for: box)
      return "viewportPage \(prefix) pageRef=\(ref.pageNumber) rotation=\(page.rotation) pageBox=\(traceRect(bounds)) screenCorners=\(p0.x),\(p0.y),\(px.x),\(px.y),\(py.x),\(py.y) pdfBoxTransform=\(traceTransform(boxTransform))"
    }
    let scale = view.scaleFactor
    let screenScale = window.screen.scale
    let finished = PdfScrollTrace.now
    let changedDuringSampling = lastDisplayBox != box || lastScale != scale
    lastDisplayBox = box
    lastScale = scale
    let row = "viewport \(prefix) readEndMs=\(finished) displayMs=\(link.timestamp * 1_000) targetMs=\(link.targetTimestamp * 1_000) rect=\(traceRect(viewport)) screenRect=\(traceRect(screenViewport)) scale=\(scale) screenScale=\(screenScale) scaleOrBoxChanged=\(changedDuringSampling) visibleCount=\(pages.count) mappedCount=\(mappedPages.count)"
    guard PdfScrollTrace.shared.viewport(at: now, fields: [row] + mappedPages) else { stop(); return }
    publish(PdfTraceViewportKey(number: number, layout: identity.layout, displayBox: box, sampledAt: now))
    updateMarker(elapsed: now - (startedAt ?? now), view: view, window: window, prefix: prefix)
  }

  private func updateMarker(elapsed: Double, view: PDFView, window: UIWindow, prefix: String) {
    // Distinct 7-bit codes in two short bursts. The toolbar owns the containing layer.
    let code: Int
    if elapsed >= 1_000 && elapsed < 3_000 {
      code = 1 + Int((elapsed - 1_000) * 0.03)
    } else if elapsed >= 20_000 && elapsed < 22_000 {
      code = 65 + Int((elapsed - 20_000) * 0.03)
    } else {
      guard marker.superlayer != nil else { return }
      marker.removeFromSuperlayer()
      markerHost = nil
      return
    }
    guard code != markerCode, let host = view.superview?.superview,
          let toolbar = markerHost ?? findToolbar(in: host), toolbar.window === window,
          toolbar.bounds.width >= 68, toolbar.bounds.height >= 10 else { return }
    markerHost = toolbar
    markerCode = code
    let frame = CGRect(x: toolbar.bounds.midX - 34, y: toolbar.bounds.minY + 1, width: 68, height: 8)
    let before = PdfScrollTrace.now
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    if marker.superlayer !== toolbar.layer {
      marker.backgroundColor = UIColor.magenta.cgColor
      for (index, bit) in bits.enumerated() {
        bit.frame = CGRect(x: 6 + index * 8, y: 1, width: 8, height: 6)
        marker.addSublayer(bit)
      }
      toolbar.layer.addSublayer(marker)
    }
    marker.frame = frame
    for (index, bit) in bits.enumerated() {
      bit.backgroundColor = (code & (1 << index) == 0 ? UIColor.black : UIColor.white).cgColor
    }
    CATransaction.commit()
    let after = PdfScrollTrace.now
    let wall = Date().timeIntervalSince1970 * 1_000
    let wallEnd = PdfScrollTrace.now
    let screenRect = window.convert(toolbar.convert(frame, to: window), to: window.screen.coordinateSpace)
    PdfScrollTrace.shared.timeline("videoMarker \(prefix) code=\(code) beforeMs=\(before) afterMs=\(after) wallMs=\(wall) wallEndMs=\(wallEnd) screenRect=\(traceRect(screenRect))")
  }

  private func findToolbar(in view: UIView) -> UIView? {
    if view.accessibilityIdentifier == "pdf-reader-toolbar" { return view }
    for child in view.subviews {
      if let toolbar = findToolbar(in: child) { return toolbar }
    }
    return nil
  }
}

func traceRect(_ rect: CGRect) -> String {
  rect.isNull || rect.isInfinite ? "unknown" : "\(rect.minX),\(rect.minY),\(rect.width),\(rect.height)"
}

func traceTransform(_ transform: CGAffineTransform) -> String {
  "\(transform.a),\(transform.b),\(transform.c),\(transform.d),\(transform.tx),\(transform.ty)"
}
#endif
