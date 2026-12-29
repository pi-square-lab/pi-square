// swift-tools-version: 6.2
import PackageDescription

let isolation: [SwiftSetting] = [.defaultIsolation(MainActor.self)]

let package = Package(
	name: "PiSquareKit",
	defaultLocalization: "en",
	platforms: [.iOS(.v26), .macOS(.v26)],
	products: [
		.library(name: "PiSquareKit", targets: ["PiSquareKit"]),
	],
	targets: [
		.target(name: "PiSquareKit", resources: [.process("Resources")], swiftSettings: isolation, linkerSettings: [.linkedLibrary("sqlite3")]),
		.testTarget(name: "PiSquareKitTests", dependencies: ["PiSquareKit"], swiftSettings: isolation),
	]
)
