// swift-tools-version: 6.0
import PackageDescription

// The Mac app's usage views, whose figures the Sarto daemon computes: UsageCore picks which agent
// the Dynamic Island follows, and MenuBarKit draws the status item, frosted panel, liquid tubes,
// segmented rings and count-up, from llm-usage-island.
let package = Package(
    name: "UsageIslandKit",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "UsageCore", targets: ["UsageCore"]),
        .library(name: "MenuBarKit", targets: ["MenuBarKit"]),
    ],
    targets: [
        .target(
            name: "UsageCore",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .target(
            name: "MenuBarKit",
            resources: [.copy("Fonts")],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "UsageCoreTests",
            dependencies: ["UsageCore"],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
