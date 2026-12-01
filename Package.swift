// swift-tools-version: 6.0

import PackageDescription

let package = Package(
    name: "Sarto",
    defaultLocalization: "en",
    platforms: [
        .macOS(.v15),
        .iOS(.v18),
    ],
    products: [
        .library(
            name: "SartoProtocol",
            targets: ["SartoProtocol"]
        ),
        .library(
            name: "PrismDesign",
            targets: ["PrismDesign"]
        ),
    ],
    targets: [
        .target(
            name: "SartoProtocol",
            path: "apps/apple/Packages/SartoProtocol/Sources/SartoProtocol",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "SartoProtocolTests",
            dependencies: ["SartoProtocol"],
            path: "apps/apple/Packages/SartoProtocol/Tests/SartoProtocolTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .target(
            name: "PrismDesign",
            path: "apps/apple/Packages/PrismDesign/Sources/PrismDesign",
            resources: [
                .process("Resources"),
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "PrismDesignTests",
            dependencies: ["PrismDesign"],
            path: "apps/apple/Packages/PrismDesign/Tests/PrismDesignTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
