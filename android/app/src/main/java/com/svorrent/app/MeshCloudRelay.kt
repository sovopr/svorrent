package com.svorrent.app

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

data class CloudBrokerSpec(
    val id: String,
    val host: String,
    val port: Int
)

/**
 * Pure-JVM zero-config outbound TLS Blind E2EE Cloud Relay (MQTT 3.1.1 over TLS 1.3).
 * 100% binary wire-compatible with backend/lib/mesh-cloud-relay.js so Android on 5G CGNAT
 * connects seamlessly to Mac/Windows Desktop behind Campus/Enterprise Wi-Fi & Firewalls.
 */
class MeshCloudRelay(
    private val getLocalDeviceId: () -> String,
    private val getLocalMeshSecret: () -> String,
    private val getPeerSecrets: () -> List<String>,
    private val resolvePeerSecret: (String) -> String?,
    private val onVirtualRequest: ((method: String, path: String, headers: Map<String, String>, body: ByteArray, remoteIp: String) -> RudpVirtualResponse)? = null,
    private val brokers: List<CloudBrokerSpec> = DEFAULT_BROKERS,
    private val disabled: Boolean = false,
    private val customSocketFactory: ((String, Int) -> Socket)? = null,
    private val onConnectionStateChanged: (() -> Unit)? = null,
    private val pingIntervalMs: Long = 18_000L,
    private val pongTimeoutMs: Long = 9_000L,
    private val maxIdleMs: Long = 40_000L,
    private val watchdogIntervalMs: Long = 5_000L
) {
    companion object {
        private val MAGIC = byteArrayOf(0x53, 0x56, 0x43, 0x31) // "SVC1"
        private const val KIND_REQ: Byte = 0x01
        private const val KIND_RES: Byte = 0x02
        private const val MAX_SLICE_BYTES = 96 * 1024
        private const val MAX_TOTAL_CHUNKS = 48
        private const val MAX_ENVELOPE_BODY = 4 * 1024 * 1024

        val DEFAULT_BROKERS = listOf(
            CloudBrokerSpec("hivemq", "broker.hivemq.com", 8883),
            CloudBrokerSpec("emqx", "broker.emqx.io", 8883)
        )

        fun deriveTopicHash(namespace: String, secret: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("sv-cloud-$namespace:v1:$secret".toByteArray(Charsets.UTF_8))
            return MeshProtocol.bytesToHex(digest).take(24)
        }

        private fun encodeMqttVarInt(value: Int): ByteArray {
            val out = ByteArrayOutputStream(4)
            var v = value
            do {
                var b = v % 128
                v /= 128
                if (v > 0) b = b or 128
                out.write(b)
            } while (v > 0)
            return out.toByteArray()
        }

        private fun encodeMqttStr(s: String): ByteArray {
            val bytes = s.toByteArray(Charsets.UTF_8)
            val out = ByteArray(2 + bytes.size)
            out[0] = ((bytes.size ushr 8) and 0xFF).toByte()
            out[1] = (bytes.size and 0xFF).toByte()
            System.arraycopy(bytes, 0, out, 2, bytes.size)
            return out
        }

        private fun buildMqttPacket(headerByte: Int, body: ByteArray): ByteArray {
            val varLen = encodeMqttVarInt(body.size)
            val out = ByteArray(1 + varLen.size + body.size)
            out[0] = headerByte.toByte()
            System.arraycopy(varLen, 0, out, 1, varLen.size)
            System.arraycopy(body, 0, out, 1 + varLen.size, body.size)
            return out
        }

        private fun buildConnectPacket(clientId: String, keepAliveSec: Int = 30): ByteArray {
            val cid = encodeMqttStr(clientId)
            val body = ByteArray(10 + cid.size)
            body[0] = 0x00; body[1] = 0x04
            body[2] = 0x4D; body[3] = 0x51; body[4] = 0x54; body[5] = 0x54 // "MQTT"
            body[6] = 0x04 // 3.1.1
            body[7] = 0x02 // CleanSession
            body[8] = ((keepAliveSec ushr 8) and 0xFF).toByte()
            body[9] = (keepAliveSec and 0xFF).toByte()
            System.arraycopy(cid, 0, body, 10, cid.size)
            return buildMqttPacket(0x10, body)
        }

        private fun buildSubscribePacket(packetId: Int, topic: String): ByteArray {
            val t = encodeMqttStr(topic)
            val body = ByteArray(2 + t.size + 1)
            body[0] = ((packetId ushr 8) and 0xFF).toByte()
            body[1] = (packetId and 0xFF).toByte()
            System.arraycopy(t, 0, body, 2, t.size)
            body[2 + t.size] = 0x00
            return buildMqttPacket(0x82, body)
        }

        private fun buildUnsubscribePacket(packetId: Int, topic: String): ByteArray {
            val t = encodeMqttStr(topic)
            val body = ByteArray(2 + t.size)
            body[0] = ((packetId ushr 8) and 0xFF).toByte()
            body[1] = (packetId and 0xFF).toByte()
            System.arraycopy(t, 0, body, 2, t.size)
            return buildMqttPacket(0xA2, body)
        }

        private fun buildPublishPacket(topic: String, payload: ByteArray): ByteArray {
            val t = encodeMqttStr(topic)
            val body = ByteArray(t.size + payload.size)
            System.arraycopy(t, 0, body, 0, t.size)
            System.arraycopy(payload, 0, body, t.size, payload.size)
            return buildMqttPacket(0x30, body)
        }

        private val PINGREQ = byteArrayOf(0xC0.toByte(), 0x00)

        fun encodeCloudFrames(kind: Byte, reqIdBuf: ByteArray, fromDeviceId: String, cipherBuf: ByteArray): List<ByteArray> {
            val fromBytes = fromDeviceId.take(64).toByteArray(Charsets.UTF_8)
            val totalChunks = max(1, ceil(cipherBuf.size.toDouble() / MAX_SLICE_BYTES.toDouble()).toInt())
            val frames = ArrayList<ByteArray>(totalChunks)
            for (i in 0 until totalChunks) {
                val start = i * MAX_SLICE_BYTES
                val end = min(cipherBuf.size, start + MAX_SLICE_BYTES)
                val sliceLen = end - start
                val frame = ByteArray(18 + fromBytes.size + sliceLen)
                System.arraycopy(MAGIC, 0, frame, 0, 4)
                frame[4] = kind
                System.arraycopy(reqIdBuf, 0, frame, 5, 8)
                frame[13] = ((i ushr 8) and 0xFF).toByte()
                frame[14] = (i and 0xFF).toByte()
                frame[15] = ((totalChunks ushr 8) and 0xFF).toByte()
                frame[16] = (totalChunks and 0xFF).toByte()
                frame[17] = fromBytes.size.toByte()
                System.arraycopy(fromBytes, 0, frame, 18, fromBytes.size)
                System.arraycopy(cipherBuf, start, frame, 18 + fromBytes.size, sliceLen)
                frames.add(frame)
            }
            return frames
        }

        data class DecodedCloudFrame(
            val kind: Byte,
            val reqIdBuf: ByteArray,
            val reqIdHex: String,
            val chunkIdx: Int,
            val totalChunks: Int,
            val fromDeviceId: String,
            val payload: ByteArray
        )

        fun decodeCloudFrame(buf: ByteArray): DecodedCloudFrame? {
            if (buf.size < 18) return null
            if (buf[0] != MAGIC[0] || buf[1] != MAGIC[1] || buf[2] != MAGIC[2] || buf[3] != MAGIC[3]) return null
            val kind = buf[4]
            val reqIdBuf = buf.copyOfRange(5, 13)
            val reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
            val chunkIdx = ((buf[13].toInt() and 0xFF) shl 8) or (buf[14].toInt() and 0xFF)
            val totalChunks = ((buf[15].toInt() and 0xFF) shl 8) or (buf[16].toInt() and 0xFF)
            val fromLen = buf[17].toInt() and 0xFF
            if (totalChunks <= 0 || totalChunks > MAX_TOTAL_CHUNKS || chunkIdx >= totalChunks) return null
            if (18 + fromLen > buf.size) return null
            val fromId = String(buf, 18, fromLen, Charsets.UTF_8)
            val payload = buf.copyOfRange(18 + fromLen, buf.size)
            return DecodedCloudFrame(kind, reqIdBuf, reqIdHex, chunkIdx, totalChunks, fromId, payload)
        }
    }

    private val random = SecureRandom()
    private val started = AtomicBoolean(false)
    private val workerPool = Executors.newCachedThreadPool()
    private val scheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor()

    private val connections = ArrayList<BrokerConnection>()
    private val activeMeshTopics = ConcurrentHashMap.newKeySet<String>()
    @Volatile private var lastSubscribeAt: Long = 0L
    @Volatile private var lastPingTickAt: Long = 0L
    private val pairingListeners = ConcurrentHashMap<String, PairingListenerState>()
    private val pendingCalls = ConcurrentHashMap<String, PendingCall>()
    private val incomingReqs = ConcurrentHashMap<String, IncomingAssembly>()

    private data class PairingListenerState(
        val topic: String,
        val pHash: String,
        val secret: String,
        val expiresAt: Long
    )

    private class PendingCall(
        val secret: String,
        val latch: CountDownLatch = CountDownLatch(1)
    ) {
        @Volatile var totalChunks: Int = 0
        @Volatile var chunks: Array<ByteArray?>? = null
        var received: Int = 0
        @Volatile var result: RudpVirtualResponse? = null
        @Volatile var error: Throwable? = null
    }

    private class IncomingAssembly(
        val totalChunks: Int,
        val chunks: Array<ByteArray?> = arrayOfNulls(totalChunks),
        var received: Int = 0,
        val createdAt: Long = System.currentTimeMillis()
    )

    private inner class BrokerConnection(val spec: CloudBrokerSpec) {
        @Volatile var connected: Boolean = false
        @Volatile var lastRxAt: Long = 0L
        @Volatile var awaitingPongSince: Long = 0L
        private val stopped = AtomicBoolean(false)
        private val forceFastReconnect = AtomicBoolean(false)
        private val writeLock = Any()
        private val packetIdGen = AtomicInteger(1)
        private val subscriptions = ConcurrentHashMap.newKeySet<String>()
        @Volatile private var socket: Socket? = null
        @Volatile private var output: OutputStream? = null
        @Volatile private var loopThread: Thread? = null
        @Volatile private var connectLatch = CountDownLatch(1)

        fun start() {
            stopped.set(false)
            workerPool.execute { connectionLoop() }
        }

        fun stop() {
            stopped.set(true)
            val wasConnected = connected
            connected = false
            awaitingPongSince = 0L
            runCatching { socket?.close() }
            socket = null
            output = null
            loopThread?.interrupt()
            connectLatch.countDown()
            if (wasConnected) runCatching { onConnectionStateChanged?.invoke() }
        }

        fun forceReconnect() {
            if (stopped.get() || !started.get()) return
            val wasConnected = connected
            connected = false
            awaitingPongSince = 0L
            forceFastReconnect.set(true)
            runCatching { socket?.close() }
            socket = null
            output = null
            loopThread?.interrupt()
            if (wasConnected) runCatching { onConnectionStateChanged?.invoke() }
        }

        fun waitConnected(timeoutMs: Long): Boolean {
            if (connected) return true
            runCatching { connectLatch.await(timeoutMs, TimeUnit.MILLISECONDS) }
            return connected
        }

        private fun nextPid(): Int = (packetIdGen.getAndIncrement() and 0x7FFF).coerceAtLeast(1)

        private fun writeBytes(bytes: ByteArray): Boolean {
            synchronized(writeLock) {
                val out = output ?: return false
                return try {
                    out.write(bytes)
                    out.flush()
                    true
                } catch (_: Throwable) {
                    forceReconnect()
                    false
                }
            }
        }

        fun subscribe(topic: String) {
            subscriptions.add(topic)
            if (connected) writeBytes(buildSubscribePacket(nextPid(), topic))
        }

        fun ensureSubscribed(topic: String): Boolean {
            if (!subscriptions.add(topic)) return false
            if (connected) writeBytes(buildSubscribePacket(nextPid(), topic))
            return true
        }

        fun unsubscribe(topic: String) {
            subscriptions.remove(topic)
            if (connected) writeBytes(buildUnsubscribePacket(nextPid(), topic))
        }

        fun publish(topic: String, payload: ByteArray): Boolean {
            if (!connected) return false
            return writeBytes(buildPublishPacket(topic, payload))
        }

        fun sendPing() {
            if (!connected) return
            if (awaitingPongSince == 0L) awaitingPongSince = System.currentTimeMillis()
            writeBytes(PINGREQ)
        }

        fun checkWatchdog(now: Long) {
            if (!connected) return
            val pongTimedOut = awaitingPongSince > 0L && (now - awaitingPongSince) >= pongTimeoutMs
            val idleTimedOut = lastRxAt > 0L && (now - lastRxAt) >= maxIdleMs
            if (pongTimedOut || idleTimedOut) {
                forceReconnect()
            }
        }

        private fun connectionLoop() {
            loopThread = Thread.currentThread()
            var backoffMs = 1500L
            while (!stopped.get() && started.get()) {
                var sock: Socket? = null
                try {
                    connectLatch = CountDownLatch(1)
                    val factory = customSocketFactory
                    sock = if (factory != null) {
                        factory.invoke(spec.host, spec.port)
                    } else {
                        val raw = Socket()
                        raw.connect(InetSocketAddress(spec.host, spec.port), 8000)
                        raw.soTimeout = 35_000
                        val sslFactory = SSLSocketFactory.getDefault() as SSLSocketFactory
                        val s = sslFactory.createSocket(raw, spec.host, spec.port, true) as SSLSocket
                        val sslParams = s.sslParameters
                        sslParams.endpointIdentificationAlgorithm = "HTTPS"
                        s.sslParameters = sslParams
                        s.startHandshake()
                        s
                    }
                    socket = sock
                    output = sock.getOutputStream()
                    val input = BufferedInputStream(sock.getInputStream(), 32 * 1024)

                    val cid = "sv-${MeshProtocol.randomHex(8)}"
                    if (!writeBytes(buildConnectPacket(cid, 30))) throw IllegalStateException("Write CONNECT failed")

                    while (!stopped.get() && started.get() && !sock.isClosed) {
                        val hdrByte = input.read()
                        if (hdrByte == -1) break
                        lastRxAt = System.currentTimeMillis()
                        awaitingPongSince = 0L
                        var mult = 1
                        var remLen = 0
                        var digits = 0
                        var okVar = false
                        while (digits < 4) {
                            val b = input.read()
                            if (b == -1) break
                            remLen += (b and 127) * mult
                            digits++
                            if ((b and 128) == 0) {
                                okVar = true
                                break
                            }
                            mult *= 128
                        }
                        if (!okVar || remLen > 512 * 1024) break

                        val body = ByteArray(remLen)
                        var readOff = 0
                        while (readOff < remLen) {
                            val n = input.read(body, readOff, remLen - readOff)
                            if (n <= 0) break
                            readOff += n
                        }
                        if (readOff < remLen) break

                        val pktType = (hdrByte ushr 4) and 0x0F
                        if (pktType == 2) {
                            // CONNACK
                            if (body.size >= 2 && body[1].toInt() == 0) {
                                lastRxAt = System.currentTimeMillis()
                                awaitingPongSince = 0L
                                connected = true
                                backoffMs = 1500L
                                forceFastReconnect.set(false)
                                var subOk = true
                                for (t in subscriptions) {
                                    if (!writeBytes(buildSubscribePacket(nextPid(), t))) {
                                        subOk = false
                                        break
                                    }
                                }
                                if (!subOk) break
                                connectLatch.countDown()
                                runCatching { onConnectionStateChanged?.invoke() }
                            } else {
                                break
                            }
                        } else if (pktType == 13) {
                            // PINGRESP (already cleared awaitingPongSince & updated lastRxAt)
                        } else if (pktType == 3) {
                            // PUBLISH
                            if (body.size >= 2) {
                                val tLen = ((body[0].toInt() and 0xFF) shl 8) or (body[1].toInt() and 0xFF)
                                val qos = (hdrByte ushr 1) and 0x03
                                val payloadOff = 2 + tLen + if (qos > 0) 2 else 0
                                if (payloadOff <= body.size) {
                                    val topic = String(body, 2, tLen, Charsets.UTF_8)
                                    val payload = body.copyOfRange(payloadOff, body.size)
                                    onBrokerMessage(this, topic, payload)
                                }
                            }
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    val wasConnected = connected
                    connected = false
                    awaitingPongSince = 0L
                    output = null
                    runCatching { sock?.close() }
                    socket = null
                    if (wasConnected) runCatching { onConnectionStateChanged?.invoke() }
                }

                if (!stopped.get() && started.get()) {
                    val fast = forceFastReconnect.getAndSet(false)
                    val sleepMs = if (fast) {
                        backoffMs = 1500L
                        250L
                    } else {
                        backoffMs
                    }
                    try {
                        Thread.sleep(sleepMs)
                    } catch (_: InterruptedException) {
                        if (stopped.get() || !started.get()) break
                    }
                    if (!fast) {
                        backoffMs = min(20_000L, (backoffMs * 1.7).toLong())
                    }
                }
            }
        }
    }

    fun start() {
        if (disabled || !started.compareAndSet(false, true)) return
        synchronized(connections) {
            connections.clear()
            for (b in brokers) {
                connections.add(BrokerConnection(b))
            }
        }
        refreshSubscriptions()
        for (c in snapshotConnections()) c.start()
        lastPingTickAt = System.currentTimeMillis()

        scheduler.scheduleAtFixedRate({
            runCatching {
                val now = System.currentTimeMillis()
                val conns = snapshotConnections()
                for (c in conns) c.checkWatchdog(now)
                if (now - lastPingTickAt >= pingIntervalMs) {
                    lastPingTickAt = now
                    for (c in conns) c.sendPing()
                }
                incomingReqs.entries.removeIf { now - it.value.createdAt > 15_000L }
                for ((tok, st) in pairingListeners) {
                    if (st.expiresAt <= now) {
                        for (c in conns) c.unsubscribe(st.topic)
                        pairingListeners.remove(tok)
                    }
                }
            }
        }, watchdogIntervalMs, watchdogIntervalMs, TimeUnit.MILLISECONDS)
    }

    fun onNetworkChanged() {
        if (disabled || !started.get()) return
        forceReconnectAll()
    }

    fun forceReconnectAll() {
        if (!started.get()) return
        for (c in snapshotConnections()) c.forceReconnect()
    }

    fun reconnectStaleOrAll(maxIdleMs: Long = 10_000L) {
        if (!started.get()) return
        val now = System.currentTimeMillis()
        val conns = snapshotConnections()
        val stale = conns.filter { !it.connected || it.awaitingPongSince > 0L || (now - it.lastRxAt) >= maxIdleMs }
        val targets = if (stale.isNotEmpty()) stale else conns
        for (c in targets) c.forceReconnect()
    }

    fun waitForFreshConnection(timeoutMs: Long = 3500L): Boolean {
        return waitForAnyConnected(timeoutMs).isNotEmpty()
    }

    fun stop() {
        if (!started.compareAndSet(true, false)) return
        runCatching { scheduler.shutdownNow() }
        for (c in snapshotConnections()) c.stop()
        synchronized(connections) { connections.clear() }
        for (call in pendingCalls.values) {
            call.error = IllegalStateException("Cloud relay stopped")
            call.latch.countDown()
        }
        pendingCalls.clear()
        pairingListeners.clear()
        incomingReqs.clear()
        activeMeshTopics.clear()
        runCatching { workerPool.shutdownNow() }
    }

    private fun snapshotConnections(): List<BrokerConnection> = synchronized(connections) { connections.toList() }

    fun isConnected(): Boolean = snapshotConnections().any { it.connected }

    fun refreshSubscriptions() {
        if (disabled) return
        val localId = getLocalDeviceId()
        if (localId.isEmpty()) return
        val secrets = LinkedHashSet<String>()
        val localSecret = getLocalMeshSecret()
        if (localSecret.length >= 32) secrets.add(localSecret)
        for (s in getPeerSecrets()) {
            if (s.length >= 32) secrets.add(s)
        }

        val desired = HashSet<String>()
        for (s in secrets) {
            val mHash = deriveTopicHash("mesh", s)
            desired.add("sv1/m/$mHash/$localId/req")
            desired.add("sv1/m/$mHash/$localId/res")
        }

        val conns = snapshotConnections()
        for (old in activeMeshTopics.toList()) {
            if (old !in desired) {
                for (c in conns) c.unsubscribe(old)
                activeMeshTopics.remove(old)
            }
        }
        var addedAny = false
        for (t in desired) {
            if (activeMeshTopics.add(t)) addedAny = true
            for (c in conns) {
                if (c.ensureSubscribed(t)) addedAny = true
            }
        }
        if (addedAny) lastSubscribeAt = System.currentTimeMillis()
    }

    fun startPairingListener(pairToken: String, secret: String, ttlMs: Long = 5 * 60 * 1000L) {
        if (disabled) return
        if (!started.get()) start()
        val pHash = deriveTopicHash("pair", pairToken)
        val reqTopic = "sv1/p/$pHash/req"
        pairingListeners[pairToken] = PairingListenerState(reqTopic, pHash, secret, System.currentTimeMillis() + ttlMs)
        for (c in snapshotConnections()) c.subscribe(reqTopic)
    }

    private fun waitForAnyConnected(timeoutMs: Long): List<BrokerConnection> {
        if (!started.get()) start()
        val conns = snapshotConnections()
        val already = conns.filter { it.connected }
        if (already.isNotEmpty()) return already

        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val ready = snapshotConnections().filter { it.connected }
            if (ready.isNotEmpty()) return ready
            try { Thread.sleep(100L) } catch (_: InterruptedException) { break }
        }
        return snapshotConnections().filter { it.connected }
    }

    fun pairOverCloudBlocking(
        pairToken: String,
        secret: String,
        bodyBytes: ByteArray,
        timeoutMs: Long = 8500L
    ): RudpVirtualResponse {
        if (disabled) throw IllegalStateException("Cloud relay disabled")
        val ready = waitForAnyConnected(min(timeoutMs, 4500L))
        if (ready.isEmpty()) throw IllegalStateException("Cloud relay brokers unreachable")

        val pHash = deriveTopicHash("pair", pairToken)
        val reqIdBuf = ByteArray(8).also { random.nextBytes(it) }
        val reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)
        val reqTopic = "sv1/p/$pHash/req"
        val resTopic = "sv1/p/$pHash/res/$reqIdHex"

        val allConns = snapshotConnections()
        for (c in allConns) c.subscribe(resTopic)
        try { Thread.sleep(220L) } catch (_: InterruptedException) {}

        return try {
            sendAndAwaitBlocking(
                reqIdBuf = reqIdBuf,
                reqIdHex = reqIdHex,
                secret = secret,
                reqTopic = reqTopic,
                method = "POST",
                path = "/mesh/pair/accept",
                headers = mapOf("content-type" to "application/json"),
                body = bodyBytes,
                timeoutMs = timeoutMs
            )
        } finally {
            for (c in snapshotConnections()) c.unsubscribe(resTopic)
        }
    }

    fun requestPeerBlocking(
        targetDeviceId: String,
        secret: String,
        method: String = "GET",
        path: String = "/mesh/ping",
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Long = 15_000L
    ): RudpVirtualResponse {
        if (disabled) throw IllegalStateException("Cloud relay disabled")
        val ready = waitForAnyConnected(min(timeoutMs, 4500L))
        if (ready.isEmpty()) throw IllegalStateException("Cloud relay brokers unreachable")

        refreshSubscriptions()
        val sinceSub = System.currentTimeMillis() - lastSubscribeAt
        if (sinceSub in 0 until 320L) {
            try { Thread.sleep(320L - sinceSub) } catch (_: InterruptedException) {}
        }
        val mHash = deriveTopicHash("mesh", secret)
        val reqTopic = "sv1/m/$mHash/$targetDeviceId/req"
        val reqIdBuf = ByteArray(8).also { random.nextBytes(it) }
        val reqIdHex = MeshProtocol.bytesToHex(reqIdBuf)

        return sendAndAwaitBlocking(
            reqIdBuf = reqIdBuf,
            reqIdHex = reqIdHex,
            secret = secret,
            reqTopic = reqTopic,
            method = method,
            path = path,
            headers = headers,
            body = body,
            timeoutMs = timeoutMs
        )
    }

    private fun sendAndAwaitBlocking(
        reqIdBuf: ByteArray,
        reqIdHex: String,
        secret: String,
        reqTopic: String,
        method: String,
        path: String,
        headers: Map<String, String>,
        body: ByteArray?,
        timeoutMs: Long
    ): RudpVirtualResponse {
        val ready = snapshotConnections()
            .filter { it.connected }
            .sortedByDescending { it.lastRxAt }
        if (ready.isEmpty()) throw IllegalStateException("No cloud relay broker connected")

        val meta = JSONObject().apply {
            put("method", method)
            put("path", path)
            put("headers", JSONObject(headers))
        }
        val clear = MeshP2pUdp.packClearEnvelope(meta, body)
        val cipher = MeshProtocol.encryptEnvelope(secret, clear, "svc-req:$reqIdHex")
        val frames = encodeCloudFrames(KIND_REQ, reqIdBuf, getLocalDeviceId(), cipher)

        val call = PendingCall(secret)
        pendingCalls[reqIdHex] = call

        fun publishAll(broker: BrokerConnection): Boolean {
            for (f in frames) {
                if (!broker.publish(reqTopic, f)) return false
            }
            return true
        }

        val primary = ready[0]
        val primaryOk = publishAll(primary)
        var backupSent = false
        if (!primaryOk && ready.size > 1) {
            backupSent = true
            publishAll(ready[1])
        }

        val failoverFuture = if (!backupSent && ready.size > 1) {
            val backup = ready[1]
            val failoverDelay = min(if (frames.size == 1) 1400L else 2400L, timeoutMs / 2)
            scheduler.schedule({
                val cur = pendingCalls[reqIdHex]
                if (cur != null && cur.received == 0) {
                    publishAll(backup)
                }
            }, failoverDelay, TimeUnit.MILLISECONDS)
        } else {
            null
        }

        val ok = call.latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        failoverFuture?.cancel(false)
        pendingCalls.remove(reqIdHex)
        if (!ok) throw IllegalStateException("Cloud relay request timed out (${timeoutMs}ms)")
        call.error?.let { throw it }
        return call.result ?: throw IllegalStateException("Empty cloud relay response")
    }

    private fun onBrokerMessage(conn: BrokerConnection, topic: String, payload: ByteArray) {
        val frame = decodeCloudFrame(payload) ?: return
        if (frame.kind == KIND_RES) {
            handleResFrame(frame)
            return
        }
        if (frame.kind == KIND_REQ && onVirtualRequest != null) {
            handleReqFrame(conn, topic, frame)
        }
    }

    private fun handleResFrame(frame: DecodedCloudFrame) {
        val call = pendingCalls[frame.reqIdHex] ?: return
        val assembled: ByteArray? = synchronized(call) {
            if (call.totalChunks == 0) {
                call.totalChunks = frame.totalChunks
                call.chunks = arrayOfNulls(frame.totalChunks)
            }
            if (frame.totalChunks != call.totalChunks) return@synchronized null
            val arr = call.chunks ?: return@synchronized null
            if (arr[frame.chunkIdx] == null) {
                arr[frame.chunkIdx] = frame.payload
                call.received++
            }
            if (call.received < call.totalChunks) {
                null
            } else {
                val totalLen = arr.sumOf { it?.size ?: 0 }
                val out = ByteArray(totalLen)
                var pos = 0
                for (c in arr) {
                    if (c != null) {
                        System.arraycopy(c, 0, out, pos, c.size)
                        pos += c.size
                    }
                }
                out
            }
        }
        if (assembled != null) {
            try {
                val clear = MeshProtocol.decryptEnvelope(call.secret, assembled, "svc-res:${frame.reqIdHex}")
                val (meta, body) = MeshP2pUdp.unpackClearEnvelope(clear)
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

    private fun resolveTopicAuth(topic: String, fromDeviceId: String): Pair<String, (String) -> String>? {
        if (topic.startsWith("sv1/p/")) {
            val now = System.currentTimeMillis()
            for (st in pairingListeners.values) {
                if (st.topic == topic && st.expiresAt > now) {
                    return st.secret to { reqIdHex: String -> "sv1/p/${st.pHash}/res/$reqIdHex" }
                }
            }
            return null
        }
        if (topic.startsWith("sv1/m/")) {
            val parts = topic.split("/")
            val mHash = parts.getOrNull(2) ?: return null
            val peerSec = resolvePeerSecret(fromDeviceId)
            if (peerSec != null && deriveTopicHash("mesh", peerSec) == mHash) {
                return peerSec to { _: String -> "sv1/m/$mHash/$fromDeviceId/res" }
            }
            val localSec = getLocalMeshSecret()
            if (localSec.length >= 32 && deriveTopicHash("mesh", localSec) == mHash) {
                return localSec to { _: String -> "sv1/m/$mHash/$fromDeviceId/res" }
            }
        }
        return null
    }

    private fun handleReqFrame(conn: BrokerConnection, topic: String, frame: DecodedCloudFrame) {
        val handler = onVirtualRequest ?: return
        val (secret, replyTopicFn) = resolveTopicAuth(topic, frame.fromDeviceId) ?: return
        val key = "${conn.spec.id}:${frame.reqIdHex}"
        val entry = incomingReqs.computeIfAbsent(key) { IncomingAssembly(frame.totalChunks) }
        val assembled: ByteArray? = synchronized(entry) {
            if (frame.totalChunks != entry.totalChunks) return@synchronized null
            if (entry.chunks[frame.chunkIdx] == null) {
                entry.chunks[frame.chunkIdx] = frame.payload
                entry.received++
            }
            if (entry.received < entry.totalChunks) {
                null
            } else {
                val totalLen = entry.chunks.sumOf { it?.size ?: 0 }
                val out = ByteArray(totalLen)
                var pos = 0
                for (c in entry.chunks) {
                    if (c != null) {
                        System.arraycopy(c, 0, out, pos, c.size)
                        pos += c.size
                    }
                }
                out
            }
        }
        if (assembled == null) return
        incomingReqs.remove(key)

        workerPool.execute {
            try {
                val clear = MeshProtocol.decryptEnvelope(secret, assembled, "svc-req:${frame.reqIdHex}")
                val (meta, body) = MeshP2pUdp.unpackClearEnvelope(clear)
                val hdrs = HashMap<String, String>()
                meta.optJSONObject("headers")?.let { hObj ->
                    val keys = hObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        hdrs[k.lowercase(Locale.US)] = hObj.optString(k, "")
                    }
                }
                val reqPath = meta.optString("path", "/")
                val resp = handler.invoke(
                    meta.optString("method", "GET"),
                    reqPath,
                    hdrs,
                    body,
                    "cloud"
                )
                val bodyToSend = if (resp.body.size > MAX_ENVELOPE_BODY) resp.body.copyOf(MAX_ENVELOPE_BODY) else resp.body
                val respMeta = JSONObject().apply {
                    put("status", resp.status)
                    put("headers", JSONObject(resp.headers))
                }
                val respClear = MeshP2pUdp.packClearEnvelope(respMeta, bodyToSend)
                val respCipher = MeshProtocol.encryptEnvelope(secret, respClear, "svc-res:${frame.reqIdHex}")
                val outFrames = encodeCloudFrames(KIND_RES, frame.reqIdBuf, getLocalDeviceId(), respCipher)
                val replyTopic = replyTopicFn(frame.reqIdHex)
                for (f in outFrames) conn.publish(replyTopic, f)
                if (reqPath == "/mesh/pair/accept" && resp.status in 200..299) {
                    refreshSubscriptions()
                }
            } catch (_: Throwable) {
            }
        }
    }
}
