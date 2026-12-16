import Foundation
import Network

/// Svorrent Apple Wireless Direct Link (AWDL) Bridge for macOS.
/// Advertises `_svorrent._tcp` with `includePeerToPeer = true` so nearby iOS/iPadOS/macOS
/// Svorrent devices connect directly radio-to-radio at 200-600 Mbps, bypassing campus/hotel
/// Wi-Fi AP client isolation and NAT routers, and pipes bytes straight to localhost MeshPeerServer.
final class PipeRelay {
    private let client: NWConnection
    private let backend: NWConnection
    private let queue: DispatchQueue
    private let lock = NSLock()
    private var closed = false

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
                self.pump(from: self.client, to: self.backend)
                self.pump(from: self.backend, to: self.client)
            case .failed, .cancelled:
                self.close()
            default:
                break
            }
        }
        client.start(queue: queue)
        backend.start(queue: queue)
    }

    private func pump(from src: NWConnection, to dst: NWConnection) {
        src.receive(minimumIncompleteLength: 1, maximumLength: 262_144) { [weak self] data, _, isComplete, error in
            guard let self = self else { return }
            if let d = data, !d.isEmpty {
                dst.send(content: d, completion: .contentProcessed { [weak self] sendErr in
                    if sendErr != nil {
                        self?.close()
                        return
                    }
                    if isComplete {
                        dst.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                            self?.close()
                        })
                    } else if error == nil {
                        self?.pump(from: src, to: dst)
                    } else {
                        self?.close()
                    }
                })
            } else if isComplete || error != nil {
                dst.send(content: nil, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                    self.close()
                })
            } else {
                self.pump(from: src, to: dst)
            }
        }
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
