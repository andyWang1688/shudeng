import ExpoModulesCore
import PDFKit
import UIKit

/// All extraction uses a single background queue. The viewer owns a separate document so
/// indexing and searching never mutate the PDFKit document currently displayed on screen.
public final class ShudengPdfModule: Module {
  private let files = LocalPdfFiles()
  private let queue = DispatchQueue(label: "dev.shudeng.pdf.extraction", qos: .userInitiated)
  private let searchControl = PdfSearchControl()
  private let inspectionControl = PdfInspectionControl()

  public func definition() -> ModuleDefinition {
    Name("ShudengPdf")

    // Explicit Promise rejection preserves the PDF code; a thrown Exception is
    // otherwise wrapped by Expo as ERR_FUNCTION_CALL before reaching TypeScript.
    AsyncFunction("inspectPdf") { (uri: String, requestID: String?, promise: Promise) in
      let cancellation = requestID.flatMap { self.inspectionControl.request($0) }
      defer { if let requestID { self.inspectionControl.finish(requestID) } }
      do {
        if requestID != nil && cancellation == nil { throw PdfInspectionCancelledException() }
        promise.resolve(try self.files.inspect(uri, cancellation: cancellation))
      }
      catch { promise.reject(error) }
    }.runOnQueue(queue)

    // Register before enqueueing work, so even cancellation before queue entry
    // belongs to this request. Neither function waits on the extraction queue.
    Function("beginPdfInspection") { () -> String in self.inspectionControl.begin() }
    Function("cancelPdfInspection") { (requestID: String) in self.inspectionControl.cancel(requestID) }

    AsyncFunction("readPdfPageText") { (uri: String, page: Int) -> String in
      let document = try self.files.open(uri)
      guard page > 0, page <= document.pageCount else {
        throw pdfError("PDF 页码超出范围")
      }
      return document.page(at: page - 1)?.string ?? ""
    }.runOnQueue(queue)

    AsyncFunction("releasePdf") { (uri: String) in
      self.files.release(uri)
    }.runOnQueue(queue)

    AsyncFunction("renderPdfThumbnail") { (uri: String, destinationURI: String) -> String in
      try self.files.renderThumbnail(uri, destinationURI: destinationURI)
    }.runOnQueue(queue)

    Function("getLegacyHighlightColor") { () -> String? in
      UserDefaults.standard.string(forKey: "reader-highlight-color")
    }

    Function("cancelPdfSearch") { () -> Int in self.searchControl.cancel() }

    // PDFKit/NSString owns matching and selection coordinates. TS supplies the
    // original-text bounds and owns snippet policy; no index or business state here.
    AsyncFunction("searchPdfPage") { (uri: String, query: String, token: Int, pageNumber: Int, bounds: [Int]) -> [String: Any] in
      let cancelled: [String: Any] = ["pageCount": 0, "cancelled": true, "matches": []]
      guard self.searchControl.isCurrent(token) else { return cancelled }
      let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
      let document = try self.files.open(uri)
      guard document.pageCount > 0 else { return ["pageCount": 0, "cancelled": false, "matches": []] }
      guard pageNumber > 0, pageNumber <= document.pageCount, let page = document.page(at: pageNumber - 1) else {
        throw pdfError("PDF 页码超出范围")
      }
      let source = (page.string ?? "") as NSString
      guard bounds.count.isMultiple(of: 2) else { throw pdfError("PDF 搜索范围无效") }
      var ranges: [NSRange] = []
      if bounds.isEmpty { ranges = [NSRange(location: 0, length: source.length)] }
      else {
        var previousEnd = 0
        for index in stride(from: 0, to: bounds.count, by: 2) {
          let start = bounds[index], length = bounds[index + 1]
          guard start >= previousEnd, length > 0, start <= source.length, length <= source.length - start else {
            throw pdfError("PDF 搜索范围无效")
          }
          ranges.append(NSRange(location: start, length: length))
          previousEnd = start + length
        }
      }
      var matches: [[String: Any]] = []
      for range in ranges where !text.isEmpty {
        var remaining = range
        while remaining.length > 0 {
          guard self.searchControl.isCurrent(token) else { return cancelled }
          let range = source.range(of: text, options: [.caseInsensitive, .diacriticInsensitive], range: remaining)
          if range.location == NSNotFound || range.length == 0 { break }
          let selection = bounds.isEmpty ? nil : page.selection(for: range)
          matches.append(["offset": range.location, "length": range.length,
                          "rects": selection.map { normalizedRects($0, page: page) } ?? []])
          if bounds.isEmpty { break } // Presence probe; exact bounded pass returns every occurrence.
          let next = NSMaxRange(range)
          remaining = NSRange(location: next, length: NSMaxRange(remaining) - next)
        }
      }
      return ["pageCount": document.pageCount, "cancelled": false, "matches": matches]
    }.runOnQueue(queue)

    View(ShudengPdfView.self) {
      Events("onPdfEvent")
      Prop("uri") { (view, uri: String) in view.open(uri) }
      Prop("page", 1) { (view, page: Int) in view.setPage(page) }
      Prop("mode", "auto") { (view, mode: String) in view.setMode(mode) }
      Prop("dark", false) { (view, dark: Bool) in view.setDark(dark) }
      Prop("annotations", "[]") { (view, json: String) in view.setAnnotations(json) }
      Prop("command", "") { (view, json: String) in view.handleCommand(json) }
    }

    View(ShudengPdfSheetConfigurationView.self) {
      Prop("dark", false) { (view, dark: Bool) in view.setDark(dark) }
      Prop("grabber", false) { (view, grabber: Bool) in view.setGrabber(grabber) }
    }

    View(ShudengPdfChromeView.self) {
      Events("onChromeAction")
      Prop("title", "") { (view, value: String) in view.setTitle(value) }
      Prop("pagePosition", [1, 0]) { (view, value: [Int]) in
        if value.count == 2 { view.setPage(value[0], total: value[1]) }
      }
      Prop("bookmarked", false) { (view, value: Bool) in view.setBookmarked(value) }
      Prop("hasScannedPages", false) { (view, value: Bool) in view.setHasScannedPages(value) }
      Prop("referenceMode", false) { (view, value: Bool) in view.setReferenceMode(value) }
      Prop("dark", false) { (view, value: Bool) in view.setDark(value) }
      Prop("chromeVisible", true) { (view, value: Bool) in view.setChromeVisible(value) }
    }

    View(ShudengPdfPanelView.self) {
      Events("onPanelAction")
      Prop("state", "") { (view, value: String) in view.setState(value) }
      Prop("dark", false) { (view, value: Bool) in view.setDark(value) }
    }
  }
}

/// The synchronous cancellation signal must not wait behind a queued full-document search.
private final class PdfSearchControl {
  private let lock = NSLock()
  private var generation = 0

  func cancel() -> Int {
    lock.lock()
    defer { lock.unlock() }
    generation += 1
    return generation
  }

  func isCurrent(_ token: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return generation == token
  }
}

/// A token only guards cancellation and the tiny final cache publication;
/// PDFKit work never runs while its lock is held.
private final class PdfInspectionCancellation {
  private let lock = NSLock()
  private var cancelled = false
  private var completed = false

  var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  func cancel() {
    lock.lock()
    defer { lock.unlock() }
    if !completed { cancelled = true }
  }

  func check() throws {
    if isCancelled { throw PdfInspectionCancelledException() }
  }

  func complete<T>(_ publish: () -> T) throws -> T {
    lock.lock()
    defer { lock.unlock() }
    guard !cancelled else { throw PdfInspectionCancelledException() }
    let result = publish()
    completed = true
    return result
  }
}

private final class PdfInspectionControl {
  private let lock = NSLock()
  private var requests: [String: PdfInspectionCancellation] = [:]

  func begin() -> String {
    lock.lock()
    defer { lock.unlock() }
    let requestID = UUID().uuidString
    requests[requestID] = PdfInspectionCancellation()
    return requestID
  }

  func request(_ requestID: String) -> PdfInspectionCancellation? {
    lock.lock()
    defer { lock.unlock() }
    return requests[requestID]
  }

  func cancel(_ requestID: String) {
    lock.lock()
    defer { lock.unlock() }
    requests.removeValue(forKey: requestID)?.cancel()
  }

  func finish(_ requestID: String) {
    lock.lock()
    defer { lock.unlock() }
    requests.removeValue(forKey: requestID)
  }
}

private final class PdfInspectionCancelledException: Exception {
  override var code: String { "ERR_SHUDENG_PDF_INSPECTION_CANCELLED" }
  override var reason: String { "PDF 检查已取消" }
}

private final class PdfPasswordRequiredException: Exception {
  override var code: String { "ERR_SHUDENG_PDF_PASSWORD_REQUIRED" }
  override var reason: String { "此 PDF 已加密，请先解锁后再导入" }
}

private final class PdfInvalidDocumentException: Exception {
  override var code: String { "ERR_SHUDENG_PDF_INVALID_DOCUMENT" }
  override var reason: String { "PDF 已损坏或无法读取" }
}

private func pdfError(_ message: String) -> NSError {
  NSError(domain: "ShudengPdf", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

private func localPdfURL(_ uri: String) throws -> URL {
  guard let url = URL(string: uri), url.isFileURL,
        FileManager.default.fileExists(atPath: url.path) else {
    throw pdfError("PDF 文件不存在或无法读取")
  }
  return url
}

private final class LocalPdfFiles {
  private var cachedURI: String?
  private var cachedDocument: PDFDocument?
  private var inspection: [String: Any]?

  func open(_ uri: String) throws -> PDFDocument {
    if cachedURI == uri, let document = cachedDocument { return document }
    let url = try localPdfURL(uri)
    guard let document = PDFDocument(url: url) else { throw PdfInvalidDocumentException() }
    guard !document.isLocked else { throw PdfPasswordRequiredException() }
    guard document.pageCount > 0 else { throw PdfInvalidDocumentException() }
    cachedURI = uri
    cachedDocument = document
    inspection = nil
    return document
  }

  func inspect(_ uri: String, cancellation: PdfInspectionCancellation? = nil) throws -> [String: Any] {
    try cancellation?.check()
    let document = try open(uri)
    try cancellation?.check()
    if let inspection {
      if let cancellation { return try cancellation.complete { inspection } }
      return inspection
    }
    var textPageCount = 0
    var noTextPages: [Int] = []
    for index in 0..<document.pageCount {
      try cancellation?.check()
      autoreleasepool {
        if let text = document.page(at: index)?.string,
           !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { textPageCount += 1 }
        else { noTextPages.append(index) }
      }
      try cancellation?.check()
    }
    var blankPageCount = 0
    // Match the original reader's bounded sampling: a whole scan skips rendering;
    // mixed documents inspect at most 40 no-text pages, prioritising the last ten.
    if textPageCount > 0 {
      var sampled = Set(noTextPages.suffix(10))
      if noTextPages.count <= 40 { sampled = Set(noTextPages) }
      else {
        let remaining = noTextPages.count - 10
        let step = max(1, remaining / 30)
        for cursor in stride(from: 0, to: remaining, by: step).prefix(30) { sampled.insert(noTextPages[cursor]) }
      }
      for index in sampled {
        try cancellation?.check()
        autoreleasepool {
          if let page = document.page(at: index), !pdfPageHasInk(page) { blankPageCount += 1 }
        }
        try cancellation?.check()
      }
    }
    try cancellation?.check()
    let outline = outlineItems(document, shouldContinue: { cancellation?.isCancelled != true })
    try cancellation?.check()
    let attributes = document.documentAttributes ?? [:]
    let result: [String: Any] = [
      "pageCount": document.pageCount,
      "title": (attributes[PDFDocumentAttribute.titleAttribute] as? String) as Any? ?? NSNull(),
      "author": (attributes[PDFDocumentAttribute.authorAttribute] as? String) as Any? ?? NSNull(),
      "textPageCount": textPageCount,
      "blankPageCount": blankPageCount,
      "outline": outline
    ]
    if let cancellation { return try cancellation.complete { inspection = result; return result } }
    inspection = result
    return result
  }

  func release(_ uri: String) {
    guard cachedURI == uri else { return }
    cachedURI = nil
    cachedDocument = nil
    inspection = nil
  }

  func renderThumbnail(_ uri: String, destinationURI: String) throws -> String {
    let source = try localPdfURL(uri)
    guard let destination = URL(string: destinationURI), destination.isFileURL,
          destination.pathExtension.lowercased() == "png",
          destination.standardizedFileURL != source.standardizedFileURL else {
      throw pdfError("PDF 封面保存位置无效")
    }
    // Use a short-lived document: shelf thumbnails must not retain a full book in the cache.
    guard let document = PDFDocument(url: source), !document.isLocked,
          let page = document.page(at: 0) else {
      throw pdfError("无法生成 PDF 封面")
    }
    return try autoreleasepool {
      let thumbnail = page.thumbnail(of: CGSize(width: 400, height: 600), for: .cropBox)
      guard thumbnail.size.width > 0, thumbnail.size.height > 0 else {
        throw pdfError("无法生成 PDF 封面")
      }
      let ratio = min(400 / thumbnail.size.width, 600 / thumbnail.size.height, 1)
      let size = CGSize(width: max(1, floor(thumbnail.size.width * ratio)),
                        height: max(1, floor(thumbnail.size.height * ratio)))
      let format = UIGraphicsImageRendererFormat()
      format.scale = 1
      format.opaque = true
      let image = UIGraphicsImageRenderer(size: size, format: format).image { context in
        UIColor.white.setFill()
        context.fill(CGRect(origin: .zero, size: size))
        thumbnail.draw(in: CGRect(origin: .zero, size: size))
      }
      guard let data = image.pngData() else { throw pdfError("无法生成 PDF 封面") }
      try FileManager.default.createDirectory(at: destination.deletingLastPathComponent(),
                                              withIntermediateDirectories: true)
      // Foundation writes beside the destination and renames only after the PNG is complete.
      try data.write(to: destination, options: .atomic)
      return destination.absoluteString
    }
  }
}

private func pdfPageHasInk(_ page: PDFPage) -> Bool {
  let thumbnail = page.thumbnail(of: CGSize(width: 32, height: 44), for: .cropBox)
  guard let image = thumbnail.cgImage, image.width > 0, image.height > 0 else { return true }
  let width = image.width, height = image.height
  var pixels = [UInt8](repeating: 0, count: width * height * 4)
  guard let context = CGContext(data: &pixels, width: width, height: height, bitsPerComponent: 8,
                                bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return true }
  context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
  for index in stride(from: 0, to: pixels.count, by: 4) where pixels[index + 3] > 16 {
    if pixels[index] < 245 || pixels[index + 1] < 245 || pixels[index + 2] < 245 { return true }
  }
  return false
}

/// RN's nontransparent pageSheet Modal supplies the UIKit presenter. This invisible view
/// configures its system detent instead of approximating sheet geometry in JavaScript.
public final class ShudengPdfSheetConfigurationView: ExpoView {
  private var dark = false
  private var grabber = false
  private weak var configuredController: UIViewController?
  private var configuredDark: Bool?
  private var configuredGrabber: Bool?

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    configureSheet()
    if window != nil { DispatchQueue.main.async { [weak self] in self?.configureSheet() } }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    configureSheet()
  }

  func setDark(_ value: Bool) { dark = value; configureSheet() }
  func setGrabber(_ value: Bool) { grabber = value; configureSheet() }

  private func configureSheet() {
    guard window != nil else { return }
    var responder: UIResponder? = next
    while let current = responder {
      if let controller = current as? UIViewController {
        guard configuredController !== controller || configuredDark != dark || configuredGrabber != grabber else { return }
        guard let sheet = controller.sheetPresentationController else { return }
        controller.overrideUserInterfaceStyle = dark ? .dark : .light
        sheet.detents = [.large()]
        sheet.prefersGrabberVisible = grabber
        sheet.preferredCornerRadius = 22
        configuredController = controller
        configuredDark = dark
        configuredGrabber = grabber
        return
      }
      responder = current.next
    }
  }
}

private func outlineItems(_ document: PDFDocument, shouldContinue: () -> Bool = { true }) -> [[String: Any]] {
  guard shouldContinue() else { return [] }
  guard let root = document.outlineRoot else { return [] }
  var result: [[String: Any]] = []
  func append(_ node: PDFOutline, depth: Int) {
    guard shouldContinue(), depth < 32, result.count < 2000 else { return }
    if let page = node.destination?.page {
      let index = document.index(for: page)
      if index != NSNotFound {
        result.append(["title": node.label ?? "第 \(index + 1) 页", "page": index + 1, "depth": depth])
      }
    }
    for index in 0..<node.numberOfChildren {
      guard shouldContinue() else { return }
      if let child = node.child(at: index) { append(child, depth: depth + 1) }
    }
  }
  for index in 0..<root.numberOfChildren {
    guard shouldContinue() else { return result }
    if let child = root.child(at: index) { append(child, depth: 0) }
  }
  return result
}

/// Coordinates intentionally use the PDF crop box, with the PDF bottom-left origin.
/// This is the same normalized geometry stored by the original iOS application.
private func normalizedRects(_ selection: PDFSelection, page: PDFPage) -> [[String: Double]] {
  normalizedRects(selection.selectionsByLine(), page: page)
}

private func normalizedRects(_ lines: [PDFSelection], page: PDFPage) -> [[String: Double]] {
  let bounds = page.bounds(for: .cropBox)
  guard bounds.width > 0, bounds.height > 0 else { return [] }
  return lines.compactMap { line in
    let rect = line.bounds(for: page).intersection(bounds)
    guard !rect.isNull, rect.width > 0, rect.height > 0 else { return nil }
    return ["x": Double((rect.minX - bounds.minX) / bounds.width),
            "y": Double((rect.minY - bounds.minY) / bounds.height),
            "width": Double(rect.width / bounds.width),
            "height": Double(rect.height / bounds.height)]
  }
}

private struct PdfRect: Decodable {
  let x: Double
  let y: Double
  let width: Double
  let height: Double

  func inPage(_ bounds: CGRect) -> CGRect? {
    guard x.isFinite, y.isFinite, width.isFinite, height.isFinite, width > 0, height > 0 else { return nil }
    let rect = CGRect(x: bounds.minX + x * bounds.width, y: bounds.minY + y * bounds.height,
                      width: width * bounds.width, height: height * bounds.height).intersection(bounds)
    return rect.isNull || rect.isEmpty ? nil : rect
  }
}

private struct PdfMarkPage: Decodable {
  let page: Int
  let rects: [PdfRect]
}

private struct PdfMark: Decodable {
  let id: String
  let kind: String
  let color: String?
  let body: String?
  let page: Int
  let rects: [PdfRect]
  let additionalPages: [PdfMarkPage]?

  var pages: [PdfMarkPage] {
    [PdfMarkPage(page: page, rects: rects)] + (additionalPages ?? [])
  }

  func rects(on page: Int) -> [PdfRect] {
    page == self.page ? rects : additionalPages?.first(where: { $0.page == page })?.rects ?? []
  }
}

private struct PdfCommand: Decodable {
  let type: String
  let page: Int?
  let rects: [PdfRect]?
  let operationId: String?
  let citation: Bool?
  let quote: String?
}

/// Match on a single page. Only whitespace may vary from the verified quote.
private func uniquePdfQuoteRange(_ quote: String, in text: String) -> NSRange? {
  let terms = quote.split(whereSeparator: \.isWhitespace)
  guard !terms.isEmpty, quote.utf16.count <= 2_000 else { return nil }
  let pattern = terms.map { NSRegularExpression.escapedPattern(for: String($0)) }.joined(separator: #"\s+"#)
  guard let matcher = try? NSRegularExpression(pattern: pattern) else { return nil }
  let bounds = NSRange(text.startIndex..<text.endIndex, in: text)
  guard let match = matcher.firstMatch(in: text, range: bounds)?.range else { return nil }
  // Search one code unit after the start to reject overlapping occurrences too.
  let next = match.location + 1
  let remaining = NSRange(location: next, length: NSMaxRange(bounds) - next)
  return matcher.firstMatch(in: text, range: remaining) == nil ? match : nil
}

private final class ImmersivePdfView: PDFView {
#if targetEnvironment(simulator)
  private let rasterCache = PdfContinuousRasterCache()
  private var rasterTimer: Timer?
  private let cachedDrawing = UserDefaults.standard.bool(forKey: "ShudengPDFCachedDrawing")
  private let fitDiagnostics = UserDefaults.standard.bool(forKey: "ShudengPDFFitDiagnostics")
    ? PdfFitDiagnostics() : nil
  private let viewportTrace = UserDefaults.standard.bool(forKey: "ShudengPDFViewportTrace")
  private var lastViewport: String?

  func configureRasterCache(continuous: Bool) {
    rasterTimer?.invalidate()
    rasterTimer = nil
    lastViewport = nil
    fitDiagnostics?.reset(session: rasterCache.session)
    rasterCache.close()
    guard continuous, let document, let url = document.documentURL else { return }
    if cachedDrawing { rasterCache.open(document, url: url) }
    if cachedDrawing && rasterCache.phaseEnabled { fitDiagnostics?.enablePhaseTrace(session: rasterCache.session) }
    guard cachedDrawing || viewportTrace || fitDiagnostics != nil else { return }
    let timer = Timer(timeInterval: 0.10, repeats: true) { [weak self] _ in
      self?.prepareVisibleRasters()
    }
    rasterTimer = timer
    RunLoop.main.add(timer, forMode: .common)
  }

  func prepareVisibleRasters(direction: Int = 0) {
    guard rasterTimer != nil, let document, let currentPage, let window else { return }
    let centerPoint = CGPoint(x: bounds.midX, y: bounds.midY)
    let centerPage = page(for: centerPoint, nearest: true) ?? currentPage
    let center = document.index(for: centerPage)
    guard center < document.pageCount else { return }
    let scale = scaleFactor * window.screen.scale
    guard scale.isFinite, scale > 0, scale < 256 else { return }
    let fitViewport = fitDiagnostics?.update(view: self, window: window, document: document,
                                             page: centerPage, index: center) ?? false
    rasterCache.prepare(center: center, pageCount: document.pageCount, scale: scale,
                        directionHint: direction, fitViewport: fitViewport)
    if viewportTrace {
      let pages = visiblePages.map { String(document.index(for: $0) + 1) }.joined(separator: ",")
      let anchorY = convert(centerPoint, to: centerPage).y
      let sample = String(format: "center=%d visible=%@ anchorY=%.1f scale=%.4f", center + 1, pages, anchorY, scaleFactor)
      if sample != lastViewport {
        lastViewport = sample
        NSLog("ShudengPDF viewport %@", sample)
      }
    }
  }

  override func draw(_ page: PDFPage, to context: CGContext) {
    let phasePage = cachedDrawing && rasterCache.phaseEnabled
      && page.pageRef?.pageNumber == PdfFitDiagnostics.pageIndex + 1
    let callback = phasePage ? fitDiagnostics?.beginPhaseDraw(session: rasterCache.session) : nil
    if let callback {
      rasterCache.tracePhase(callback, "enter", details: "arrival=\(callback.arrival)")
    }
    let fitSample = !phasePage || callback != nil
      ? fitDiagnostics?.sample(page: page, context: context, callback: callback) : nil
    if cachedDrawing, let document = page.document, let ref = page.pageRef {
      let crop = page.bounds(for: .cropBox)
      if page.rotation == 0, crop.origin == .zero, page.annotations.isEmpty {
        if rasterCache.draw(document: document, index: ref.pageNumber - 1, crop: crop,
                            in: context, fitSample: fitSample, callback: callback) { return }
      } else if callback != nil {
        rasterCache.tracePhase(callback, "borrow=pageIneligible",
                               details: "rotation=\(page.rotation) cropOrigin=\(crop.origin) annotated=\(!page.annotations.isEmpty)")
      }
    } else {
      rasterCache.tracePhase(callback, "borrow=noDocumentOrPageRef")
    }
    let nativeSampleState = fitSample.map { _ in
      (cachedDrawing ? rasterCache.diagnosticGeneration : "unavailable", context.interpolationQuality)
    }
    super.draw(page, to: context)
    rasterCache.tracePhase(callback, "draw branch=native")
    if let fitSample, let (generation, hint) = nativeSampleState {
      fitSample.log(mode: cachedDrawing ? "B" : "A", branch: "native", generation: generation,
                    job: "unavailable", contextHint: hint,
                    appliedHint: nil, source: "density=unavailable size=unavailable")
    }
  }

  deinit { rasterTimer?.invalidate() }
#endif
  override var safeAreaInsets: UIEdgeInsets { .zero }
  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool { false }
}

#if targetEnvironment(simulator)
private final class PdfFitDiagnostics {
  static let pageIndex = 69
  // The fit scale and source ROI of the retained SE 3 screenshots.
  static let scaleStep = 21
  private static let roiPixels = CGRect(x: 220, y: 225, width: 310, height: 835)
  private let lock = NSLock()
  private let traceID = UUID().uuidString
  private var viewport: Viewport?
  private var windowStart: CFTimeInterval = 0
  private var sampleCount = 0
  private var sampleID: UInt64 = 0
  private var viewportStatus = "unset"
  private var phaseTrace = false
  private var phaseDrawCount: UInt64 = 0
  private static let phaseDrawLimit: UInt64 = 64

  struct Callback {
    let id: String
    let session: String
    let arrival: CFTimeInterval

    func log(_ event: String, _ details: String = "") {
      NSLog("ShudengPDF phaseDraw cb=%@ session=%@ t=%f page=70 %@ %@",
            id, session, CACurrentMediaTime(), event, details)
    }
  }

  private struct Viewport {
    let document: ObjectIdentifier
    let roi: CGRect
    let metadata: String
  }

  struct Sample {
    let id: String
    let time: CFTimeInterval
    let viewport: String
    let transform: String
    let crop: String
    let clip: String

    func log(mode: String, branch: String, generation: String, job: String,
             contextHint: CGInterpolationQuality, appliedHint: CGInterpolationQuality?, source: String) {
      let prefix = "ShudengPDF fit sample=\(id) time=\(time) page=70 mode=\(mode) branch=\(branch) job=\(job) generation=\(generation)"
      let hint = appliedHint.map { String($0.rawValue) } ?? "unavailable"
      NSLog("%@ sampling contextHint=%d appliedHint=%@ kernel=unknown %@", prefix, contextHint.rawValue, hint, source)
      NSLog("%@ viewport %@", prefix, viewport)
      NSLog("%@ matrix %@", prefix, transform)
      NSLog("%@ crop %@", prefix, crop)
      NSLog("%@ clip %@", prefix, clip)
    }
  }

  func reset(session: String) {
    lock.lock()
    let wasTracing = phaseTrace
    let count = phaseDrawCount
    viewport = nil
    viewportStatus = "unset"
    phaseTrace = false
    lock.unlock()
    if wasTracing { logTraceState("disabled", count: count, session: session) }
  }

  func enablePhaseTrace(session: String) {
    lock.lock()
    phaseTrace = true
    let count = phaseDrawCount
    lock.unlock()
    logTraceState("enabled", count: count, session: session)
  }

  private func logTraceState(_ state: String, count: UInt64, session: String) {
    let kept = min(count, Self.phaseDrawLimit)
    NSLog("ShudengPDF phaseDraw view=%@ session=%@ t=%f page=70 trace=%@ seen=%@ dropped=%@ limit=%@",
          traceID, session, CACurrentMediaTime(), state, String(count), String(count - kept), String(Self.phaseDrawLimit))
  }

  func beginPhaseDraw(session: String) -> Callback? {
    let arrival = CACurrentMediaTime()
    lock.lock()
    guard phaseTrace else {
      lock.unlock()
      return nil
    }
    phaseDrawCount += 1
    let sequence = phaseDrawCount
    lock.unlock()
    let limit = Self.phaseDrawLimit
    if sequence <= limit { return Callback(id: "\(traceID)/p\(sequence)", session: session, arrival: arrival) }
    let dropped = sequence - limit
    // Report the first lost callback and then cumulative powers of two, including if no later draw is retained.
    if (dropped & (dropped - 1)) == 0 {
      Callback(id: "\(traceID)/p\(sequence)", session: session, arrival: arrival)
        .log("traceDropped", "first=\(limit + 1) through=\(sequence) totalAtLeast=\(dropped) arrival=\(arrival)")
    }
    return nil
  }

  func update(view: PDFView, window: UIWindow, document: PDFDocument, page: PDFPage, index: Int) -> Bool {
    let center = CGPoint(x: view.bounds.midX, y: view.bounds.midY)
    let anchor = view.convert(center, to: page)
    let screen = window.screen
    let scale = screen.scale
    let size = screen.coordinateSpace.bounds.size
    var next: Viewport?
    let viewportStatus: String
    if index != Self.pageIndex {
      viewportStatus = "centerPage"
    } else if !(abs(view.scaleFactor - 0.6303) <= 0.006) {
      viewportStatus = "scale"
    } else if !(abs(anchor.y - 420.4) <= 5) || !(abs(anchor.x - page.bounds(for: .cropBox).midX) <= 5) {
      viewportStatus = "anchor"
    } else if !(abs(size.width * scale - 750) < 1) || !(abs(size.height * scale - 1334) < 1) {
      viewportStatus = "screen"
    } else {
      viewportStatus = "fit"
      let transform = CGAffineTransform(scaleX: 1 / scale, y: 1 / scale)
      let windowROI = screen.coordinateSpace.convert(Self.roiPixels.applying(transform), to: window)
      let pageROI = view.convert(view.convert(windowROI, from: window), to: page)
      let visible = view.visiblePages.map { document.index(for: $0) + 1 }
      let metadata = "viewScale=\(view.scaleFactor) anchor=\(anchor) visible=\(visible) "
        + "screenScale=\(scale) nativeScale=\(screen.nativeScale) viewContentScale=\(view.contentScaleFactor) "
        + "nativeBounds=\(screen.nativeBounds) displayBox=\(view.displayBox.rawValue) "
        + "displayBounds=\(page.bounds(for: view.displayBox)) roiPDF=\(pageROI)"
      next = Viewport(document: ObjectIdentifier(document), roi: pageROI, metadata: metadata)
    }
    lock.lock()
    viewport = next
    self.viewportStatus = viewportStatus
    lock.unlock()
    return next != nil
  }

  func sample(page: PDFPage, context: CGContext, callback: Callback?) -> Sample? {
    guard page.pageRef?.pageNumber == Self.pageIndex + 1, let document = page.document else {
      callback?.log("sample=pageOrDocument")
      return nil
    }
    let time = CACurrentMediaTime()
    let clip = context.boundingBoxOfClipPath
    lock.lock()
    guard let viewport else {
      let status = viewportStatus
      lock.unlock()
      callback?.log("sample=viewport", "reason=\(status)")
      return nil
    }
    guard viewport.document == ObjectIdentifier(document) else {
      lock.unlock()
      callback?.log("sample=documentMismatch")
      return nil
    }
    guard clip.intersects(viewport.roi) else {
      lock.unlock()
      callback?.log("sample=clipOutsideROI", "clip=\(clip)")
      return nil
    }
    if time - windowStart >= 1 {
      windowStart = time
      sampleCount = 0
    }
    guard sampleCount < 8 else {
      lock.unlock()
      callback?.log("sample=rateLimit")
      return nil
    }
    sampleCount += 1
    sampleID &+= 1
    let id = callback?.id ?? "\(traceID)/\(sampleID)"
    lock.unlock()
    callback?.log("sample=kept")

    let device = context.userSpaceToDeviceSpaceTransform
    let crop = page.bounds(for: .cropBox)
    let deviceScale = CGSize(width: hypot(device.a, device.b), height: hypot(device.c, device.d))
    let transform = "ctm=\(context.ctm) userToDevice=\(device) devicePxPerPDFPt=\(deviceScale)"
    return Sample(id: id, time: time, viewport: viewport.metadata, transform: transform,
                  crop: "pdf=\(crop) device=\(Self.corners(crop, device))",
                  clip: "pdf=\(clip) device=\(Self.corners(clip, device))")
  }

  private static func corners(_ rect: CGRect, _ transform: CGAffineTransform) -> String {
    let points = [CGPoint(x: rect.minX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.minY),
                  CGPoint(x: rect.minX, y: rect.maxY), CGPoint(x: rect.maxX, y: rect.maxY)]
    return points.map { point in
      let p = point.applying(transform)
      return "\(p)/phase(\(p.x - floor(p.x)),\(p.y - floor(p.y)))"
    }.joined(separator: ",")
  }
}

/// Normalized to a device-pixel origin so integer tile translations share one raster.
private struct PdfDevicePixelAlignment: Equatable {
  let crop: CGRect
  let axes: CGSize
  let phase: CGPoint
  let pixels: CGRect

  init?(crop: CGRect, transform: CGAffineTransform) {
    guard transform.b == 0, transform.c == 0,
          [transform.a, transform.d, transform.tx, transform.ty].allSatisfy({ $0.isFinite }),
          abs(transform.a) >= 0.125, abs(transform.d) >= 0.125 else { return nil }
    self.crop = crop
    axes = CGSize(width: transform.a, height: transform.d)
    let phase = CGPoint(x: transform.tx - floor(transform.tx), y: transform.ty - floor(transform.ty))
    self.phase = phase
    pixels = crop.applying(CGAffineTransform(a: transform.a, b: 0, c: 0, d: transform.d,
                                            tx: phase.x, ty: phase.y)).integral
    guard pixels.width > 0, pixels.width <= 2400, pixels.height > 0, pixels.height <= 3400 else { return nil }
  }

  private var normalizedTransform: CGAffineTransform {
    CGAffineTransform(a: axes.width, b: 0, c: 0, d: axes.height, tx: phase.x, ty: phase.y)
  }

  // The bitmap is drawn with PDF's axis directions. PDFKit's destination CTM supplies the flip.
  var sourceTransform: CGAffineTransform {
    CGAffineTransform(a: abs(axes.width), b: 0, c: 0, d: abs(axes.height),
                      tx: axes.width > 0 ? phase.x - pixels.minX : pixels.maxX - phase.x,
                      ty: axes.height > 0 ? phase.y - pixels.minY : pixels.maxY - phase.y)
  }

  var destination: CGRect { pixels.applying(normalizedTransform.inverted()) }
}

/// Only supplies page pixels to PDFKit. Its scroll view, selection and navigation remain in use.
private final class PdfContinuousRasterCache {
  // Share the queue and live pixel budget across reader views, including views being replaced.
  private static let queue = DispatchQueue(label: "dev.shudeng.pdf.continuous-raster", qos: .userInitiated)
  private static let budget = PdfRasterPixelBudget()

  private struct Job {
    let id: Int
    let generation: Int
    let index: Int
  }

  private struct PhaseRequest {
    let id: Int
    let alignment: PdfDevicePixelAlignment
    let callback: PdfFitDiagnostics.Callback?
  }

  private struct Raster {
    let job: Job
    let image: CGImage
  }

  // The cached image needs headroom over the device transform for fractional tile sampling.
  private static let sampling: CGFloat = 1.5
  private let fitDiagnostics = UserDefaults.standard.bool(forKey: "ShudengPDFFitDiagnostics")
  private let fitDensity = UserDefaults.standard.string(forKey: "ShudengPDFFitDensity")
  private let fitInterpolation = UserDefaults.standard.string(forKey: "ShudengPDFFitInterpolation")
  private let fitPhase = UserDefaults.standard.bool(forKey: "ShudengPDFFitPixelPhase")
  var phaseEnabled: Bool {
    fitDiagnostics && fitPhase && fitDensity != "device" && fitInterpolation != "none" && fitInterpolation != "inherit"
  }
  private let lock = NSLock()
  private let trace = UserDefaults.standard.bool(forKey: "ShudengPDFRasterTrace")
  let session = UUID().uuidString
  private var owner: ObjectIdentifier?
  private var url: URL?
  private var generation = 0
  private var nextJobID = 0
  private var scaleStep = 0
  private var fitComparison = false
  private var phaseScale: CGFloat?
  private var phaseRequest: PhaseRequest?
  private var phaseAttempted = false
  private var phaseRaster: Raster?
  private var center: Int?
  private var direction = 0
  private var wanted: [Int] = []
  private var images: [Int: Raster] = [:]
  private var attempted = Set<Int>()
  private var reported = Set<Int>()
  private var running: Job?

  func open(_ document: PDFDocument, url: URL) {
    lock.lock()
    owner = ObjectIdentifier(document)
    self.url = url
    lock.unlock()
    NSLog("ShudengPDF cached drawing enabled session=%@", session)
  }

  func close() {
    lock.lock()
    defer { lock.unlock() }
    guard owner != nil else { return }
    invalidate("document")
    owner = nil
    url = nil
    center = nil
    direction = 0
    scaleStep = 0
    fitComparison = false
    phaseScale = nil
    wanted.removeAll()
    images.removeAll()
    attempted.removeAll()
  }

  func prepare(center: Int, pageCount: Int, scale: CGFloat, directionHint: Int = 0, fitViewport: Bool = false) {
    let step = Int((scale * 16).rounded(.up))
    lock.lock()
    defer { lock.unlock() }
    guard owner != nil else { return }
    let compareFit = fitDiagnostics && fitViewport && step == PdfFitDiagnostics.scaleStep
      && (fitDensity == "device" || fitInterpolation == "none" || fitInterpolation == "inherit")
    let changedFit = compareFit != fitComparison
    let comparePhase = phaseEnabled && fitViewport && step == PdfFitDiagnostics.scaleStep
    let nextPhaseScale: CGFloat? = comparePhase ? scale : nil
    let changedPhase = nextPhaseScale != phaseScale
    let movement = self.center.map { center == $0 ? 0 : (center > $0 ? 1 : -1) } ?? 0
    let nextDirection = directionHint != 0 ? directionHint : (movement == 0 ? direction : movement)
    if scaleStep != step || self.center != center || direction != nextDirection || changedFit || changedPhase {
      let zoomed = scaleStep != step
      invalidate(zoomed ? "scale" : (changedFit || changedPhase ? "fitViewport" : (direction != nextDirection ? "direction" : "range")))
      fitComparison = compareFit
      phaseScale = nextPhaseScale
      scaleStep = step
      self.center = center
      direction = nextDirection
      let forward = nextDirection == 0 ? 1 : nextDirection
      wanted = ([center] + (1...6).flatMap { [center + $0 * forward, center - $0 * forward] })
        .filter { $0 >= 0 && $0 < pageCount }
      if zoomed { images.removeAll() }
      if changedFit && fitDensity == "device" { images.removeValue(forKey: PdfFitDiagnostics.pageIndex) }
      images = images.filter { wanted.contains($0.key) }
      attempted = Set(images.keys)
    }
    startLocked()
  }

  private func invalidate(_ reason: String) {
    generation += 1
    logPhaseLocked(phaseRequest?.callback, "phase=invalidate", details: "reason=\(reason)")
    reported.removeAll()
    phaseRequest = nil
    phaseRaster = nil
    phaseAttempted = false
    if let running {
      log("cancel job=\(running.id) generation=\(running.generation) current=\(generation) reason=\(reason)")
    }
  }

  var diagnosticGeneration: String {
    lock.lock()
    defer { lock.unlock() }
    return "\(generation)"
  }

  private func isFitComparison(_ index: Int) -> Bool {
    fitComparison && index == PdfFitDiagnostics.pageIndex
  }

  private func sampling(for index: Int) -> CGFloat {
    isFitComparison(index) && fitDensity == "device" ? 1 : Self.sampling
  }

  func tracePhase(_ callback: PdfFitDiagnostics.Callback?, _ event: String, details: String = "") {
    guard let callback else { return }
    lock.lock()
    logPhaseLocked(callback, event, details: details)
    lock.unlock()
  }

  private func logPhaseLocked(_ callback: PdfFitDiagnostics.Callback?, _ event: String,
                              details: @autoclosure () -> String = "") {
    guard let callback else { return }
    let request = phaseRequest.map { String($0.id) } ?? "none"
    callback.log(event, "gen=\(generation) req=\(request) \(details())")
  }

  func draw(document: PDFDocument, index: Int, crop: CGRect, in context: CGContext,
            fitSample: PdfFitDiagnostics.Sample?, callback: PdfFitDiagnostics.Callback?) -> Bool {
    let transform = context.userSpaceToDeviceSpaceTransform
    let xScale = hypot(transform.a, transform.b)
    let yScale = hypot(transform.c, transform.d)
    lock.lock()
    defer { lock.unlock() }
    if phaseEnabled && index == PdfFitDiagnostics.pageIndex {
      guard let phaseScale, owner == ObjectIdentifier(document) else {
        logPhaseLocked(callback, "borrow=contextIneligible",
                       details: "hasScale=\(phaseScale != nil) ownerMatch=\(owner == ObjectIdentifier(document))")
        return false
      }
      return drawPhaseLocked(crop: crop, transform: transform, scale: phaseScale, context: context,
                             sample: fitSample, callback: callback)
    }
    let sampling = sampling(for: index)
    // Serialize borrowing and submission with invalidation. PDFKit can keep its own tiles.
    guard owner == ObjectIdentifier(document), let raster = images[index],
          xScale.isFinite, yScale.isFinite, xScale > 0, yScale > 0,
          // Leave PDFKit's unusual, downsampled or higher-resolution drawing paths alone.
          abs(transform.b) < 0.001, abs(transform.c) < 0.001,
          abs(xScale - yScale) < 0.01, xScale >= CGFloat(scaleStep - 2) / 16,
          CGFloat(raster.image.width) >= crop.width * xScale * sampling - 1,
          CGFloat(raster.image.height) >= crop.height * yScale * sampling - 1 else { return false }
    let originalInterpolation = context.interpolationQuality
    var interpolation = CGInterpolationQuality.medium
    if isFitComparison(index) {
      switch fitInterpolation {
      case "none": interpolation = .none
      case "inherit": interpolation = originalInterpolation
      default: break
      }
    }
    context.saveGState()
    context.interpolationQuality = interpolation
    context.draw(raster.image, in: crop)
    context.restoreGState()
    if let fitSample {
      let image = raster.image
      let density = CGSize(width: CGFloat(image.width) / crop.width, height: CGFloat(image.height) / crop.height)
      let source = "built=\(raster.job.generation) sampling=\(sampling) "
        + "size=\(image.width)x\(image.height) stride=\(image.bytesPerRow) density=\(density) "
        + "shouldInterpolate=\(image.shouldInterpolate) colorSpace=\(String(describing: image.colorSpace?.name))"
      fitSample.log(mode: "B", branch: "cache", generation: "\(generation)", job: "\(raster.job.id)",
                    contextHint: originalInterpolation, appliedHint: interpolation, source: source)
    }
    if trace, reported.insert(index).inserted {
      let size = "width=\(raster.image.width) height=\(raster.image.height)"
      let matrix = "ctm=\(transform.a),\(transform.d),\(transform.tx),\(transform.ty)"
      log("draw job=\(raster.job.id) built=\(raster.job.generation) generation=\(generation) page=\(index + 1) \(size) \(matrix)")
    }
    return true
  }

  private func drawPhaseLocked(crop: CGRect, transform: CGAffineTransform, scale: CGFloat, context: CGContext,
                               sample: PdfFitDiagnostics.Sample?, callback: PdfFitDiagnostics.Callback?) -> Bool {
    logPhaseLocked(callback, "targetMatrix",
                   details: "a=\(transform.a) b=\(transform.b) c=\(transform.c) d=\(transform.d)")
    logPhaseLocked(callback, "targetOrigin", details: "x=\(transform.tx) y=\(transform.ty) expected=\(scale)")
    guard abs(abs(transform.a) - scale) < 0.01, abs(abs(transform.d) - scale) < 0.01,
          let alignment = PdfDevicePixelAlignment(crop: crop, transform: transform) else {
      logPhaseLocked(callback, "borrow=matrixUnsupported")
      phaseRequest = nil
      phaseRaster = nil
      phaseAttempted = false
      return false
    }
    if phaseRequest?.alignment != alignment {
      if let callback, let previous = phaseRequest?.alignment {
        logPhaseLocked(callback, "keyMismatch",
                       details: "crop=\(previous.crop != alignment.crop) axes=\(previous.axes != alignment.axes) "
                         + "phase=\(previous.phase != alignment.phase) box=\(previous.pixels != alignment.pixels)")
      }
      nextJobID += 1
      phaseRequest = PhaseRequest(id: nextJobID, alignment: alignment, callback: callback)
      phaseRaster = nil
      phaseAttempted = false
      let origin = CGPoint(x: floor(transform.tx), y: floor(transform.ty))
      let deviceBox = alignment.pixels.offsetBy(dx: origin.x, dy: origin.y)
      logPhaseLocked(callback, "phase=request", details: "box=\(deviceBox) phase=\(alignment.phase)")
      startLocked()
    }
    guard let raster = phaseRaster else {
      logPhaseLocked(callback, "borrow=noRaster")
      return false
    }
    logPhaseLocked(callback, "borrow=matched", details: "job=\(raster.job.id) built=\(raster.job.generation)")
    let hint = context.interpolationQuality
    context.saveGState()
    // Intersect with the existing tile clip. Draw the rounded bounds back without squeezing them into crop.
    context.clip(to: crop)
    context.interpolationQuality = .medium
    context.draw(raster.image, in: alignment.destination)
    context.restoreGState()
    logPhaseLocked(callback, "phase=hit draw branch=phaseCache", details: "job=\(raster.job.id) dst=\(alignment.destination)")
    logPhaseLocked(callback, "source",
                   details: "size=\(raster.image.width)x\(raster.image.height) stride=\(raster.image.bytesPerRow) hint=medium")
    logPhaseLocked(callback, "sourceGeometry", details: "phase=\(alignment.phase) transform=\(alignment.sourceTransform)")
    if let sample {
      let image = raster.image
      let density = CGSize(width: abs(alignment.axes.width), height: abs(alignment.axes.height))
      sample.log(mode: "B", branch: "phaseCache", generation: "\(generation)", job: "\(raster.job.id)",
                 contextHint: hint, appliedHint: .medium,
                 source: "size=\(image.width)x\(image.height) stride=\(image.bytesPerRow) density=\(density) dst=\(alignment.destination)")
    }
    return true
  }

  private func startLocked() {
    guard running == nil, let url else { return }
    let phase = phaseAttempted ? nil : phaseRequest
    let job: Job
    if let phase {
      phaseAttempted = true
      job = Job(id: phase.id, generation: generation, index: PdfFitDiagnostics.pageIndex)
    } else {
      guard let index = wanted.first(where: { !attempted.contains($0) }) else { return }
      nextJobID += 1
      job = Job(id: nextJobID, generation: generation, index: index)
      attempted.insert(index)
    }
    let resolution = CGFloat(scaleStep) / 16 * sampling(for: job.index)
    running = job
    log("request job=\(job.id) generation=\(job.generation) page=\(job.index + 1) resolution=\(resolution)")
    Self.queue.async { [weak self] in
      guard let self else { return }
      autoreleasepool { self.renderAndFinish(job, url: url, resolution: resolution, phase: phase) }
      // Release a rejected result and its provider before admitting the next worker.
      self.lock.lock()
      self.running = nil
      self.startLocked()
      self.lock.unlock()
    }
  }

  private func isCurrent(_ job: Job, phase: PhaseRequest?) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return generation == job.generation && (phase == nil || phaseRequest?.id == job.id)
  }

  private func renderAndFinish(_ job: Job, url: URL, resolution: CGFloat, phase: PhaseRequest?) {
    let (image, reason) = render(job, url: url, resolution: resolution, phase: phase)
    lock.lock()
    defer { lock.unlock() }
    log("complete job=\(job.id) generation=\(job.generation) page=\(job.index + 1) raster=\(image != nil)")
    if let phase {
      guard generation == job.generation, phaseRequest?.id == job.id, let image else {
        let failure = generation == job.generation && phaseRequest?.id == job.id ? reason : "stale"
        logPhaseLocked(phase.callback, "phase=reject", details: "job=\(job.id) built=\(job.generation) reason=\(failure)")
        return
      }
      phaseRaster = Raster(job: job, image: image)
      logPhaseLocked(phase.callback, "phase=accept", details: "job=\(job.id) built=\(job.generation)")
      return
    }
    guard generation == job.generation, let image else {
      let result = generation == job.generation ? reason : "generation"
      log("reject job=\(job.id) generation=\(job.generation) current=\(generation) reason=\(result)")
      return
    }
    images[job.index] = Raster(job: job, image: image)
    log("commit job=\(job.id) generation=\(generation) page=\(job.index + 1)")
  }

  private func render(_ job: Job, url: URL, resolution: CGFloat, phase: PhaseRequest?) -> (CGImage?, String) {
    guard isCurrent(job, phase: phase) else { return (nil, "generation") }
    guard let document = PDFDocument(url: url), let page = document.page(at: job.index),
          page.rotation == 0, page.annotations.isEmpty else { return (nil, "page") }
    let crop = page.bounds(for: .cropBox)
    if let phase, crop != phase.alignment.crop { return (nil, "crop") }
    let dimensions = phase?.alignment.pixels.size
      ?? CGSize(width: ceil(crop.width * resolution), height: ceil(crop.height * resolution))
    guard crop.origin == .zero, dimensions.width > 0, dimensions.height > 0,
          dimensions.width <= 2400, dimensions.height <= 3400 else { return (nil, "dimensions") }
    let width = Int(dimensions.width), height = Int(dimensions.height)
    let stride = ((width * 4 + 63) / 64) * 64
    guard isCurrent(job, phase: phase) else { return (nil, "generation") }
    let space = CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue)
    guard let provider = Self.budget.provider(bytes: stride * height, trace: trace, fill: { data in
      // The image provider adopts this storage after the bitmap context has been destroyed.
      // Avoid making a CGContext snapshot, which can allocate another copy of the pixels.
      guard let context = CGContext(data: data, width: width, height: height, bitsPerComponent: 8,
                                    bytesPerRow: stride, space: space, bitmapInfo: info.rawValue) else { return false }
      context.setFillColor(gray: 1, alpha: 1)
      context.fill(CGRect(origin: .zero, size: dimensions))
      if let phase {
        context.concatenate(phase.alignment.sourceTransform)
        context.clip(to: crop)
      } else {
        context.scaleBy(x: dimensions.width / crop.width, y: dimensions.height / crop.height)
      }
      page.draw(with: .cropBox, to: context)
      return true
    }) else { return (nil, "allocation") }
    return (CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
                    bytesPerRow: stride, space: space, bitmapInfo: info, provider: provider,
                    decode: nil, shouldInterpolate: true, intent: .defaultIntent), "image")
  }

  private func log(_ message: @autoclosure () -> String) {
    if trace { NSLog("ShudengPDF raster session=%@ %@", session, message()) }
  }
}

private final class PdfRasterPixelBudget {
  // Own pixel buffers only. Core Graphics decoding, PDFKit tiles and process RSS are separate.
  private let limit = 40 * 1024 * 1024
  private let lock = NSLock()
  private var used = 0
  private var peak = 0

  func provider(bytes: Int, trace: Bool, fill: (UnsafeMutableRawPointer) -> Bool) -> CGDataProvider? {
    lock.lock()
    guard bytes <= limit - used else {
      lock.unlock()
      return nil
    }
    used += bytes
    peak = max(peak, used)
    if trace { NSLog("ShudengPDF raster bytes reserved=%d live=%d peak=%d", bytes, used, peak) }
    lock.unlock()

    var buffer: UnsafeMutableRawPointer?
    guard posix_memalign(&buffer, 64, bytes) == 0, let buffer else {
      release(bytes)
      return nil
    }
    let owner = Unmanaged.passRetained(self)
    if fill(buffer), let provider = CGDataProvider(dataInfo: owner.toOpaque(),
                                                    data: buffer, size: bytes, releaseData: { info, data, size in
      free(UnsafeMutableRawPointer(mutating: data))
      Unmanaged<PdfRasterPixelBudget>.fromOpaque(info!).takeRetainedValue().release(size)
    }) {
      return provider
    }
    owner.release()
    free(buffer)
    release(bytes)
    return nil
  }

  private func release(_ bytes: Int) {
    lock.lock()
    used -= bytes
    lock.unlock()
  }
}
#endif

/// PDFKit owns selection geometry and handles; this view only presents platform actions.
private final class PdfSelectionMenu: UIView {
  private let bubble = UIView()

  init(onAction: @escaping (String) -> Void) {
    super.init(frame: .zero)
    accessibilityIdentifier = "pdf-selection-menu"
    backgroundColor = .clear
    bubble.backgroundColor = PdfAppearance.color(0xFFFFFF, 0x2A2723)
    bubble.layer.cornerRadius = 12
    bubble.layer.cornerCurve = .continuous
    bubble.layer.borderWidth = 1
    bubble.layer.shadowColor = UIColor.black.cgColor
    bubble.layer.shadowOpacity = 0.16
    bubble.layer.shadowRadius = 10
    bubble.layer.shadowOffset = CGSize(width: 0, height: 5)
    let items: [(String, String, UIColor)] = [
      ("高亮", "highlight", PdfAppearance.ink), ("写笔记", "note", PdfAppearance.ink),
      ("问 AI", "ask", PdfAppearance.lampInk), ("取消", "cancel", PdfAppearance.ink2)
    ]
    let buttons = items.map { title, action, color in
      let button = UIButton(type: .system)
      var configuration = UIButton.Configuration.plain()
      configuration.title = title
      configuration.baseForegroundColor = color
      configuration.contentInsets = .zero
      configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
        var result = incoming
        result.font = PdfAppearance.sans(13, weight: .medium, style: .subheadline)
        return result
      }
      button.configuration = configuration
      button.accessibilityIdentifier = "pdf-selection-" + action
      button.addAction(UIAction { _ in onAction(action) }, for: .touchUpInside)
      return button
    }
    let stack = UIStackView(arrangedSubviews: buttons)
    stack.axis = .horizontal
    stack.distribution = .fillEqually
    bubble.translatesAutoresizingMaskIntoConstraints = false
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(bubble)
    bubble.addSubview(stack)
    NSLayoutConstraint.activate([
      bubble.topAnchor.constraint(equalTo: topAnchor), bubble.bottomAnchor.constraint(equalTo: bottomAnchor),
      bubble.leadingAnchor.constraint(equalTo: leadingAnchor), bubble.trailingAnchor.constraint(equalTo: trailingAnchor),
      stack.topAnchor.constraint(equalTo: bubble.topAnchor, constant: 2),
      stack.bottomAnchor.constraint(equalTo: bubble.bottomAnchor, constant: -2),
      stack.leadingAnchor.constraint(equalTo: bubble.leadingAnchor, constant: 4),
      stack.trailingAnchor.constraint(equalTo: bubble.trailingAnchor, constant: -4)
    ])
    isAccessibilityElement = false
    accessibilityElements = buttons
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func layoutSubviews() {
    super.layoutSubviews()
    bubble.layer.borderColor = PdfAppearance.line.resolvedColor(with: traitCollection).cgColor
  }

  func place(near selection: CGRect, in host: UIView, minY: CGFloat, maxY: CGFloat) {
    let size = CGSize(width: min(320, host.bounds.width - 16), height: 46)
    let x = max(8, min(selection.midX - size.width / 2, host.bounds.width - size.width - 8))
    var y = selection.minY - size.height - 8
    if y < minY + 4 { y = selection.maxY + 8 }
    y = max(minY + 4, min(y, maxY - size.height - 4))
    frame = CGRect(origin: CGPoint(x: x, y: y), size: size)
  }
}

public final class ShudengPdfView: ExpoView, UIGestureRecognizerDelegate {
  let onPdfEvent = EventDispatcher()
  private let pdfView = ImmersivePdfView()
  private lazy var annotationTap = UITapGestureRecognizer(target: self, action: #selector(tappedAnnotation(_:)))
  private let openingQueue = DispatchQueue(label: "dev.shudeng.pdf.viewer", qos: .userInitiated)
  private var openCancellation: PdfViewerOpenCancellation?
  private var uri = ""
  private var generation = 0
  private var requestedPage = 1
  private var mode = "auto"
  private var dark = false
  private var marks: [PdfMark] = []
  private var rendered: [PDFAnnotation] = []
  private var lastCommand = ""
  private var lastDrag = -Double.infinity
  private var selectionWork: DispatchWorkItem?
  private var selectionMenu: PdfSelectionMenu?
  private var hadSelectionAtTouchStart = false
  private var installing = false
  private var opening = false
  private var pendingNavigation: PdfCommand?
  private var navigationCommitScheduled = false
  private var applyingNavigation = false

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = true
    pdfView.autoScales = true
    pdfView.displaysPageBreaks = false
    pdfView.pageBreakMargins = .zero
    pdfView.pageShadowsEnabled = false
    addSubview(pdfView)
    annotationTap.delegate = self
    pdfView.addGestureRecognizer(annotationTap)
    let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
    tap.cancelsTouchesInView = false
    tap.delegate = self
    tap.require(toFail: annotationTap)
    pdfView.addGestureRecognizer(tap)
    let pan = UIPanGestureRecognizer(target: self, action: #selector(panned(_:)))
    pan.cancelsTouchesInView = false
    pan.delegate = self
    pdfView.addGestureRecognizer(pan)
    NotificationCenter.default.addObserver(self, selector: #selector(pageChanged), name: .PDFViewPageChanged, object: pdfView)
    NotificationCenter.default.addObserver(self, selector: #selector(selectionChanged), name: .PDFViewSelectionChanged, object: pdfView)
#if targetEnvironment(simulator)
    NotificationCenter.default.addObserver(self, selector: #selector(pdfViewportChanged), name: .PDFViewScaleChanged, object: pdfView)
    NotificationCenter.default.addObserver(self, selector: #selector(pdfViewportChanged), name: .PDFViewVisiblePagesChanged, object: pdfView)
#endif
    setDark(false)
  }

  deinit {
    openCancellation?.cancel()
    selectionWork?.cancel()
    NotificationCenter.default.removeObserver(self)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    pdfView.frame = bounds
    disableInsets(pdfView)
    if let selectionMenu, let selection = pdfView.currentSelection { placeSelectionMenu(selectionMenu, for: selection) }
    scheduleNavigationReceipt()
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil {
      openCancellation?.cancel()
      openCancellation = nil
      failPendingNavigation("阅读视图已关闭")
      selectionWork?.cancel()
      hideSelectionMenu()
      pdfView.clearSelection()
      generation += 1
      opening = false
#if targetEnvironment(simulator)
      pdfView.configureRasterCache(continuous: false)
#endif
      pdfView.document = nil
      rendered.removeAll()
    } else if !uri.isEmpty, pdfView.document == nil {
      open(uri)
    }
  }

  func open(_ uri: String) {
    guard uri != self.uri || (pdfView.document == nil && !opening) else { return }
    openCancellation?.cancel()
    let operation = PdfViewerOpenCancellation()
    openCancellation = operation
    self.uri = uri
    selectionWork?.cancel()
    hideSelectionMenu()
    opening = true
    generation += 1
    let token = generation
#if targetEnvironment(simulator)
    pdfView.configureRasterCache(continuous: false)
#endif
    pdfView.document = nil
    rendered.removeAll()
    openingQueue.async { [weak self] in
      do {
        guard let document = try operation.runIfActive({
          let url = try localPdfURL(uri)
          guard let document = PDFDocument(url: url) else { throw pdfError("PDF 已损坏或无法读取") }
          guard !document.isLocked else { throw pdfError("此 PDF 已加密，请先解锁后再导入") }
          guard document.pageCount > 0 else { throw pdfError("PDF 没有可阅读的页面") }
          return document
        }) else { return }
        DispatchQueue.main.async { [weak self] in
          guard let self, self.generation == token, self.openCancellation === operation, !operation.isCancelled else { return }
          self.opening = false
          guard self.requestedPage > 0, self.requestedPage <= document.pageCount else {
            self.onPdfEvent(["type": "error", "message": "此位置不在当前 PDF 中"])
            return
          }
          self.installing = true
          self.pdfView.document = document
          self.applyMode()
          self.pdfView.autoScales = true
          self.setPage(self.requestedPage)
          self.renderMarks()
#if targetEnvironment(simulator)
          self.pdfView.prepareVisibleRasters()
#endif
          self.onPdfEvent(["type": "ready", "pageCount": document.pageCount, "outline": outlineItems(document)])
          self.installing = false
          self.pageChanged()
          self.applyPendingNavigation()
        }
      } catch {
        guard !operation.isCancelled else { return }
        DispatchQueue.main.async { [weak self] in
          guard let self, self.generation == token, self.openCancellation === operation, !operation.isCancelled else { return }
          self.opening = false
          self.onPdfEvent(["type": "error", "message": error.localizedDescription])
        }
      }
    }
  }

  func setPage(_ page: Int) {
    requestedPage = page
    guard let document = pdfView.document else { return }
    guard page > 0, page <= document.pageCount, let target = document.page(at: page - 1) else {
      onPdfEvent(["type": "error", "message": "此位置不在当前 PDF 中"])
      return
    }
    if pdfView.currentPage !== target { pdfView.go(to: target) }
  }

  func setMode(_ mode: String) {
    guard self.mode != mode else { return }
    self.mode = mode
    let page = pdfView.currentPage
    let wasInstalling = installing
    installing = true
    applyMode()
    pdfView.autoScales = true
    if let page { pdfView.go(to: page) }
    clearSelection()
    installing = wasInstalling
    if !installing { pageChanged() }
  }

  private func applyMode() {
    let scroll = mode == "scrolled" || (mode == "auto" && (pdfView.document?.pageCount ?? 0) < 200)
    if scroll {
      pdfView.usePageViewController(false, withViewOptions: nil)
      pdfView.displayDirection = .vertical
      pdfView.displayMode = .singlePageContinuous
    } else {
      pdfView.usePageViewController(true, withViewOptions: [UIPageViewController.OptionsKey.interPageSpacing: 16])
      pdfView.displayDirection = .horizontal
      pdfView.displayMode = .singlePage
    }
#if targetEnvironment(simulator)
    pdfView.configureRasterCache(continuous: scroll)
#endif
  }

  func setDark(_ dark: Bool) {
    self.dark = dark
    // Preserve the source PDF colors, including scanned pages, exactly as the native app.
    pdfView.backgroundColor = uiColor(dark ? 0x1B1A17 : 0xFAF7F1)
    overrideUserInterfaceStyle = dark ? .dark : .light
    pdfView.tintColor = PdfAppearance.lamp
    pdfView.currentSelection?.color = highlightColor("yellow", dark: dark)
    pdfView.highlightedSelections?.forEach { $0.color = highlightColor("yellow", dark: dark) }
    renderMarks()
  }

  func setAnnotations(_ json: String) {
    guard let data = json.data(using: .utf8), let next = try? JSONDecoder().decode([PdfMark].self, from: data) else { return }
    marks = next
    renderMarks()
  }

  private func renderMarks() {
    guard let document = pdfView.document else { return }
    rendered.forEach { $0.page?.removeAnnotation($0) }
    rendered.removeAll(keepingCapacity: true)
    for mark in marks where mark.kind != "bookmark" {
      for section in mark.pages {
        guard section.page > 0, section.page <= document.pageCount, let page = document.page(at: section.page - 1) else { continue }
        let box = page.bounds(for: .cropBox)
        for (index, normalized) in section.rects.enumerated() {
          guard let rect = normalized.inPage(box) else { continue }
          let note = mark.kind == "note"
          let annotation = PDFAnnotation(bounds: rect, forType: note ? .underline : .highlight, withProperties: nil)
          annotation.color = highlightColor(mark.color, dark: dark)
          annotation.userName = "shudeng:\(mark.id)"
          annotation.contents = mark.body
          page.addAnnotation(annotation)
          rendered.append(annotation)
          if note, section.page == mark.page, index == section.rects.count - 1 {
            let icon = PDFAnnotation(bounds: noteIconRect(rect), forType: .text, withProperties: nil)
            icon.color = annotation.color
            icon.contents = mark.body
            icon.userName = annotation.userName
            page.addAnnotation(icon)
            rendered.append(icon)
          }
        }
      }
    }
    pdfView.setNeedsDisplay()
  }

  func handleCommand(_ json: String) {
    guard json != lastCommand, let data = json.data(using: .utf8), let command = try? JSONDecoder().decode(PdfCommand.self, from: data) else { return }
    lastCommand = json
    switch command.type {
    case "clearSelection": clearSelection()
    case "goTo":
      failPendingNavigation("定位操作已被替换")
      pendingNavigation = command
      applyPendingNavigation()
    default: break
    }
  }

  private func failPendingNavigation(_ message: String) {
    if let operationId = pendingNavigation?.operationId {
      onPdfEvent(["type": "navigation", "operationId": operationId, "status": "failed", "message": message])
    }
    pendingNavigation = nil
    navigationCommitScheduled = false
  }

  private func applyPendingNavigation() {
    guard let command = pendingNavigation, let number = command.page else { return }
    requestedPage = number
    guard let document = pdfView.document else { return }
    guard number > 0, number <= document.pageCount, let target = document.page(at: number - 1) else {
      failPendingNavigation("此位置不在当前 PDF 中")
      return
    }
    applyingNavigation = true
    clearSelection()
    if pdfView.currentPage !== target { pdfView.go(to: target) }
    let cropBox = target.bounds(for: .cropBox)
    var destination = command.rects?.first?.inPage(cropBox)
    pdfView.highlightedSelections = nil
    if command.citation == true, let quote = command.quote, let text = target.string,
       let range = uniquePdfQuoteRange(quote, in: text), let selection = target.selection(for: range) {
      let rect = selection.bounds(for: target).intersection(cropBox)
      if !rect.isEmpty {
        selection.color = highlightColor("yellow", dark: dark)
        pdfView.highlightedSelections = [selection]
        destination = destination ?? rect
      }
    }
    if let destination { pdfView.go(to: destination, on: target) }
    pdfView.layoutIfNeeded()
    applyingNavigation = false
    if command.operationId == nil { pendingNavigation = nil }
    else { scheduleNavigationReceipt() }
  }

  /// Confirm the requested page/rectangle in the visible PDFKit viewport after its layer commit.
  /// No elapsed-time heuristic is used, and a replaced operation can never acknowledge a new one.
  private func scheduleNavigationReceipt() {
    guard !navigationCommitScheduled, !applyingNavigation, !installing, !opening, window != nil,
          bounds.width > 0, bounds.height > 0,
          let command = pendingNavigation, let operationId = command.operationId,
          let number = command.page, let document = pdfView.document,
          number > 0, number <= document.pageCount, let target = document.page(at: number - 1),
          pdfView.currentPage === target, pdfView.visiblePages.contains(where: { $0 === target }) else { return }
    if let rect = command.rects?.first?.inPage(target.bounds(for: .cropBox)),
       !pdfView.convert(rect, from: target).intersects(pdfView.bounds) { return }
    navigationCommitScheduled = true
    let token = generation
    CATransaction.begin()
    CATransaction.setCompletionBlock { [weak self] in
      guard let self, self.generation == token, self.pendingNavigation?.operationId == operationId else { return }
      self.navigationCommitScheduled = false
      guard self.window != nil, self.pdfView.currentPage === target,
            self.pdfView.visiblePages.contains(where: { $0 === target }) else { return }
      if let rect = command.rects?.first?.inPage(target.bounds(for: .cropBox)),
         !self.pdfView.convert(rect, from: target).intersects(self.pdfView.bounds) { return }
      self.pendingNavigation = nil
      self.pageChanged()
      self.onPdfEvent(["type": "navigation", "operationId": operationId, "status": "arrived"])
    }
    pdfView.setNeedsDisplay()
    pdfView.layoutIfNeeded()
    CATransaction.commit()
  }

#if targetEnvironment(simulator)
  @objc private func pdfViewportChanged() {
    guard Thread.isMainThread else {
      DispatchQueue.main.async { [weak self] in self?.pdfViewportChanged() }
      return
    }
    pdfView.prepareVisibleRasters()
  }
#endif

  @objc private func pageChanged() {
    guard !installing else { return }
    guard let document = pdfView.document, let page = pdfView.currentPage else { return }
    let index = document.index(for: page)
    guard index != NSNotFound else { return }
    requestedPage = index + 1
    onPdfEvent(["type": "page", "page": index + 1, "pageCount": document.pageCount,
                "pageHasText": !(page.string?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)])
    scheduleNavigationReceipt()
  }

  @objc private func selectionChanged() {
    selectionWork?.cancel()
    hideSelectionMenu()
    guard let selection = pdfView.currentSelection, let payload = selectionPayload(selection) else {
      onPdfEvent(["type": "selectionCleared"])
      return
    }
    selection.color = highlightColor("yellow", dark: dark)
    let work = DispatchWorkItem { [weak self] in
      guard let self, self.pdfView.currentSelection != nil else { return }
      self.dismissSystemMenu(self.pdfView)
      self.onPdfEvent(payload)
      self.showSelectionMenu(for: selection)
    }
    selectionWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
  }

  private func selectionPayload(_ selection: PDFSelection, includeAdditionalPages: Bool = false) -> [String: Any]? {
    let pages = selection.pages
    guard let document = pdfView.document,
          let page = pages.first, let text = selection.string?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
      return nil
    }
    let pageIndex = document.index(for: page)
    guard pageIndex != NSNotFound else { return nil }
    let lines = selection.selectionsByLine()
    var payload: [String: Any] = ["type": "selection", "page": pageIndex + 1, "text": text,
                                  "rects": normalizedRects(lines, page: page)]
    if includeAdditionalPages && pages.count > 1 {
      var linesByPage: [PDFPage: [PDFSelection]] = [:]
      for line in lines {
        for linePage in line.pages { linesByPage[linePage, default: []].append(line) }
      }
      let additionalPages: [[String: Any]] = pages.dropFirst().compactMap { next in
        let index = document.index(for: next)
        guard index != NSNotFound, index > pageIndex else { return nil }
        let rects = normalizedRects(linesByPage[next] ?? [], page: next)
        return rects.isEmpty ? nil : ["page": index + 1, "rects": rects]
      }
      if !additionalPages.isEmpty { payload["additionalPages"] = additionalPages }
    }
    return payload
  }

  private func showSelectionMenu(for selection: PDFSelection) {
    hideSelectionMenu()
    let menu = PdfSelectionMenu { [weak self] action in
      guard let self, let current = self.pdfView.currentSelection,
            var payload = self.selectionPayload(current, includeAdditionalPages: action == "note" || action == "highlight") else { return }
      self.hideSelectionMenu()
      payload["type"] = "selectionAction"
      payload["action"] = action
      self.onPdfEvent(payload)
    }
    addSubview(menu)
    selectionMenu = menu
    placeSelectionMenu(menu, for: selection)
  }

  private func placeSelectionMenu(_ menu: PdfSelectionMenu, for selection: PDFSelection) {
    var selectionFrame: CGRect?
    for page in selection.pages {
      let bounds = selection.bounds(for: page)
      guard bounds.width > 0.1, bounds.height > 0.1 else { continue }
      let frame = convert(pdfView.convert(bounds, from: page), from: pdfView)
      selectionFrame = selectionFrame.map { $0.union(frame) } ?? frame
    }
    // Chrome is a sibling platform view. Read its actual frames so Dynamic Type,
    // rotation and safe-area changes use the same bounds as the native reader.
    func find(_ identifier: String, in view: UIView) -> UIView? {
      if view.accessibilityIdentifier == identifier { return view }
      for child in view.subviews { if let found = find(identifier, in: child) { return found } }
      return nil
    }
    guard let selectionFrame, let host = superview,
          let toolbar = find("pdf-reader-toolbar", in: host),
          let footer = find("pdf-reader-footer", in: host) else { menu.isHidden = true; return }
    menu.isHidden = false
    menu.place(near: selectionFrame, in: self, minY: convert(toolbar.bounds, from: toolbar).maxY,
               maxY: convert(footer.bounds, from: footer).minY)
  }

  private func hideSelectionMenu() {
    selectionMenu?.removeFromSuperview()
    selectionMenu = nil
  }

  private func clearSelection() {
    selectionWork?.cancel()
    hideSelectionMenu()
    pdfView.clearSelection()
    dismissSystemMenu(pdfView)
  }

  private func annotationId(at point: CGPoint) -> String? {
    if let document = pdfView.document, let page = pdfView.page(for: point, nearest: false) {
      let index = document.index(for: page) + 1
      let location = pdfView.convert(point, to: page)
      let box = page.bounds(for: .cropBox)
      for mark in marks {
        let rects = mark.rects(on: index)
        let hit = rects.enumerated().contains { rectIndex, normalized in
          guard var rect = normalized.inPage(box) else { return false }
          if mark.kind == "note", mark.page == index, rectIndex == rects.count - 1 { rect = rect.union(noteIconRect(rect)) }
          return rect.insetBy(dx: -6, dy: -6).contains(location)
        }
        if hit { return mark.id }
      }
    }
    return nil
  }

  @objc private func tappedAnnotation(_ gesture: UITapGestureRecognizer) {
    guard let id = annotationId(at: gesture.location(in: pdfView)) else { return }
    clearSelection()
    onPdfEvent(["type": "annotation", "id": id])
  }

  @objc private func tapped(_ gesture: UITapGestureRecognizer) {
    guard CACurrentMediaTime() - lastDrag >= 0.4 else { return }
    if hadSelectionAtTouchStart || pdfView.currentSelection != nil {
      hadSelectionAtTouchStart = false
      clearSelection()
      return
    }
    onPdfEvent(["type": "tap"])
  }

  @objc private func panned(_ gesture: UIPanGestureRecognizer) {
    if gesture.state == .began || gesture.state == .changed || gesture.state == .ended { lastDrag = CACurrentMediaTime() }
#if targetEnvironment(simulator)
    if gesture.state == .began || gesture.state == .changed {
      let velocity = gesture.velocity(in: pdfView).y
      pdfView.prepareVisibleRasters(direction: abs(velocity) > 80 ? (velocity < 0 ? 1 : -1) : 0)
    }
#endif
  }

  public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    if gestureRecognizer === annotationTap {
      return CACurrentMediaTime() - lastDrag >= 0.4 && annotationId(at: touch.location(in: pdfView)) != nil
    }
    if gestureRecognizer is UITapGestureRecognizer { hadSelectionAtTouchStart = pdfView.currentSelection != nil }
    return true
  }

  public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    guard gestureRecognizer === annotationTap, otherGestureRecognizer is UITapGestureRecognizer,
          let view = otherGestureRecognizer.view else { return false }
    return view === pdfView || view.isDescendant(of: pdfView)
  }

  public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    gestureRecognizer !== annotationTap && otherGestureRecognizer !== annotationTap
  }

  private func disableInsets(_ view: UIView) {
    if let scroll = view as? UIScrollView {
      scroll.contentInsetAdjustmentBehavior = .never
      scroll.automaticallyAdjustsScrollIndicatorInsets = false
    }
    view.subviews.forEach(disableInsets)
  }

  private func dismissSystemMenu(_ view: UIView) {
    for interaction in view.interactions { (interaction as? UIEditMenuInteraction)?.dismissMenu() }
    view.subviews.forEach(dismissSystemMenu)
  }
}

private func noteIconRect(_ lastLine: CGRect) -> CGRect {
  let side = max(10, min(18, lastLine.height))
  return CGRect(x: lastLine.maxX + 2, y: lastLine.minY, width: side, height: side)
}

private func uiColor(_ hex: UInt32) -> UIColor {
  UIColor(red: CGFloat((hex >> 16) & 255) / 255, green: CGFloat((hex >> 8) & 255) / 255,
          blue: CGFloat(hex & 255) / 255, alpha: 1)
}

private func highlightColor(_ name: String?, dark: Bool) -> UIColor {
  switch name?.lowercased() {
  case "green": return uiColor(dark ? 0x30402C : 0xDEE8D3)
  case "blue": return uiColor(dark ? 0x2C3A44 : 0xDCE6EC)
  case "rose", "pink": return uiColor(dark ? 0x472F2C : 0xF3DEDA)
  default: return uiColor(dark ? 0x5A4A2A : 0xF2DBA6)
  }
}
