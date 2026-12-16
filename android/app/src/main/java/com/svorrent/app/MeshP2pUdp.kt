package com.svorrent.app

import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

data class UdpPeerEndpoint(
    val deviceId: String,
    val ip: String,
    val port: Int,
    val rttMs: Int,
    val lastSeenAt: Long
) {
    val address: String get() = "$ip:$port"
}

data class RudpVirtualResponse(
    val status: Int,
    val headers: Map<String, String>,
    val body: ByteArray
)

/**
 * Pure-JVM direct P2P UDP Hole-Punching + Reliable AES-256-GCM Fragmented Transport (Svorrent-RUDP).
 * 100% binary wire-compatible with backend/lib/mesh-p2p-udp.js so Android on 5G or another Wi-Fi
 * pairs and streams directly with Mac/Windows Desktop without needing a relay server.
 */
class MeshP2pUdp(
    private val getLocalDeviceId: () -> String,
    private val getLocalMeshSecret: () -> String,
    private val getPeerSecrets: () -> List<String>,
    private val onVirtualRequest: ((method: String, path: String, headers: Map<String, String>, body: ByteArray, remoteIp: String) -> RudpVirtualResponse)? = null,
    private val preferredPort: Int = 51594,
    private val disablePublicRendezvous: Boolean = false,
    private val simulateDropRate: Double = 0.0
) {
    companion object {
        private val MAGIC = byteArrayOf(0x53, 0x56, 0x55, 0x31) // "SVU1"
        private const val PKT_PUNCH: Byte = 0x01
        private const val PKT_PUNCH_ACK: Byte = 0x02
        private const val PKT_REQ_FRAG: Byte = 0x10
        private const val PKT_RES_FRAG: Byte = 0x12
        private const val PKT_RES_NACK: Byte = 0x13
        private const val PKT_RES_ACK: Byte = 0x14

        private const val FRAG_PAYLOAD_SIZE = 1100
        private const val MAX_UDP_ENVELOPE_BYTES = 1024 * 1024
        private const val STUN_MAGIC_COOKIE = 0x2112a442
        private const val BEP15_PROTOCOL_ID = 0x41727101980L

        private val STUN_SERVERS = listOf(
            "stun.l.google.com" to 19302,
            "stun.cloudflare.com" to 3478
        )
        private val RENDEZVOUS_TRACKERS = listOf(
            "tracker.opentrackr.org" to 1337,
            "open.stealth.si" to 80,
            "tracker.torrent.eu.org" to 451,
            "exodus.desync.com" to 6969
        )

        fun deriveTag8(secret: String): ByteArray {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("svu-tag:v1:$secret".toByteArray(Charsets.UTF_8))
            return digest.copyOfRange(0, 8)
        }

        fun deriveRendezvousHash(namespace: String, secret: String): ByteArray {
            return MessageDigest.getInstance("SHA-256")
                .digest("svorrent-$namespace:v1:$secret".toByteArray(Charsets.UTF_8))
                .copyOfRange(0, 20)
        }

        fun packClearEnvelope(meta: JSONObject, body: ByteArray?): ByteArray {
            val metaBytes = meta.toString().toByteArray(Charsets.UTF_8)
            val bodyBytes = body ?: ByteArray(0)
            val out = ByteArray(4 + metaBytes.size + bodyBytes.size)
            ByteBuffer.wrap(out, 0, 4).putInt(metaBytes.size)
            System.arraycopy(metaBytes, 0, out, 4, metaBytes.size)
            if (bodyBytes.isNotEmpty()) System.arraycopy(bodyBytes, 0, out, 4 + metaBytes.size, bodyBytes.size)
            return out
        }

        fun unpackClearEnvelope(clear: ByteArray): Pair<JSONObject, ByteArray> {
            if (clear.size < 4) throw IllegalArgumentException("Malformed RUDP envelope")
            val metaLen = ByteBuffer.wrap(clear, 0, 4).int
            if (metaLen < 0 || 4 + metaLen > clear.size) throw IllegalArgumentException("Truncated RUDP envelope")
            val meta = JSONObject(String(clear, 4, metaLen, Charsets.UTF_8))
            val body = clear.copyOfRange(4 + metaLen, clear.size)
            return meta to body
        }

        fun parseStunBindingResponse(buf: ByteArray, len: Int, expectedTxId: ByteArray): Pair<String, Int>? {
            if (len < 20) return null
            val bb = ByteBuffer.wrap(buf, 0, len)
            val msgType = bb.short.toInt() and 0xFFFF
            val msgLen = bb.short.toInt() and 0xFFFF
            val cookie = bb.int
            if (msgType != 0x0101 || cookie != STUN_MAGIC_COOKIE) return null
            for (i in 0 until 12) {
                if (buf[8 + i] != expectedTxId[i]) return null
            }
            var offset = 20
            val end = min(len, 20 + msgLen)
            var fallback: Pair<String, Int>? = null
            while (offset + 4 <= end) {
                val attrType = ((buf[offset].toInt() and 0xFF) shl 8) or (buf[offset + 1].toInt() and 0xFF)
                val attrLen = ((buf[offset + 2].toInt() and 0xFF) shl 8) or (buf[offset + 3].toInt() and 0xFF)
                offset += 4
                if (offset + attrLen > end) break
                if ((attrType == 0x0020 || attrType == 0x0001) && attrLen >= 8 && (buf[offset + 1].toInt() and 0xFF) == 0x01) {
                    var port = ((buf[offset + 2].toInt() and 0xFF) shl 8) or (buf[offset + 3].toInt() and 0xFF)
                    val ip = ByteArray(4) { buf[offset + 4 + it] }
                    if (attrType == 0x0020) {
                        port = port xor (STUN_MAGIC_COOKIE ushr 16)
                        ip[0] = (ip[0].toInt() xor ((STUN_MAGIC_COOKIE ushr 24) and 0xFF)).toByte()
                        ip[1] = (ip[1].toInt() xor ((STUN_MAGIC_COOKIE ushr 16) and 0xFF)).toByte()
                        ip[2] = (ip[2].toInt() xor ((STUN_MAGIC_COOKIE ushr 8) and 0xFF)).toByte()
                        ip[3] = (ip[3].toInt() xor (STUN_MAGIC_COOKIE and 0xFF)).toByte()
                        val ipStr = ip.joinToString(".") { (it.toInt() and 0xFF).toString() }
                        return ipStr to port
                    }
                    val ipStr = ip.joinToString(".") { (it.toInt() and 0xFF).toString() }
                    fallback = ipStr to port
                }
                offset += (attrLen + 3) and 3.inv()
            }
            return fallback
        }
    }

    private val random = SecureRandom()
    private val started = AtomicBoolean(false)
    private var socket: DatagramSocket? = null
    @Volatile var localPort: Int = 0
        private set
    @Volatile var publicIp: String = ""
        private set
    @Volatile var publicPort: Int = 0
        private set

    private val workerPool = Executors.newCachedThreadPool()
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()

    private val punchedPeers = ConcurrentHashMap<String, UdpPeerEndpoint>()
    private val activePairingSecrets = ConcurrentHashMap<String, Pair<String, Long>>() // pairToken -> (secret, expiresAt)
    private val pendingStun = ConcurrentHashMap<String, PendingStun>()
    private val pendingBep15 = ConcurrentHashMap<Int, PendingBep15>()
    private val pendingPunches = ConcurrentHashMap<String, PendingPunch>()
    private val incomingReqs = ConcurrentHashMap<String, IncomingReqBuffer>()
    private val sentResponses = ConcurrentHashMap<String, SentResponseCache>()
    private val pendingCalls = ConcurrentHashMap<String, PendingCallState>()
    private val dnsCache = ConcurrentHashMap<String, Pair<InetAddress, Long>>()
    private val peerIdBytes: ByteArray = "-SV1012-${MeshProtocol.randomHex(6)}".take(20).toByteArray(Charsets.US_ASCII)

    private class PendingStun(val txId: ByteArray, val latch: CountDownLatch = CountDownLatch(1)) {
        @Volatile var result: Pair<String, Int>? = null
    }

    private class PendingBep15(val latch: CountDownLatch = CountDownLatch(1)) {
        @Volatile var data: ByteArray? = null
    }

    private class PendingPunch(val sentAt: Long, val latch: CountDownLatch = CountDownLatch(1)) {
        @Volatile var endpoint: UdpPeerEndpoint? = null
    }

    private class IncomingReqBuffer(
        val totalFrags: Int,
        val secret: String,
        val frags: Array<ByteArray?> = arrayOfNulls(totalFrags),
        var received: Int = 0,
        val createdAt: Long = System.currentTimeMillis()
    )

    private class SentResponseCache(
        val packets: List<ByteArray>,
        val createdAt: Long = System.currentTimeMillis()
    )

    private class PendingCallState(
        val reqIdBuf: ByteArray,
        val secret: String,
        val targetIp: InetAddress,
        val targetPort: Int,
        val reqPackets: List<ByteArray>,
        val latch: CountDownLatch = CountDownLatch(1)
    ) {
        @Volatile var totalFrags: Int = 0
        @Volatile var frags: Array<ByteArray?>? = null
        var receivedCount: Int = 0
        val lastPacketAt = AtomicLong(System.currentTimeMillis())
        var reqRetries: Int = 0
        @Volatile var result: RudpVirtualResponse? = null
        @Volatile var error: Throwable? = null
    }

    fun start(): Int {
        if (!started.compareAndSet(false, true)) return localPort
        var boundSocket: DatagramSocket? = null
        if (preferredPort > 0) {
            for (p in preferredPort until preferredPort + 8) {
                try {
                    boundSocket = DatagramSocket(null).apply {
                        reuseAddress = true
                        bind(InetSocketAddress("0.0.0.0", p))
                    }
                    break
                } catch (_: Exception) {
                }
            }
        }
        if (boundSocket == null) {
            boundSocket = DatagramSocket(0)
        }
        socket = boundSocket
        localPort = boundSocket.localPort

        // UDP receive loop
        workerPool.execute {
            val buf = ByteArray(2048)
            while (started.get() && !boundSocket.isClosed) {
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    boundSocket.receive(pkt)
                    val copy = pkt.data.copyOf(pkt.length)
                    val addr = pkt.address
                    val port = pkt.port
                    onPacket(copy, addr, port)
                } catch (_: Exception) {
                    if (!started.get() || boundSocket.isClosed) break
                }
            }
        }

        // Periodic NACK / retry / cleanup tick (100ms)
        scheduler.scheduleAtFixedRate({ runCatching { tickPendingCalls() } }, 100, 100, TimeUnit.MILLISECONDS)

        if (!disablePublicRendezvous) {
            workerPool.execute {
                runCatching {
                    refreshStun()
                    announceMeshRendezvous()
                }
            }
            scheduler.scheduleAtFixedRate({
                workerPool.execute {
                    runCatching {
                        refreshStun()
                        keepPunchedPeersAlive()
                    }
                }
            }, 22, 22, TimeUnit.SECONDS)
        }

        return localPort
    }

    fun stop() {
        if (!started.compareAndSet(true, false)) return
        runCatching { scheduler.shutdownNow() }
        runCatching { socket?.close() }
        socket = null
        localPort = 0
        for (call in pendingCalls.values) {
            call.error = IllegalStateException("P2P UDP stopped")
            call.latch.countDown()
        }
        pendingCalls.clear()
        runCatching { workerPool.shutdownNow() }
    }

    fun getPublicAddressString(): String {
        return if (publicIp.isNotEmpty() && publicPort > 0) "$publicIp:$publicPort" else ""
    }

    fun getPunchedPeer(deviceId: String): UdpPeerEndpoint? {
        val e = punchedPeers[deviceId] ?: return null
        return if (System.currentTimeMillis() - e.lastSeenAt <= 75_000L) e else null
    }

    fun registerDirectPeerEndpoint(deviceId: String, address: String) {
        val ep = MeshProtocol.parseSafeEndpoint(address) ?: return
        punchedPeers[deviceId] = UdpPeerEndpoint(deviceId, ep.hostname, ep.port, 10, System.currentTimeMillis())
    }

    private fun sendRaw(data: ByteArray, addr: InetAddress, port: Int) {
        val sock = socket ?: return
        if (sock.isClosed || port !in 1..65535) return
        if (simulateDropRate > 0.0 && data.size > 25 && data[4] == PKT_RES_FRAG && Math.random() < simulateDropRate) {
            return
        }
        runCatching { sock.send(DatagramPacket(data, data.size, addr, port)) }
    }

    private fun resolveHost(host: String): InetAddress {
        val now = System.currentTimeMillis()
        dnsCache[host]?.takeIf { now - it.second < 10 * 60 * 1000L }?.let { return it.first }
        val resolved = InetAddress.getByName(host)
        dnsCache[host] = resolved to now
        return resolved
    }

    fun refreshStun(): Pair<String, Int>? {
        if (disablePublicRendezvous || socket == null) return null
        for ((host, port) in STUN_SERVERS) {
            try {
                val addr = resolveHost(host)
                val txId = ByteArray(12).also { random.nextBytes(it) }
                val pkt = ByteArray(20)
                ByteBuffer.wrap(pkt).apply {
                    putShort(0x0001)
                    putShort(0)
                    putInt(STUN_MAGIC_COOKIE)
                    put(txId)
                }
                val txKey = MeshProtocol.bytesToHex(txId)
                val pending = PendingStun(txId)
                pendingStun[txKey] = pending
                sendRaw(pkt, addr, port)
                pending.latch.await(1800, TimeUnit.MILLISECONDS)
                pendingStun.remove(txKey)
                val res = pending.result
                if (res != null) {
                    publicIp = res.first
                    publicPort = res.second
                    return res
                }
            } catch (_: Throwable) {
            }
        }
        return null
    }

    fun announceRendezvousHash(infoHash: ByteArray, timeoutMs: Long = 2200L): List<Pair<String, Int>> {
        if (disablePublicRendezvous || socket == null) return emptyList()
        val annPort = if (publicPort > 0) publicPort else localPort
        if (annPort <= 0) return emptyList()

        val found = ConcurrentHashMap<String, Pair<String, Int>>()
        val latch = CountDownLatch(RENDEZVOUS_TRACKERS.size)
        for ((host, port) in RENDEZVOUS_TRACKERS) {
            workerPool.execute {
                try {
                    val addr = resolveHost(host)
                    // 1. BEP-15 connect
                    val tx1 = random.nextInt()
                    val connReq = ByteArray(16)
                    ByteBuffer.wrap(connReq).apply {
                        putLong(BEP15_PROTOCOL_ID)
                        putInt(0)
                        putInt(tx1)
                    }
                    val p1 = PendingBep15()
                    pendingBep15[tx1] = p1
                    sendRaw(connReq, addr, port)
                    p1.latch.await(timeoutMs, TimeUnit.MILLISECONDS)
                    pendingBep15.remove(tx1)
                    val cResp = p1.data
                    if (cResp != null && cResp.size >= 16 && ByteBuffer.wrap(cResp, 0, 4).int == 0) {
                        val connId = ByteBuffer.wrap(cResp, 8, 8).long

                        // 2. BEP-15 announce (98 bytes)
                        val tx2 = random.nextInt()
                        val ann = ByteArray(98)
                        ByteBuffer.wrap(ann).apply {
                            putLong(connId)
                            putInt(1)
                            putInt(tx2)
                            put(infoHash, 0, 20)
                            put(peerIdBytes, 0, 20)
                            putLong(0L)
                            putLong(0L)
                            putLong(0L)
                            putInt(2) // started
                            putInt(0) // sender IP
                            putInt(random.nextInt())
                            putInt(20) // num_want
                            putShort(annPort.toShort())
                        }
                        val p2 = PendingBep15()
                        pendingBep15[tx2] = p2
                        sendRaw(ann, addr, port)
                        p2.latch.await(timeoutMs, TimeUnit.MILLISECONDS)
                        pendingBep15.remove(tx2)
                        val aResp = p2.data
                        if (aResp != null && aResp.size >= 20 && ByteBuffer.wrap(aResp, 0, 4).int == 1) {
                            var off = 20
                            while (off + 6 <= aResp.size) {
                                val ip = "${aResp[off].toInt() and 0xFF}.${aResp[off + 1].toInt() and 0xFF}.${aResp[off + 2].toInt() and 0xFF}.${aResp[off + 3].toInt() and 0xFF}"
                                val p = ((aResp[off + 4].toInt() and 0xFF) shl 8) or (aResp[off + 5].toInt() and 0xFF)
                                if (p > 0 && !(ip == publicIp && p == publicPort)) {
                                    found["$ip:$p"] = ip to p
                                }
                                off += 6
                            }
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    latch.countDown()
                }
            }
        }
        latch.await(timeoutMs + 400L, TimeUnit.MILLISECONDS)
        return found.values.toList()
    }

    fun startPairingRendezvous(pairToken: String, secret: String, ttlMs: Long = 5 * 60 * 1000L) {
        if (disablePublicRendezvous || !started.get()) return
        val expiresAt = System.currentTimeMillis() + ttlMs
        activePairingSecrets[pairToken] = secret to expiresAt
        val hash = deriveRendezvousHash("pair", pairToken)
        val tag8 = deriveTag8(secret)

        workerPool.execute {
            if (publicIp.isEmpty()) runCatching { refreshStun() }
            while (started.get() && System.currentTimeMillis() < expiresAt && activePairingSecrets.containsKey(pairToken)) {
                val peers = runCatching { announceRendezvousHash(hash, 1800L) }.getOrElse { emptyList() }
                for ((ip, port) in peers) {
                    runCatching { punchWithSpray(InetAddress.getByName(ip), port, tag8) }
                }
                try { Thread.sleep(2500L) } catch (_: InterruptedException) { break }
            }
            activePairingSecrets.remove(pairToken)
        }
    }

    fun announceMeshRendezvous(): List<Pair<String, Int>> {
        if (disablePublicRendezvous || !started.get()) return emptyList()
        val secret = getLocalMeshSecret()
        if (secret.length < 32) return emptyList()
        val hash = deriveRendezvousHash("mesh-p2p", secret)
        val tag8 = deriveTag8(secret)
        val peers = announceRendezvousHash(hash)
        for ((ip, port) in peers) {
            runCatching { punchWithSpray(InetAddress.getByName(ip), port, tag8) }
        }
        return peers
    }

    private fun buildPunchPacket(type: Byte, tag8: ByteArray, nonce8: ByteArray, devId: String): ByteArray {
        val idBytes = devId.take(64).toByteArray(Charsets.UTF_8)
        val pkt = ByteArray(22 + idBytes.size)
        System.arraycopy(MAGIC, 0, pkt, 0, 4)
        pkt[4] = type
        System.arraycopy(tag8, 0, pkt, 5, 8)
        System.arraycopy(nonce8, 0, pkt, 13, 8)
        pkt[21] = idBytes.size.toByte()
        System.arraycopy(idBytes, 0, pkt, 22, idBytes.size)
        return pkt
    }

    private fun punchWithSpray(addr: InetAddress, port: Int, tag8: ByteArray) {
        val nonce = ByteArray(8).also { random.nextBytes(it) }
        val pkt = buildPunchPacket(PKT_PUNCH, tag8, nonce, getLocalDeviceId())
        sendRaw(pkt, addr, port)
        for (delta in intArrayOf(1, 2, 3, 4, -1)) {
            val p = port + delta
            if (p in 1024..65535) sendRaw(pkt, addr, p)
        }
    }

    private fun keepPunchedPeersAlive() {
        val secret = getLocalMeshSecret()
        if (secret.length < 32) return
        val tag8 = deriveTag8(secret)
        val now = System.currentTimeMillis()
        for ((id, ep) in punchedPeers) {
            if (now - ep.lastSeenAt > 90_000L) {
                punchedPeers.remove(id)
                continue
            }
            val pkt = buildPunchPacket(PKT_PUNCH, tag8, ByteArray(8).also { random.nextBytes(it) }, getLocalDeviceId())
            runCatching { sendRaw(pkt, InetAddress.getByName(ep.ip), ep.port) }
        }
    }

    fun punchToPeerBlocking(
        targetDeviceId: String = "",
        secret: String,
        directEndpoints: List<String> = emptyList(),
        rendezvousHash: ByteArray? = null,
        timeoutMs: Long = 7500L
    ): UdpPeerEndpoint {
        if (!started.get()) start()
        if (!disablePublicRendezvous && publicIp.isEmpty()) runCatching { refreshStun() }

        val tag8 = deriveTag8(secret)
        val targets = ConcurrentHashMap<String, Pair<String, Int>>()
        for (raw in directEndpoints) {
            MeshProtocol.parseSafeEndpoint(raw)?.let { targets[it.address] = it.hostname to it.port }
        }
        if (targetDeviceId.isNotEmpty()) {
            getPunchedPeer(targetDeviceId)?.let { targets[it.address] = it.ip to it.port }
        }

        val startTime = System.currentTimeMillis()
        val deadline = startTime + timeoutMs
        var lastTrackerAt = 0L
        val trackerInFlight = AtomicBoolean(false)

        while (System.currentTimeMillis() < deadline) {
            val now = System.currentTimeMillis()
            if (rendezvousHash != null && !disablePublicRendezvous &&
                (now - lastTrackerAt > 1800L || targets.isEmpty()) &&
                trackerInFlight.compareAndSet(false, true)
            ) {
                lastTrackerAt = now
                workerPool.execute {
                    try {
                        val found = runCatching { announceRendezvousHash(rendezvousHash, 1800L) }.getOrElse { emptyList() }
                        for ((ip, port) in found) targets["$ip:$port"] = ip to port
                    } finally {
                        trackerInFlight.set(false)
                    }
                }
            }

            val roundPending = ArrayList<Pair<String, PendingPunch>>()
            for ((ip, port) in targets.values.toList()) {
                val nonce = ByteArray(8).also { random.nextBytes(it) }
                val nKey = MeshProtocol.bytesToHex(nonce)
                val p = PendingPunch(System.currentTimeMillis())
                pendingPunches[nKey] = p
                roundPending.add(nKey to p)
                val pkt = buildPunchPacket(PKT_PUNCH, tag8, nonce, getLocalDeviceId())
                runCatching {
                    val addr = InetAddress.getByName(ip)
                    sendRaw(pkt, addr, port)
                }
            }

            val waitEnd = min(deadline, System.currentTimeMillis() + 380L)
            while (System.currentTimeMillis() < waitEnd) {
                for ((_, p) in roundPending) {
                    val ack = p.endpoint
                    if (ack != null) {
                        for ((k, _) in roundPending) pendingPunches.remove(k)
                        return ack
                    }
                }
                if (targetDeviceId.isNotEmpty()) {
                    val direct = getPunchedPeer(targetDeviceId)
                    if (direct != null && direct.lastSeenAt >= startTime) {
                        for ((k, _) in roundPending) pendingPunches.remove(k)
                        return direct
                    }
                }
                Thread.sleep(30L)
            }
            for ((k, _) in roundPending) pendingPunches.remove(k)
        }
        throw IllegalStateException("Direct P2P UDP hole-punching timed out")
    }

    fun requestPeerBlocking(
        targetDeviceId: String = "",
        secret: String,
        endpoint: UdpPeerEndpoint? = null,
        method: String = "GET",
        path: String = "/mesh/ping",
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Long = 15_000L
    ): RudpVirtualResponse {
        if (!started.get()) start()
        val resolved = endpoint
            ?: (if (targetDeviceId.isNotEmpty()) getPunchedPeer(targetDeviceId) else null)
            ?: punchToPeerBlocking(
                targetDeviceId = targetDeviceId,
                secret = secret,
                rendezvousHash = deriveRendezvousHash("mesh-p2p", secret),
                timeoutMs = min(timeoutMs, 6000L)
            )

        val targetAddr = InetAddress.getByName(resolved.ip)
        val reqIdBuf = ByteArray(8).also { random.nextBytes(it) }
        val reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        val tag8 = deriveTag8(secret)

        val meta = JSONObject().apply {
            put("method", method)
            put("path", path)
            put("headers", JSONObject(headers))
        }
        val clear = packClearEnvelope(meta, body)
        val cipher = MeshProtocol.encryptEnvelope(secret, clear, "svu-req:$reqIdHex")

        val totalFrags = max(1, ceil(cipher.size.toDouble() / FRAG_PAYLOAD_SIZE.toDouble()).toInt())
        val reqPackets = ArrayList<ByteArray>(totalFrags)
        for (i in 0 until totalFrags) {
            val start = i * FRAG_PAYLOAD_SIZE
            val end = min(cipher.size, start + FRAG_PAYLOAD_SIZE)
            val sliceLen = end - start
            val pkt = ByteArray(25 + sliceLen)
            System.arraycopy(MAGIC, 0, pkt, 0, 4)
            pkt[4] = PKT_REQ_FRAG
            System.arraycopy(reqIdBuf, 0, pkt, 5, 8)
            pkt[13] = ((i ushr 8) and 0xFF).toByte()
            pkt[14] = (i and 0xFF).toByte()
            pkt[15] = ((totalFrags ushr 8) and 0xFF).toByte()
            pkt[16] = (totalFrags and 0xFF).toByte()
            System.arraycopy(tag8, 0, pkt, 17, 8)
            System.arraycopy(cipher, start, pkt, 25, sliceLen)
            reqPackets.add(pkt)
        }

        val call = PendingCallState(reqIdBuf, secret, targetAddr, resolved.port, reqPackets)
        pendingCalls[reqIdHex] = call
        for (p in reqPackets) sendRaw(p, targetAddr, resolved.port)

        val completed = call.latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        pendingCalls.remove(reqIdHex)
        if (!completed) throw IllegalStateException("P2P UDP request timed out (${timeoutMs}ms)")
        call.error?.let { throw it }
        return call.result ?: throw IllegalStateException("Empty P2P UDP response")
    }

    private fun tickPendingCalls() {
        val now = System.currentTimeMillis()
        for ((_, call) in pendingCalls) {
            val idle = now - call.lastPacketAt.get()
            if (call.totalFrags == 0) {
                if (idle >= 550L && call.reqRetries < 6) {
                    call.reqRetries++
                    call.lastPacketAt.set(now)
                    for (p in call.reqPackets) sendRaw(p, call.targetIp, call.targetPort)
                }
                continue
            }
            val arr = call.frags ?: continue
            if (idle >= 90L && call.receivedCount < call.totalFrags) {
                val missing = ArrayList<Int>()
                synchronized(call) {
                    for (i in 0 until call.totalFrags) {
                        if (arr[i] == null) {
                            missing.add(i)
                            if (missing.size >= 240) break
                        }
                    }
                }
                if (missing.isNotEmpty()) {
                    val nack = ByteArray(15 + missing.size * 4)
                    System.arraycopy(MAGIC, 0, nack, 0, 4)
                    nack[4] = PKT_RES_NACK
                    System.arraycopy(call.reqIdBuf, 0, nack, 5, 8)
                    nack[13] = ((missing.size ushr 8) and 0xFF).toByte()
                    nack[14] = (missing.size and 0xFF).toByte()
                    val bb = ByteBuffer.wrap(nack, 15, missing.size * 4)
                    for (idx in missing) bb.putInt(idx)
                    sendRaw(nack, call.targetIp, call.targetPort)
                    call.lastPacketAt.set(now)
                }
            }
        }
        // Prune old server caches
        incomingReqs.entries.removeIf { now - it.value.createdAt > 15_000L }
        sentResponses.entries.removeIf { now - it.value.createdAt > 25_000L }
    }

    private fun onPacket(msg: ByteArray, addr: InetAddress, port: Int) {
        if (msg.size < 5) return

        // 1. Svorrent-RUDP ("SVU1")
        if (msg[0] == MAGIC[0] && msg[1] == MAGIC[1] && msg[2] == MAGIC[2] && msg[3] == MAGIC[3]) {
            when (msg[4]) {
                PKT_PUNCH -> handlePunch(msg, addr, port)
                PKT_PUNCH_ACK -> handlePunchAck(msg, addr, port)
                PKT_REQ_FRAG -> handleReqFrag(msg, addr, port)
                PKT_RES_FRAG -> handleResFrag(msg)
                PKT_RES_NACK -> handleResNack(msg, addr, port)
                PKT_RES_ACK -> handleResAck(msg)
            }
            return
        }

        // 2. STUN Binding Success
        if (msg.size >= 20 && ByteBuffer.wrap(msg, 4, 4).int == STUN_MAGIC_COOKIE) {
            val txKey = MeshProtocol.bytesToHex(msg.copyOfRange(8, 20))
            val pending = pendingStun[txKey]
            if (pending != null) {
                val parsed = parseStunBindingResponse(msg, msg.size, pending.txId)
                if (parsed != null) {
                    pending.result = parsed
                    pending.latch.countDown()
                }
            }
            return
        }

        // 3. BEP-15 UDP tracker response
        if (msg.size >= 16) {
            val action = ByteBuffer.wrap(msg, 0, 4).int
            if (action == 0 || action == 1) {
                val txId = ByteBuffer.wrap(msg, 4, 4).int
                pendingBep15[txId]?.let { p ->
                    p.data = msg
                    p.latch.countDown()
                }
            }
        }
    }

    private fun secretMatchingTag(tag8: ByteArray): String? {
        val local = getLocalMeshSecret()
        if (local.length >= 32 && deriveTag8(local).contentEquals(tag8)) return local
        for (s in getPeerSecrets()) {
            if (s.length >= 32 && deriveTag8(s).contentEquals(tag8)) return s
        }
        val now = System.currentTimeMillis()
        for ((_, pair) in activePairingSecrets) {
            if (pair.second > now && deriveTag8(pair.first).contentEquals(tag8)) return pair.first
        }
        return null
    }

    private fun handlePunch(msg: ByteArray, addr: InetAddress, port: Int) {
        if (msg.size < 22) return
        val tag8 = msg.copyOfRange(5, 13)
        val nonce8 = msg.copyOfRange(13, 21)
        val idLen = msg[21].toInt() and 0xFF
        if (22 + idLen > msg.size) return
        if (secretMatchingTag(tag8) == null) return

        val remoteId = String(msg, 22, idLen, Charsets.UTF_8)
        val ip = addr.hostAddress ?: return
        if (remoteId.isNotEmpty() && remoteId != getLocalDeviceId()) {
            punchedPeers[remoteId] = UdpPeerEndpoint(
                deviceId = remoteId,
                ip = ip,
                port = port,
                rttMs = punchedPeers[remoteId]?.rttMs ?: 25,
                lastSeenAt = System.currentTimeMillis()
            )
        }
        val ack = buildPunchPacket(PKT_PUNCH_ACK, tag8, nonce8, getLocalDeviceId())
        sendRaw(ack, addr, port)
    }

    private fun handlePunchAck(msg: ByteArray, addr: InetAddress, port: Int) {
        if (msg.size < 22) return
        val nonce8 = msg.copyOfRange(13, 21)
        val idLen = msg[21].toInt() and 0xFF
        if (22 + idLen > msg.size) return
        val remoteId = String(msg, 22, idLen, Charsets.UTF_8)
        val ip = addr.hostAddress ?: return
        val nKey = MeshProtocol.bytesToHex(nonce8)
        val pending = pendingPunches[nKey]
        val rtt = if (pending != null) max(1, (System.currentTimeMillis() - pending.sentAt).toInt()) else 25
        val ep = UdpPeerEndpoint(remoteId, ip, port, rtt, System.currentTimeMillis())
        if (remoteId.isNotEmpty() && remoteId != getLocalDeviceId()) {
            punchedPeers[remoteId] = ep
        }
        if (pending != null) {
            pending.endpoint = ep
            pending.latch.countDown()
        }
    }

    private fun handleReqFrag(msg: ByteArray, addr: InetAddress, port: Int) {
        val handler = onVirtualRequest ?: return
        if (msg.size < 25) return
        val reqIdBuf = msg.copyOfRange(5, 13)
        val reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        val fragIdx = ((msg[13].toInt() and 0xFF) shl 8) or (msg[14].toInt() and 0xFF)
        val totalFrags = ((msg[15].toInt() and 0xFF) shl 8) or (msg[16].toInt() and 0xFF)
        val tag8 = msg.copyOfRange(17, 25)
        val payload = msg.copyOfRange(25, msg.size)

        if (totalFrags <= 0 || totalFrags > 1000 || fragIdx >= totalFrags) return
        val secret = secretMatchingTag(tag8) ?: return

        sentResponses[reqIdHex]?.let { cached ->
            sendPacedFragments(cached.packets, addr, port)
            return
        }

        val entry = incomingReqs.computeIfAbsent(reqIdHex) { IncomingReqBuffer(totalFrags, secret) }
        val assembled: ByteArray? = synchronized(entry) {
            if (entry.frags[fragIdx] == null) {
                entry.frags[fragIdx] = payload
                entry.received++
            }
            if (entry.received < entry.totalFrags) {
                null
            } else {
                val totalLen = entry.frags.sumOf { it?.size ?: 0 }
                val out = ByteArray(totalLen)
                var pos = 0
                for (f in entry.frags) {
                    if (f != null) {
                        System.arraycopy(f, 0, out, pos, f.size)
                        pos += f.size
                    }
                }
                out
            }
        }
        if (assembled == null) return
        incomingReqs.remove(reqIdHex)

        workerPool.execute {
            try {
                val clear = MeshProtocol.decryptEnvelope(secret, assembled, "svu-req:$reqIdHex")
                val (meta, body) = unpackClearEnvelope(clear)
                val hdrs = HashMap<String, String>()
                meta.optJSONObject("headers")?.let { hObj ->
                    val keys = hObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        hdrs[k.lowercase(Locale.US)] = hObj.optString(k, "")
                    }
                }
                val resp = handler.invoke(
                    meta.optString("method", "GET"),
                    meta.optString("path", "/"),
                    hdrs,
                    body,
                    "p2p:${addr.hostAddress ?: ""}:$port"
                )
                val respBody = if (resp.body.size > MAX_UDP_ENVELOPE_BYTES) resp.body.copyOf(MAX_UDP_ENVELOPE_BYTES) else resp.body
                val respMeta = JSONObject().apply {
                    put("status", resp.status)
                    put("headers", JSONObject(resp.headers))
                }
                val respClear = packClearEnvelope(respMeta, respBody)
                val respCipher = MeshProtocol.encryptEnvelope(secret, respClear, "svu-res:$reqIdHex")
                val respTotal = max(1, ceil(respCipher.size.toDouble() / FRAG_PAYLOAD_SIZE.toDouble()).toInt())
                val packets = ArrayList<ByteArray>(respTotal)
                for (i in 0 until respTotal) {
                    val s = i * FRAG_PAYLOAD_SIZE
                    val e = min(respCipher.size, s + FRAG_PAYLOAD_SIZE)
                    val pkt = ByteArray(21 + (e - s))
                    System.arraycopy(MAGIC, 0, pkt, 0, 4)
                    pkt[4] = PKT_RES_FRAG
                    System.arraycopy(reqIdBuf, 0, pkt, 5, 8)
                    ByteBuffer.wrap(pkt, 13, 8).apply {
                        putInt(i)
                        putInt(respTotal)
                    }
                    System.arraycopy(respCipher, s, pkt, 21, e - s)
                    packets.add(pkt)
                }
                sentResponses[reqIdHex] = SentResponseCache(packets)
                sendPacedFragments(packets, addr, port)
            } catch (_: Throwable) {
            }
        }
    }

    private fun sendPacedFragments(packets: List<ByteArray>, addr: InetAddress, port: Int) {
        if (packets.size <= 24) {
            for (p in packets) sendRaw(p, addr, port)
            return
        }
        workerPool.execute {
            var idx = 0
            while (idx < packets.size && started.get()) {
                val end = min(packets.size, idx + 16)
                while (idx < end) {
                    sendRaw(packets[idx], addr, port)
                    idx++
                }
                if (idx < packets.size) {
                    try { Thread.sleep(2L) } catch (_: InterruptedException) { break }
                }
            }
        }
    }

    private fun handleResFrag(msg: ByteArray) {
        if (msg.size < 21) return
        val reqIdHex = MeshProtocol.bytesToHex(msg.copyOfRange(5, 13))
        val call = pendingCalls[reqIdHex] ?: return
        val bb = ByteBuffer.wrap(msg, 13, 8)
        val fragIdx = bb.int
        val totalFrags = bb.int
        if (totalFrags <= 0 || totalFrags > 2000 || fragIdx < 0 || fragIdx >= totalFrags) return

        val assembled: ByteArray? = synchronized(call) {
            if (call.totalFrags == 0) {
                call.totalFrags = totalFrags
                call.frags = arrayOfNulls(totalFrags)
            }
            if (totalFrags != call.totalFrags) return@synchronized null
            val arr = call.frags ?: return@synchronized null
            call.lastPacketAt.set(System.currentTimeMillis())
            if (arr[fragIdx] == null) {
                arr[fragIdx] = msg.copyOfRange(21, msg.size)
                call.receivedCount++
            }
            if (call.receivedCount < call.totalFrags) {
                null
            } else {
                val totalLen = arr.sumOf { it?.size ?: 0 }
                val out = ByteArray(totalLen)
                var pos = 0
                for (f in arr) {
                    if (f != null) {
                        System.arraycopy(f, 0, out, pos, f.size)
                        pos += f.size
                    }
                }
                out
            }
        }

        if (assembled != null) {
            val ack = ByteArray(13)
            System.arraycopy(MAGIC, 0, ack, 0, 4)
            ack[4] = PKT_RES_ACK
            System.arraycopy(call.reqIdBuf, 0, ack, 5, 8)
            sendRaw(ack, call.targetIp, call.targetPort)

            try {
                val clear = MeshProtocol.decryptEnvelope(call.secret, assembled, "svu-res:$reqIdHex")
                val (meta, body) = unpackClearEnvelope(clear)
                val hdrs = HashMap<String, String>()
                meta.optJSONObject("headers")?.let { hObj ->
                    val keys = hObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        hdrs[k.lowercase(Locale.US)] = hObj.optString(k, "")
                    }
                }
                call.result = RudpVirtualResponse(meta.optInt("status", 200), hdrs, body)
            } catch (t: Throwable) {
                call.error = t
            } finally {
                call.latch.countDown()
            }
        }
    }

    private fun handleResNack(msg: ByteArray, addr: InetAddress, port: Int) {
        if (msg.size < 15) return
        val reqIdHex = MeshProtocol.bytesToHex(msg.copyOfRange(5, 13))
        val cached = sentResponses[reqIdHex] ?: return
        val count = ((msg[13].toInt() and 0xFF) shl 8) or (msg[14].toInt() and 0xFF)
        val resend = ArrayList<ByteArray>()
        var off = 15
        for (i in 0 until count) {
            if (off + 4 > msg.size) break
            val idx = ByteBuffer.wrap(msg, off, 4).int
            off += 4
            if (idx in cached.packets.indices) resend.add(cached.packets[idx])
        }
        sendPacedFragments(resend, addr, port)
    }

    private fun handleResAck(msg: ByteArray) {
        if (msg.size < 13) return
        val reqIdHex = MeshProtocol.bytesToHex(msg.copyOfRange(5, 13))
        sentResponses.remove(reqIdHex)
    }
}
