import Foundation

/// Strict XMLParser-based SVG allowlist sanitizer.
/// Parses untrusted SVG as XML (with external entities and DTD declarations disabled), keeps only
/// allowlisted SVG elements, attributes, internal `#fragment` references and safe CSS declarations,
/// and re-serializes with proper XML escaping. Fails closed (`nil`) on any XML parse error or
/// non-`<svg>` root so callers can safely fall back to source view.
public enum SartoSVGSanitizer {
    private static let svgNamespace = "http://www.w3.org/2000/svg"
    private static let maxInputBytes = 20 * 1024 * 1024
    private static let maxElementDepth = 256

    /// Lowercased local element name -> canonical SVG element name.
    /// Excludes `script`, `foreignObject`, `iframe`, `object`, `embed`, `meta`, `link`, `image`,
    /// `feImage`, SMIL animation tags (`animate`, `set`, `animateMotion`, `animateTransform`),
    /// `handler`, `listener`, and HTML/media/form elements.
    private static let allowedElements: [String: String] = [
        "svg": "svg",
        "g": "g",
        "defs": "defs",
        "symbol": "symbol",
        "use": "use",
        "title": "title",
        "desc": "desc",
        "a": "a",
        "path": "path",
        "rect": "rect",
        "circle": "circle",
        "ellipse": "ellipse",
        "line": "line",
        "polyline": "polyline",
        "polygon": "polygon",
        "text": "text",
        "tspan": "tspan",
        "textpath": "textPath",
        "lineargradient": "linearGradient",
        "radialgradient": "radialGradient",
        "stop": "stop",
        "clippath": "clipPath",
        "mask": "mask",
        "marker": "marker",
        "pattern": "pattern",
        "style": "style",
        "filter": "filter",
        "feblend": "feBlend",
        "fecolormatrix": "feColorMatrix",
        "fecomponenttransfer": "feComponentTransfer",
        "fecomposite": "feComposite",
        "feconvolvematrix": "feConvolveMatrix",
        "fediffuselighting": "feDiffuseLighting",
        "fedisplacementmap": "feDisplacementMap",
        "fedistantlight": "feDistantLight",
        "fedropshadow": "feDropShadow",
        "feflood": "feFlood",
        "fefunca": "feFuncA",
        "fefuncb": "feFuncB",
        "fefuncg": "feFuncG",
        "fefuncr": "feFuncR",
        "fegaussianblur": "feGaussianBlur",
        "femerge": "feMerge",
        "femergenode": "feMergeNode",
        "femorphology": "feMorphology",
        "feoffset": "feOffset",
        "fepointlight": "fePointLight",
        "fespecularlighting": "feSpecularLighting",
        "fespotlight": "feSpotLight",
        "fetile": "feTile",
        "feturbulence": "feTurbulence",
    ]

    /// Lowercased unprefixed attribute name -> canonical SVG attribute name.
    private static let allowedAttributes: [String: String] = [
        // Identity & accessibility
        "id": "id",
        "class": "class",
        "role": "role",
        "lang": "lang",
        "aria-label": "aria-label",
        "aria-labelledby": "aria-labelledby",
        "aria-describedby": "aria-describedby",
        "aria-hidden": "aria-hidden",
        // Geometry & coordinate spaces
        "viewbox": "viewBox",
        "preserveaspectratio": "preserveAspectRatio",
        "x": "x",
        "y": "y",
        "x1": "x1",
        "y1": "y1",
        "x2": "x2",
        "y2": "y2",
        "cx": "cx",
        "cy": "cy",
        "r": "r",
        "rx": "rx",
        "ry": "ry",
        "width": "width",
        "height": "height",
        "dx": "dx",
        "dy": "dy",
        "rotate": "rotate",
        "points": "points",
        "d": "d",
        "pathlength": "pathLength",
        "transform": "transform",
        "transform-origin": "transform-origin",
        "version": "version",
        "baseprofile": "baseProfile",
        // Presentation & typography
        "fill": "fill",
        "fill-opacity": "fill-opacity",
        "fill-rule": "fill-rule",
        "stroke": "stroke",
        "stroke-width": "stroke-width",
        "stroke-linecap": "stroke-linecap",
        "stroke-linejoin": "stroke-linejoin",
        "stroke-miterlimit": "stroke-miterlimit",
        "stroke-dasharray": "stroke-dasharray",
        "stroke-dashoffset": "stroke-dashoffset",
        "stroke-opacity": "stroke-opacity",
        "opacity": "opacity",
        "color": "color",
        "visibility": "visibility",
        "display": "display",
        "overflow": "overflow",
        "mix-blend-mode": "mix-blend-mode",
        "isolation": "isolation",
        "paint-order": "paint-order",
        "vector-effect": "vector-effect",
        "shape-rendering": "shape-rendering",
        "text-rendering": "text-rendering",
        "color-rendering": "color-rendering",
        "color-interpolation": "color-interpolation",
        "color-interpolation-filters": "color-interpolation-filters",
        "image-rendering": "image-rendering",
        "font-family": "font-family",
        "font-size": "font-size",
        "font-weight": "font-weight",
        "font-style": "font-style",
        "font-variant": "font-variant",
        "font-stretch": "font-stretch",
        "letter-spacing": "letter-spacing",
        "word-spacing": "word-spacing",
        "text-anchor": "text-anchor",
        "dominant-baseline": "dominant-baseline",
        "alignment-baseline": "alignment-baseline",
        "baseline-shift": "baseline-shift",
        "text-decoration": "text-decoration",
        "writing-mode": "writing-mode",
        "direction": "direction",
        "unicode-bidi": "unicode-bidi",
        "textlength": "textLength",
        "lengthadjust": "lengthAdjust",
        "startoffset": "startOffset",
        "method": "method",
        "spacing": "spacing",
        "side": "side",
        // Paint servers, clip, mask, marker
        "offset": "offset",
        "stop-color": "stop-color",
        "stop-opacity": "stop-opacity",
        "gradientunits": "gradientUnits",
        "gradienttransform": "gradientTransform",
        "spreadmethod": "spreadMethod",
        "fx": "fx",
        "fy": "fy",
        "fr": "fr",
        "patternunits": "patternUnits",
        "patterncontentunits": "patternContentUnits",
        "patterntransform": "patternTransform",
        "clip-path": "clip-path",
        "clip-rule": "clip-rule",
        "clippathunits": "clipPathUnits",
        "mask": "mask",
        "mask-type": "mask-type",
        "maskunits": "maskUnits",
        "maskcontentunits": "maskContentUnits",
        "marker-start": "marker-start",
        "marker-mid": "marker-mid",
        "marker-end": "marker-end",
        "markerwidth": "markerWidth",
        "markerheight": "markerHeight",
        "markerunits": "markerUnits",
        "refx": "refX",
        "refy": "refY",
        "orient": "orient",
        // Filter primitives
        "filter": "filter",
        "filterunits": "filterUnits",
        "primitiveunits": "primitiveUnits",
        "in": "in",
        "in2": "in2",
        "result": "result",
        "mode": "mode",
        "type": "type",
        "values": "values",
        "operator": "operator",
        "k1": "k1",
        "k2": "k2",
        "k3": "k3",
        "k4": "k4",
        "stddeviation": "stdDeviation",
        "edgemode": "edgeMode",
        "flood-color": "flood-color",
        "flood-opacity": "flood-opacity",
        "lighting-color": "lighting-color",
        "surfacescale": "surfaceScale",
        "diffuseconstant": "diffuseConstant",
        "specularconstant": "specularConstant",
        "specularexponent": "specularExponent",
        "azimuth": "azimuth",
        "elevation": "elevation",
        "pointsatx": "pointsAtX",
        "pointsaty": "pointsAtY",
        "pointsatz": "pointsAtZ",
        "limitingconeangle": "limitingConeAngle",
        "basefrequency": "baseFrequency",
        "numoctaves": "numOctaves",
        "seed": "seed",
        "stitchtiles": "stitchTiles",
        "scale": "scale",
        "xchannelselector": "xChannelSelector",
        "ychannelselector": "yChannelSelector",
        "radius": "radius",
        "order": "order",
        "kernelmatrix": "kernelMatrix",
        "divisor": "divisor",
        "bias": "bias",
        "targetx": "targetX",
        "targety": "targetY",
        "preservealpha": "preserveAlpha",
        "slope": "slope",
        "intercept": "intercept",
        "amplitude": "amplitude",
        "exponent": "exponent",
        "tablevalues": "tableValues",
        // Special validated attributes
        "href": "href",
        "style": "style",
    ]

    /// Presentation attributes that may legitimately contain `url(#id)` references.
    private static let urlCapableAttributes: Set<String> = [
        "fill", "stroke", "clip-path", "mask", "filter",
        "marker-start", "marker-mid", "marker-end",
    ]

    public static func sanitize(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.utf8.count <= maxInputBytes else { return nil }
        // Reject DTD entity/attribute declarations before libxml2 parses them to block entity expansion.
        if trimmed.range(of: "<!entity", options: .caseInsensitive) != nil
            || trimmed.range(of: "<!attlist", options: .caseInsensitive) != nil {
            return nil
        }
        guard let data = trimmed.data(using: .utf8) else { return nil }

        let parser = XMLParser(data: data)
        parser.shouldProcessNamespaces = true
        parser.shouldReportNamespacePrefixes = false
        parser.shouldResolveExternalEntities = false

        let delegate = SanitizerParserDelegate()
        parser.delegate = delegate

        guard parser.parse(), !delegate.aborted, let root = delegate.root else {
            return nil
        }
        return serialize(root: root, usesXLink: delegate.usesXLink)
    }

    // MARK: - AST & Serialization

    private final class ElementNode {
        let tag: String
        var attrs: [(name: String, value: String)]
        var children: [ChildNode] = []
        var pendingText: String = ""

        init(tag: String, attrs: [(name: String, value: String)]) {
            self.tag = tag
            self.attrs = attrs
        }
    }

    private enum ChildNode {
        case element(ElementNode)
        case text(String)
    }

    private static func serialize(root: ElementNode, usesXLink: Bool) -> String {
        var out = ""
        serializeNode(root, isRoot: true, usesXLink: usesXLink, into: &out)
        return out
    }

    private static func serializeNode(_ node: ElementNode, isRoot: Bool, usesXLink: Bool, into out: inout String) {
        // Never emit self-closing `<style/>`; in HTML5 SVG parsing it can open a raw style block.
        if node.tag == "style" && node.children.isEmpty {
            return
        }
        out.append("<")
        out.append(node.tag)
        if isRoot {
            out.append(" xmlns=\"\(svgNamespace)\"")
            if usesXLink {
                out.append(" xmlns:xlink=\"http://www.w3.org/1999/xlink\"")
            }
        }
        for (name, value) in node.attrs {
            out.append(" ")
            out.append(name)
            out.append("=\"")
            out.append(escapeXMLAttr(value))
            out.append("\"")
        }
        if node.children.isEmpty {
            out.append("/>")
            return
        }
        out.append(">")
        for child in node.children {
            switch child {
            case .element(let el):
                serializeNode(el, isRoot: false, usesXLink: false, into: &out)
            case .text(let text):
                out.append(escapeXMLText(text))
            }
        }
        out.append("</")
        out.append(node.tag)
        out.append(">")
    }

    private static func escapeXMLText(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    private static func escapeXMLAttr(_ s: String) -> String {
        escapeXMLText(s)
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }

    // MARK: - XMLParser Delegate

    private final class SanitizerParserDelegate: NSObject, XMLParserDelegate {
        var root: ElementNode?
        var aborted = false
        var usesXLink = false

        private var stack: [ElementNode] = []
        private var skipDepth = 0
        private var sawRoot = false

        private func fail(_ parser: XMLParser) {
            aborted = true
            root = nil
            parser.abortParsing()
        }

        private func isAllowedNamespace(_ uri: String?) -> Bool {
            guard let uri, !uri.isEmpty else { return true }
            return uri == SartoSVGSanitizer.svgNamespace
        }

        func parser(
            _ parser: XMLParser,
            didStartElement elementName: String,
            namespaceURI: String?,
            qualifiedName qName: String?,
            attributes attributeDict: [String: String] = [:]
        ) {
            guard !aborted else { return }
            if skipDepth > 0 {
                skipDepth += 1
                return
            }

            let lower = elementName.lowercased()
            if !sawRoot {
                guard lower == "svg", isAllowedNamespace(namespaceURI) else {
                    fail(parser)
                    return
                }
                sawRoot = true
            } else {
                // Treat `<style>`, `<title>`, and `<desc>` as text-only so HTML5 integration points
                // cannot smuggle nested tags (e.g. `<title><style/>@import...</title>`), and drop
                // any non-SVG or unallowlisted element subtree.
                if let parent = stack.last?.tag,
                   parent == "style" || parent == "title" || parent == "desc" {
                    skipDepth += 1
                    return
                }
                guard isAllowedNamespace(namespaceURI), SartoSVGSanitizer.allowedElements[lower] != nil else {
                    skipDepth = 1
                    return
                }
            }

            guard let canonicalTag = SartoSVGSanitizer.allowedElements[lower] else {
                skipDepth = 1
                return
            }
            guard stack.count < SartoSVGSanitizer.maxElementDepth else {
                fail(parser)
                return
            }

            if let parent = stack.last, !parent.pendingText.isEmpty {
                parent.children.append(.text(parent.pendingText))
                parent.pendingText = ""
            }

            var sanitizedAttrs: [(name: String, value: String)] = []
            var attrIndexByName: [String: Int] = [:]
            for rawKey in attributeDict.keys.sorted() {
                guard let rawVal = attributeDict[rawKey] else { continue }
                if let clean = SartoSVGSanitizer.sanitizeAttribute(
                    rawKey: rawKey,
                    rawValue: rawVal,
                    elementTag: canonicalTag
                ) {
                    if clean.name == "xlink:href" {
                        usesXLink = true
                    }
                    if let existingIndex = attrIndexByName[clean.name] {
                        if rawKey == clean.name {
                            sanitizedAttrs[existingIndex] = clean
                        }
                    } else {
                        attrIndexByName[clean.name] = sanitizedAttrs.count
                        sanitizedAttrs.append(clean)
                    }
                }
            }

            let node = ElementNode(tag: canonicalTag, attrs: sanitizedAttrs)
            if let parent = stack.last {
                parent.children.append(.element(node))
            } else {
                root = node
            }
            stack.append(node)
        }

        func parser(
            _ parser: XMLParser,
            didEndElement elementName: String,
            namespaceURI: String?,
            qualifiedName qName: String?
        ) {
            guard !aborted else { return }
            if skipDepth > 0 {
                skipDepth -= 1
                return
            }
            guard let finished = stack.popLast() else { return }
            if !finished.pendingText.isEmpty {
                if finished.tag == "style" {
                    if let cleanCSS = SartoSVGSanitizer.sanitizeStyleSheet(finished.pendingText) {
                        finished.children.append(.text(cleanCSS))
                    }
                } else {
                    finished.children.append(.text(finished.pendingText))
                }
                finished.pendingText = ""
            }
        }

        func parser(_ parser: XMLParser, foundCharacters string: String) {
            guard !aborted, skipDepth == 0, let current = stack.last else { return }
            current.pendingText.append(string)
        }

        func parser(_ parser: XMLParser, foundCDATA CDATABlock: Data) {
            guard !aborted, skipDepth == 0, let current = stack.last else { return }
            if let text = String(data: CDATABlock, encoding: .utf8) {
                current.pendingText.append(text)
            }
        }

        // Fail closed on any DTD entity/notation/attribute declarations.
        func parser(_ parser: XMLParser, foundInternalEntityDeclarationWithName name: String, value: String?) {
            fail(parser)
        }

        func parser(_ parser: XMLParser, foundExternalEntityDeclarationWithName name: String, publicID: String?, systemID: String?) {
            fail(parser)
        }

        func parser(_ parser: XMLParser, foundUnparsedEntityDeclarationWithName name: String, publicID: String?, systemID: String?, notationName: String?) {
            fail(parser)
        }

        func parser(_ parser: XMLParser, foundNotationDeclarationWithName name: String, publicID: String?, systemID: String?) {
            fail(parser)
        }

        func parser(_ parser: XMLParser, foundAttributeDeclarationWithName attributeName: String, forElement elementName: String, type: String?, defaultValue: String?) {
            fail(parser)
        }

        func parser(_ parser: XMLParser, foundElementDeclarationWithName elementName: String, model: String) {
            fail(parser)
        }

        func parser(_ parser: XMLParser, parseErrorOccurred parseError: Error) {
            aborted = true
            root = nil
        }
    }

    // MARK: - Attribute, URI & CSS Sanitization

    private static func sanitizeAttribute(
        rawKey: String,
        rawValue: String,
        elementTag: String
    ) -> (name: String, value: String)? {
        let trimmedKey = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else { return nil }

        let parts = trimmedKey.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        let prefix: String?
        let localLower: String
        if parts.count == 2 {
            prefix = String(parts[0]).lowercased()
            localLower = String(parts[1]).lowercased()
        } else {
            prefix = nil
            localLower = trimmedKey.lowercased()
        }

        // Drop all xmlns declarations (root emits canonical SVG namespaces) and all event handlers.
        if prefix == "xmlns" || localLower == "xmlns" || localLower.hasPrefix("on") {
            return nil
        }

        // Only `xml:*` (space/lang/id) and `xlink:href` are accepted among prefixed attributes.
        if let prefix {
            switch (prefix, localLower) {
            case ("xlink", "href"):
                guard let safeRef = normalizedSafeFragmentRef(rawValue) else { return nil }
                return ("xlink:href", safeRef)
            case ("xml", "space"):
                let val = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
                guard val == "default" || val == "preserve" else { return nil }
                return ("xml:space", val)
            case ("xml", "lang"):
                let val = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !val.isEmpty, isSafePlainAttributeValue(val) else { return nil }
                return ("xml:lang", val)
            case ("xml", "id"):
                let val = rawValue.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !val.isEmpty, isSafePlainAttributeValue(val) else { return nil }
                return ("xml:id", val)
            default:
                return nil
            }
        }

        guard let canonicalName = allowedAttributes[localLower] else {
            return nil
        }

        if localLower == "href" {
            guard let safeRef = normalizedSafeFragmentRef(rawValue) else { return nil }
            return ("href", safeRef)
        }

        if localLower == "style" {
            guard let cleanStyle = sanitizeStyleDeclarations(rawValue) else { return nil }
            return ("style", cleanStyle)
        }

        if elementTag == "style", localLower == "type" {
            let val = rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard val == "text/css" else { return nil }
            return ("type", "text/css")
        }

        if urlCapableAttributes.contains(localLower) {
            guard let cleanVal = sanitizeCSSValue(rawValue) else { return nil }
            return (canonicalName, cleanVal)
        }

        guard isSafePlainAttributeValue(rawValue) else { return nil }
        return (canonicalName, rawValue)
    }

    private static func normalizedSafeFragmentRef(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("#"), trimmed.count >= 2 else { return nil }
        let id = trimmed.dropFirst()
        let ok = id.unicodeScalars.allSatisfy { s in
            (s.value >= 0x30 && s.value <= 0x39)
                || (s.value >= 0x41 && s.value <= 0x5A)
                || (s.value >= 0x61 && s.value <= 0x7A)
                || s.value == 0x5F
                || s.value == 0x2D
                || s.value == 0x2E
                || s.value == 0x3A
        }
        return ok ? trimmed : nil
    }

    private static func isSafePlainAttributeValue(_ raw: String) -> Bool {
        if raw.unicodeScalars.contains(where: { ($0.value < 0x20 && $0.value != 0x09 && $0.value != 0x0A && $0.value != 0x0D) || $0.value == 0x7F }) {
            return false
        }
        for candidate in [raw.lowercased(), stripCSSComments(raw).lowercased()] {
            if candidate.contains("javascript:") || candidate.contains("vbscript:") || candidate.contains("expression(") {
                return false
            }
            if containsCSSFunction(candidate, name: "url") {
                return false
            }
        }
        return true
    }

    private static func stripCSSComments(_ input: String) -> String {
        var current = input
        while true {
            let chars = Array(current)
            let n = chars.count
            var out = ""
            out.reserveCapacity(n)
            var i = 0
            var strippedAny = false
            while i < n {
                if chars[i] == "/" && i + 1 < n && chars[i + 1] == "*" {
                    strippedAny = true
                    i += 2
                    while i + 1 < n && !(chars[i] == "*" && chars[i + 1] == "/") {
                        i += 1
                    }
                    i = (i + 1 < n) ? (i + 2) : n
                    out.append(" ")
                } else {
                    out.append(chars[i])
                    i += 1
                }
            }
            if !strippedAny || out == current {
                return out
            }
            current = out
        }
    }

    private static func containsCSSFunction(_ lower: String, name: String) -> Bool {
        let pattern = "(?<![a-z0-9_-])\(NSRegularExpression.escapedPattern(for: name))\\s*\\("
        return lower.range(of: pattern, options: .regularExpression) != nil
    }

    private static func sanitizeCSSValue(_ raw: String) -> String? {
        let noComments = stripCSSComments(raw).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !noComments.isEmpty else { return nil }
        // Block CSS escapes (`\75 rl(...)`), HTML tag injection, residual comment delimiters, and control bytes.
        if noComments.contains("\\") || noComments.contains("<")
            || noComments.contains("/*") || noComments.contains("*/") {
            return nil
        }
        if noComments.unicodeScalars.contains(where: { ($0.value < 0x20 && $0.value != 0x09 && $0.value != 0x0A && $0.value != 0x0D) || $0.value == 0x7F }) {
            return nil
        }

        let lower = noComments.lowercased()
        if lower.contains("javascript:")
            || lower.contains("vbscript:")
            || lower.contains("@import")
            || lower.contains("behavior")
            || lower.contains("-moz-binding")
            || containsCSSFunction(lower, name: "expression")
            || containsCSSFunction(lower, name: "image-set")
            || containsCSSFunction(lower, name: "-webkit-image-set")
            || containsCSSFunction(lower, name: "src") {
            return nil
        }

        // Validate every `url(...)` token strictly: only internal `#fragment` refs survive.
        guard let urlRx = try? NSRegularExpression(pattern: "(?i)(?<![a-z0-9_-])url\\s*\\(") else {
            return nil
        }
        let chars = Array(noComments)
        let n = chars.count
        var result = ""
        var cursor = 0

        while cursor < n {
            let sub = String(chars[cursor...])
            let nsSub = sub as NSString
            guard let m = urlRx.firstMatch(in: sub, range: NSRange(location: 0, length: nsSub.length)) else {
                result.append(sub)
                break
            }
            let prefixStr = nsSub.substring(to: m.range.location)
            result.append(prefixStr)

            let matchChars = Array(nsSub.substring(with: m.range))
            var idx = cursor + prefixStr.count + matchChars.count
            var closeIdx: Int? = nil
            while idx < n {
                if chars[idx] == ")" {
                    closeIdx = idx
                    break
                }
                idx += 1
            }
            guard let endParen = closeIdx else { return nil }

            var inner = String(chars[(cursor + prefixStr.count + matchChars.count)..<endParen])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if inner.count >= 2,
               (inner.first == "\"" && inner.last == "\"") || (inner.first == "'" && inner.last == "'") {
                inner = String(inner.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            guard let safeRef = normalizedSafeFragmentRef(inner) else { return nil }
            result.append("url(\(safeRef))")
            cursor = endParen + 1
        }

        let finalValue = result.trimmingCharacters(in: .whitespacesAndNewlines)
        return finalValue.isEmpty ? nil : finalValue
    }

    private static func sanitizeStyleDeclarations(_ raw: String) -> String? {
        let stripped = stripCSSComments(raw)
        let decls = splitCSSList(stripped, separator: ";")
        var clean: [String] = []

        for decl in decls {
            let trimmed = decl.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, let colon = trimmed.firstIndex(of: ":") else { continue }
            let prop = String(trimmed[..<colon]).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let val = String(trimmed[trimmed.index(after: colon)...]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard isSafeCSSPropertyName(prop),
                  prop != "behavior",
                  prop != "-moz-binding",
                  prop != "src",
                  let safeVal = sanitizeCSSValue(val)
            else { continue }
            clean.append("\(prop): \(safeVal)")
        }

        return clean.isEmpty ? nil : clean.joined(separator: "; ")
    }

    private static func sanitizeStyleSheet(_ raw: String) -> String? {
        let stripped = stripCSSComments(raw)
        let chars = Array(stripped)
        let n = chars.count
        var i = 0
        var rules: [String] = []

        while i < n {
            while i < n && (chars[i].isWhitespace || chars[i] == ";") { i += 1 }
            guard i < n else { break }

            // Drop all at-rules (`@import`, `@charset`, `@namespace`, `@font-face`, etc.).
            if chars[i] == "@" {
                var quote: Character? = nil
                while i < n {
                    let ch = chars[i]
                    if let q = quote {
                        if ch == "\\" && i + 1 < n { i += 2; continue }
                        if ch == q { quote = nil }
                        i += 1
                    } else if ch == "\"" || ch == "'" {
                        quote = ch
                        i += 1
                    } else if ch == ";" {
                        i += 1
                        break
                    } else if ch == "{" {
                        i = skipBalancedBraces(chars: chars, openBraceIndex: i)
                        break
                    } else {
                        i += 1
                    }
                }
                continue
            }

            let selStart = i
            var quote: Character? = nil
            while i < n {
                let ch = chars[i]
                if let q = quote {
                    if ch == "\\" && i + 1 < n { i += 2; continue }
                    if ch == q { quote = nil }
                    i += 1
                } else if ch == "\"" || ch == "'" {
                    quote = ch
                    i += 1
                } else if ch == "{" {
                    break
                } else {
                    i += 1
                }
            }
            guard i < n, chars[i] == "{" else { break }

            let selector = String(chars[selStart..<i]).trimmingCharacters(in: .whitespacesAndNewlines)
            let blockStart = i + 1
            let nextIndex = skipBalancedBraces(chars: chars, openBraceIndex: i)
            let blockEnd = (nextIndex > blockStart && chars[nextIndex - 1] == "}") ? nextIndex - 1 : nextIndex
            let block = blockStart <= blockEnd && blockEnd <= n ? String(chars[blockStart..<blockEnd]) : ""
            i = nextIndex

            guard isSafeCSSSelector(selector),
                  let cleanDecls = sanitizeStyleDeclarations(block)
            else { continue }
            rules.append("\(selector) { \(cleanDecls) }")
        }

        return rules.isEmpty ? nil : rules.joined(separator: "\n")
    }

    private static func skipBalancedBraces(chars: [Character], openBraceIndex: Int) -> Int {
        let n = chars.count
        var i = openBraceIndex + 1
        var depth = 1
        var quote: Character? = nil
        while i < n && depth > 0 {
            let ch = chars[i]
            if let q = quote {
                if ch == "\\" && i + 1 < n { i += 2; continue }
                if ch == q { quote = nil }
                i += 1
            } else if ch == "\"" || ch == "'" {
                quote = ch
                i += 1
            } else if ch == "{" {
                depth += 1
                i += 1
            } else if ch == "}" {
                depth -= 1
                i += 1
            } else {
                i += 1
            }
        }
        return i
    }

    private static func splitCSSList(_ input: String, separator: Character) -> [String] {
        var parts: [String] = []
        var cur = ""
        var quote: Character? = nil
        var parenDepth = 0
        for ch in input {
            if let q = quote {
                cur.append(ch)
                if ch == q { quote = nil }
            } else if ch == "\"" || ch == "'" {
                quote = ch
                cur.append(ch)
            } else if ch == "(" {
                parenDepth += 1
                cur.append(ch)
            } else if ch == ")" {
                parenDepth = max(0, parenDepth - 1)
                cur.append(ch)
            } else if ch == separator && parenDepth == 0 {
                parts.append(cur)
                cur = ""
            } else {
                cur.append(ch)
            }
        }
        if !cur.isEmpty {
            parts.append(cur)
        }
        return parts
    }

    private static func isSafeCSSPropertyName(_ prop: String) -> Bool {
        guard !prop.isEmpty else { return false }
        return prop.unicodeScalars.allSatisfy { s in
            (s.value >= 0x61 && s.value <= 0x7A)
                || (s.value >= 0x30 && s.value <= 0x39)
                || s.value == 0x2D
        }
    }

    private static func isSafeCSSSelector(_ selector: String) -> Bool {
        guard !selector.isEmpty else { return false }
        if selector.contains("<") || selector.contains("\\") || selector.contains("@") || selector.contains("}")
            || selector.contains("/*") || selector.contains("*/") {
            return false
        }
        let lower = selector.lowercased()
        if lower.contains("javascript:") || lower.contains("expression(") || containsCSSFunction(lower, name: "url") {
            return false
        }
        return true
    }
}
