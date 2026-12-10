// Phase 0: ScreenCaptureKit audio-only output. No screen frames are registered or saved.
import Foundation
import ScreenCaptureKit
import CoreMedia
import AudioToolbox

func status(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}
final class AudioOutput: NSObject, SCStreamOutput, SCStreamDelegate {
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let detail = error as NSError
        status("error: domain=\(detail.domain) code=\(detail.code) \(detail.localizedDescription)"); exit(2)
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        // Drain screen callbacks without reading or retaining any pixel buffers.
        // SCStream still creates a screen queue for display-based audio capture.
        guard type == .audio, CMSampleBufferDataIsReady(sample),
              let description = CMSampleBufferGetFormatDescription(sample),
              let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
              let block = CMSampleBufferGetDataBuffer(sample) else { return }
        guard format.mSampleRate == 16000, format.mChannelsPerFrame == 1,
              format.mFormatID == kAudioFormatLinearPCM, format.mBitsPerChannel == 32,
              format.mFormatFlags & kAudioFormatFlagIsFloat != 0 else {
            status("error: unexpected audio format \(format)"); exit(3)
        }
        let count = CMBlockBufferGetDataLength(block)
        var bytes = [UInt8](repeating: 0, count: count)
        guard CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: count, destination: &bytes) == noErr else { return }
        var pcm = Data(capacity: count / 2)
        for index in stride(from: 0, to: count - 3, by: 4) {
            let bits = UInt32(bytes[index]) | UInt32(bytes[index+1]) << 8 | UInt32(bytes[index+2]) << 16 | UInt32(bytes[index+3]) << 24
            let value = Float(bitPattern: bits)
            let clipped = value.isFinite ? min(1, max(-1, value)) : 0
            var integer = Int16(clipped * (clipped < 0 ? 32768 : 32767)).littleEndian
            withUnsafeBytes(of: &integer) { pcm.append(contentsOf: $0) }
        }
        // PTS shares the CoreMedia host clock. Map capture end, not stdout delivery, to Unix time.
        let hostNow = CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()))
        let sampleEnd = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)) + Double(CMSampleBufferGetNumSamples(sample)) / format.mSampleRate
        let captureEndMs = (Date().timeIntervalSince1970 - (hostNow - sampleEnd)) * 1000
        var frame = Data("ANNA".utf8)
        var length = UInt32(pcm.count).littleEndian
        var timestamp = captureEndMs.bitPattern.littleEndian
        withUnsafeBytes(of: &length) { frame.append(contentsOf: $0) }
        withUnsafeBytes(of: &timestamp) { frame.append(contentsOf: $0) }
        frame.append(pcm)
        FileHandle.standardOutput.write(frame)
    }
}
let output = AudioOutput()
var capture: SCStream?
Task {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard let display = content.displays.first else { throw NSError(domain: "Anna", code: 1, userInfo: [NSLocalizedDescriptionKey: "No display available"]) }
        let chromeOnly = CommandLine.arguments.contains("--chrome")
        let chrome = content.applications.filter { $0.bundleIdentifier == "com.google.Chrome" || $0.bundleIdentifier.hasPrefix("com.google.Chrome.helper") }
        if chromeOnly && chrome.isEmpty { throw NSError(domain: "Anna", code: 2, userInfo: [NSLocalizedDescriptionKey: "Chrome not running; no silent system-wide fallback"]) }
        let filter = chromeOnly
            ? SCContentFilter(display: display, including: chrome, exceptingWindows: [])
            : SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.width = 2; config.height = 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)
        config.capturesAudio = true; config.sampleRate = 16000; config.channelCount = 1
        config.excludesCurrentProcessAudio = true
        let stream = SCStream(filter: filter, configuration: config, delegate: output)
        capture = stream
        try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue(label: "anna.discard-screen"))
        try stream.addStreamOutput(output, type: .audio, sampleHandlerQueue: DispatchQueue(label: "anna.audio"))
        try await stream.startCapture()
        status("ready: 16000 mono s16le; scope=\(chromeOnly ? "Chrome application audio (all tabs)" : "ALL SYSTEM AUDIO")")
    } catch { status("error: \(error.localizedDescription)"); exit(1) }
}
// Graceful drain on stop, including parent stdin closure.
Task {
    _ = FileHandle.standardInput.readDataToEndOfFile()
    try? await capture?.stopCapture()
    exit(0)
}
dispatchMain()
