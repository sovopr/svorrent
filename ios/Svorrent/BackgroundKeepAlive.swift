import AVFoundation
import Foundation

/// Keeps the localhost streaming proxy and active mesh transfers alive in the background
/// when the user switches from Svorrent to VLC for Mobile or Infuse on iOS.
final class BackgroundKeepAlive {
    static let shared = BackgroundKeepAlive()

    private let lock = NSLock()
    private var activeCount = 0
    private var engine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?

    private init() {}

    func acquire() {
        lock.lock()
        activeCount += 1
        let shouldStart = activeCount == 1
        lock.unlock()
        if shouldStart {
            startSilentAudio()
        }
    }

    func release() {
        lock.lock()
        activeCount = max(0, activeCount - 1)
        let shouldStop = activeCount == 0
        lock.unlock()
        if shouldStop {
            stopSilentAudio()
        }
    }

    private func startSilentAudio() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)

            let audioEngine = AVAudioEngine()
            let node = AVAudioPlayerNode()
            audioEngine.attach(node)

            guard let format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 1),
                  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 44100) else {
                return
            }
            buffer.frameLength = 44100
            if let ch = buffer.floatChannelData?[0] {
                memset(ch, 0, Int(buffer.frameLength) * MemoryLayout<Float>.size)
            }

            audioEngine.connect(node, to: audioEngine.mainMixerNode, format: format)
            audioEngine.mainMixerNode.outputVolume = 0.0
            try audioEngine.start()
            node.scheduleBuffer(buffer, at: nil, options: .loops, completionHandler: nil)
            node.play()

            self.engine = audioEngine
            self.playerNode = node
        } catch {
            // Best-effort; foreground playback still works even if audio session fails
        }
    }

    private func stopSilentAudio() {
        playerNode?.stop()
        engine?.stop()
        playerNode = nil
        engine = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
