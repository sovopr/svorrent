import Foundation
import Network

/// Svorrent Apple Wireless Direct Link (AWDL) Bridge for macOS.
/// Advertises `_svorrent._tcp` with `includePeerToPeer = true` so nearby iOS/iPadOS/macOS
/// Svorrent devices connect directly radio-to-radio at 200-600 Mbps, bypassing campus/hotel
/// Wi-Fi AP client isolation and NAT routers, and pipes bytes straight to localhost MeshPeerServer.
final class RelayRegistry {
    private static let lock = NSLock()
    private static var active: [ObjectIdentifier: PipeRelay] = [:]

    static func add(_ relay: PipeRelay) {
        lock.lock()
        active[ObjectIdentifier(relay)] = relay
        lock.unlock()
    }

    static func remove(_ relay: PipeRelay) {
        lock.lock()
        active.removeValue(forKey: ObjectIdentifier(relay))
        lock.unlock()
    }
}

final class PipeRelay {
    private let client: NWConnection
    private let backend: NWConnection
    private let queue: DispatchQueue
    private let lock = NSLock()
    private var closed = false
    private var clientReadDone = false
    private var backendReadDone = false

    init(client: NWConnection, targetPort: UInt16, queue: DispatchQueue) {
        self.client = client
        self.queue = queue
        let tcpOpts = NWProtocolTCP.Options()
        tcpOpts.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOpts)
        self.backend = NWConnection(
            host: NWEndpoint.Host("127.0.0.1"),
            port: NWEndpoint.Port(rawValue: targetPort)!,
            using: params
        )
    }

    func start() {
        RelayRegistry.add(self)
        client.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled:
                self?.close()
            default:
                break
            }
        }
        backend.stateUpdateHandler = { [weak self] state in
            guard let self = self else { return }
            switch state {
            case .ready:
                self.pump(from: self.client, to: self.backend, isBackendToClient: false)
                self.pump(from: self.backend, to: self.client, isBackendToClient: true)
            case .failed, .cancelled:
                self.close()
            default:
                break
            }
        }
        client.start(queue: queue)
        backend.start(queue: queue)
    }

    private func pump(from src: NWConnection, to dst: NWConnection, isBackendToClient: Bool) {
        src.receive(minimumIncompleteLength: 1, maximumLength: 262_144) { [weak self] data, _, isComplete, error in
            guard let self = self else { return }
            if let d = data, !d.isEmpty {
                dst.send(content: d, completion: .contentProcessed { [weak self] sendErr in
                    guard let self = self else { return }
                    if sendErr != nil {
                        self.close()
                        return
                    }
                    if isComplete {
                        self.handleHalfClose(dst: dst, isBackendToClient: isBackendToClient)
                    } else if error == nil {
                        self.pump(from: src, to: dst, isBackendToClient: isBackendToClient)
                    } else {
                        self.close()
                    }
                })
            } else if isComplete {
                self.handleHalfClose(dst: dst, isBackendToClient: isBackendToClient)
            } else if error != nil {
                self.close()
            } else {
                self.pump(from: src, to: dst, isBackendToClient: isBackendToClient)
            }
        }
    }

    private func handleHalfClose(dst: NWConnection, isBackendToClient: Bool) {
        lock.lock()
        if closed { lock.unlock(); return }
        if isBackendToClient {
            backendReadDone = true
        } else {
            clientReadDone = true
        }
        let shouldCloseAfterFin = isBackendToClient || (clientReadDone && backendReadDone)
        lock.unlock()

        dst.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            if shouldCloseAfterFin {
                self?.close()
            }
        })
    }

    private func close() {
        lock.lock()
        if closed {
            lock.unlock()
            return
        }
        closed = true
        lock.unlock()
        client.cancel()
        backend.cancel()
        RelayRegistry.remove(self)
    }
}

enum SvorrentAwdlMain {
    static func main() {
        var serviceName = ""
        var targetPort: UInt16 = 51590
        let args = CommandLine.arguments
        var i = 1
        while i < args.count {
            if args[i] == "--name", i + 1 < args.count {
                serviceName = args[i + 1]
                i += 2
            } else if args[i] == "--target-port", i + 1 < args.count {
                targetPort = UInt16(args[i + 1]) ?? 51590
                i += 2
            } else {
                i += 1
            }
        }
        guard !serviceName.isEmpty, targetPort > 0 else {
            fputs("Usage: svorrent-awdl --name <deviceId> --target-port <port>\n", stderr)
            exit(2)
        }

        let tcpOpts = NWProtocolTCP.Options()
        tcpOpts.noDelay = true
        let params = NWParameters(tls: nil, tcp: tcpOpts)
        params.includePeerToPeer = true
        params.allowLocalEndpointReuse = true

        let queue = DispatchQueue(label: "com.svorrent.awdl.listener", attributes: .concurrent)

        let listener: NWListener
        do {
            listener = try NWListener(using: params)
        } catch {
            fputs("AWDL listener init failed: \(error)\n", stderr)
            exit(1)
        }

        listener.service = NWListener.Service(name: serviceName, type: "_svorrent._tcp")
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                let p = listener.port?.rawValue ?? 0
                fputs("AWDL_READY port=\(p) name=\(serviceName)\n", stdout)
                fflush(stdout)
            case .failed(let err):
                fputs("AWDL_FAILED \(err)\n", stderr)
                exit(1)
            default:
                break
            }
        }
        listener.newConnectionHandler = { conn in
            let relay = PipeRelay(client: conn, targetPort: targetPort, queue: queue)
            relay.start()
        }
        listener.start(queue: queue)

        // Exit cleanly if parent Node process closes stdin
        DispatchQueue.global(qos: .utility).async {
            while true {
                var buf: UInt8 = 0
                let n = Darwin.read(STDIN_FILENO, &buf, 1)
                if n <= 0 {
                    listener.cancel()
                    exit(0)
                }
            }
        }

        dispatchMain()
    }
}

SvorrentAwdlMain.main()
