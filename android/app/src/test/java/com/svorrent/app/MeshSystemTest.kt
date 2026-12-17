package com.svorrent.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class MeshSystemTest {

    @Test
    fun qrEncoderProducesValidMatrixAndFinderPatterns() {
        val uri = "svorrent://pair?v=1&d=abcdef1234567890abcdef1234567890&n=MacBook+Pro&p=macos" +
            "&m=11112222333344445555666677778888&k=" + "a".repeat(64) +
            "&t=" + "b".repeat(32) + "&a=192.168.1.42:51590"
        val qr = MeshQrEncoder.encode(uri)
        assertTrue(qr.version in 7..14)
        assertEquals(17 + qr.version * 4, qr.size)
        assertEquals(qr.size, qr.modules.size)

        val s = qr.size
        for (i in 0 until 7) {
            assertTrue(qr.modules[0][i])
            assertTrue(qr.modules[6][i])
            assertTrue(qr.modules[0][s - 7 + i])
            assertTrue(qr.modules[s - 7][i])
        }
        for (i in 8 until s - 8) {
            assertEquals(i % 2 == 0, qr.modules[6][i])
            assertEquals(i % 2 == 0, qr.modules[i][6])
        }
    }

    @Test
    fun hmacAuthSignsVerifiesAndRejectsTamperingOrExpiry() {
        val secret = "0123456789abcdef".repeat(4)
        val now = 1_765_000_000_000L
        val headers = MeshProtocol.createAuthHeaders(
            secret = secret,
            method = "GET",
            path = "/mesh/catalog",
            deviceId = "dev_android_01",
            nowMs = now
        )

        val (ok, id) = MeshProtocol.verifyAuthHeaders(
            headers = headers,
            method = "GET",
            path = "/mesh/catalog",
            resolveSecret = { if (it == "dev_android_01") secret else null },
            nowMs = now + 2000L
        )
        assertTrue(ok)
        assertEquals("dev_android_01", id)

        // Tampered path fails
        val (badPath, _) = MeshProtocol.verifyAuthHeaders(
            headers = headers,
            method = "GET",
            path = "/mesh/media/other",
            resolveSecret = { secret },
            nowMs = now + 2000L
        )
        assertFalse(badPath)

        // Expired timestamp fails
        val (expired, _) = MeshProtocol.verifyAuthHeaders(
            headers = headers,
            method = "GET",
            path = "/mesh/catalog",
            resolveSecret = { secret },
            nowMs = now + 10 * 60 * 1000L
        )
        assertFalse(expired)
    }

    @Test
    fun aes256GcmEnvelopeMatchesNodeWireLayoutAndRejectsTampering() {
        val secret = "f".repeat(64)
        val plain = "Interstellar.2014.4K.Remux.mkv|secret-media-chunk".toByteArray(Charsets.UTF_8)
        val aad = "devA:devB:req123:req"
        val frame = MeshProtocol.encryptEnvelope(secret, plain, aad)

        // Layout must be 12-byte IV + 16-byte GCM tag + ciphertext (exact same size as plaintext)
        assertEquals(28 + plain.size, frame.size)
        assertFalse(String(frame, Charsets.ISO_8859_1).contains("Interstellar"))

        val decrypted = MeshProtocol.decryptEnvelope(secret, frame, aad)
        assertArrayEquals(plain, decrypted)

        // Flip 1 bit -> must throw AEADBadTagException
        val tampered = frame.copyOf()
        tampered[tampered.size - 1] = (tampered[tampered.size - 1].toInt() xor 1).toByte()
        var failed = false
        try {
            MeshProtocol.decryptEnvelope(secret, tampered, aad)
        } catch (_: Exception) {
            failed = true
        }
        assertTrue(failed)
    }

    @Test
    fun endpointValidatorAndRangeParserHandleValidAndUnsafeInputs() {
        val lan = MeshProtocol.parseSafeEndpoint("192.168.1.42:51590")
        assertNotNull(lan)
        assertEquals("192.168.1.42:51590", lan!!.address)
        assertTrue(lan.isPrivateLan)

        assertNull(MeshProtocol.parseSafeEndpoint("file:///etc/passwd"))
        assertNull(MeshProtocol.parseSafeEndpoint("http://user:pass@192.168.1.42:51590"))
        assertNull(MeshProtocol.parseSafeEndpoint("192.168.1.42:99999"))

        val r1 = MeshProtocol.parseHttpRange("bytes=0-99", 1000L)
        assertEquals(0L, r1?.start)
        assertEquals(99L, r1?.end)
        assertEquals(100L, r1?.chunkSize)

        val rSuffix = MeshProtocol.parseHttpRange("bytes=-250", 1000L)
        assertEquals(750L, rSuffix?.start)
        assertEquals(999L, rSuffix?.end)

        assertNull(MeshProtocol.parseHttpRange("bytes=2000-3000", 1000L))
    }

    @Test
    fun pairingPayloadParsesBothQrUriAndSv1Code() {
        val uri = "svorrent://pair?v=1&d=dev_mac_01&n=MacBook+Pro&p=macos&m=mesh_1234567890ab" +
            "&k=" + "c".repeat(64) + "&t=tok_999&a=192.168.1.10:51590,172.20.10.2:51590" +
            "&u=103.169.236.163:62535&r=https%3A%2F%2Frelay.example.com%3A51595"
        val sv1 = "SV1-" + Base64.getUrlEncoder().withoutPadding().encodeToString(uri.toByteArray(Charsets.UTF_8))

        val p1 = MeshProtocol.parsePairingInput(uri)
        val p2 = MeshProtocol.parsePairingInput(sv1)

        assertEquals("dev_mac_01", p1.deviceId)
        assertEquals("MacBook Pro", p1.deviceName)
        assertEquals(2, p1.lanAddresses.size)
        assertEquals("103.169.236.163:62535", p1.publicUdpAddress)
        assertEquals("https://relay.example.com:51595", p1.relayUrl)
        assertEquals(p1, p2)
    }

    @Test
    fun streamPlannerSelectsDirectLanBufferedWanAndAutoFitHls() {
        val lan = MeshProtocol.computeStreamPlan(
            fileSize = 12L * 1024 * 1024 * 1024,
            mediaBitrateBps = 15_000_000L,
            durationSec = 7200,
            probe = MeshBandwidthProbe("lan", 2, 300_000_000L, 0.02, true),
            requestedQuality = "auto"
        )
        assertEquals("direct-lan", lan.mode)

        val slowWanAuto = MeshProtocol.computeStreamPlan(
            fileSize = 60L * 1024 * 1024 * 1024,
            mediaBitrateBps = 65_000_000L,
            durationSec = 7200,
            probe = MeshBandwidthProbe("relay", 140, 8_000_000L, 0.15, true),
            requestedQuality = "auto"
        )
        assertEquals("hls-transcode", slowWanAuto.mode)
        assertEquals("1080p", slowWanAuto.preset)

        val midCloudAuto = MeshProtocol.computeStreamPlan(
            fileSize = 40L * 1024 * 1024 * 1024,
            mediaBitrateBps = 45_000_000L,
            durationSec = 7200,
            probe = MeshBandwidthProbe("cloud", 160, 3_000_000L, 0.1, true),
            requestedQuality = "auto"
        )
        assertEquals("hls-transcode", midCloudAuto.mode)
        assertEquals("720p", midCloudAuto.preset)

        val fastWan = MeshProtocol.computeStreamPlan(
            fileSize = 8L * 1024 * 1024 * 1024,
            mediaBitrateBps = 10_000_000L,
            durationSec = 6000,
            probe = MeshBandwidthProbe("relay", 180, 25_000_000L, 0.3, true),
            requestedQuality = "auto"
        )
        assertEquals("direct-buffered", fastWan.mode)
        assertEquals(6, fastWan.concurrency)
    }

    @Test
    fun qrEncoderRoundTripsThroughZxingCameraDecoderAndPaddedRowStride() {
        val uri = "svorrent://pair?v=1&d=dev_mac_roundtrip&n=MacBook+Pro&p=macos&m=mesh_abcdef1234567890" +
            "&k=" + "e".repeat(64) + "&t=" + "1".repeat(32) + "&a=192.168.1.42:51590"
        val qr = MeshQrEncoder.encode(uri)

        // Render QR matrix to a crisp grayscale luminance frame (scale = 6px/module, quiet zone = 4 modules)
        val quiet = 4
        val scale = 6
        val side = (qr.size + quiet * 2) * scale
        val tight = ByteArray(side * side) { 0xF0.toByte() }
        for (r in 0 until qr.size) {
            for (c in 0 until qr.size) {
                if (qr.modules[r][c]) {
                    val y0 = (r + quiet) * scale
                    val x0 = (c + quiet) * scale
                    for (dy in 0 until scale) {
                        for (dx in 0 until scale) {
                            tight[(y0 + dy) * side + (x0 + dx)] = 0x10.toByte()
                        }
                    }
                }
            }
        }

        val decoded = QrFrameDecoder.decodeLuminance(tight, side, side)
        assertEquals(uri, decoded)
        assertTrue(QrFrameDecoder.isSvorrentPairingText(decoded))
        assertFalse(QrFrameDecoder.isSvorrentPairingText("https://example.com/unrelated"))

        // Simulate Samsung/Pixel camera sensor with 32 bytes of trailing rowStride padding
        val rowStride = side + 32
        val padded = ByteArray(rowStride * side) { 0x77.toByte() }
        for (row in 0 until side) {
            System.arraycopy(tight, row * side, padded, row * rowStride, side)
        }
        val extracted = QrFrameDecoder.extractTightLuminance(padded, side, side, rowStride, pixelStride = 1)
        assertEquals(uri, QrFrameDecoder.decodeLuminance(extracted, side, side))
    }

    @Test
    fun pairingErrorDiagnosticExplainsMobileDataVsWifiClearly() {
        val mobileErr = MeshProtocol.formatPairingUnreachableError(
            targetDeviceName = "MacBook Pro",
            targetLanAddresses = listOf("10.29.35.104:51590"),
            localLanAddresses = emptyList(),
            hasRelayConfigured = false,
            rawCause = "failed to connect to /10.29.35.104"
        )
        assertTrue(mobileErr.contains("mobile data"))
        assertTrue(mobileErr.contains("Direct P2P UDP"))
        assertTrue(mobileErr.contains("10.29.35.104:51590"))

        val wifiErr = MeshProtocol.formatPairingUnreachableError(
            targetDeviceName = "MacBook Pro",
            targetLanAddresses = listOf("10.29.35.104:51590"),
            localLanAddresses = listOf("192.168.1.25:51590"),
            hasRelayConfigured = false,
            rawCause = "connect timed out"
        )
        assertTrue(wifiErr.contains("192.168.1.25"))
        assertTrue(wifiErr.contains("Direct P2P UDP"))
        assertTrue(wifiErr.contains("Hotspot"))
    }

    @Test
    fun p2pUdpHolePunchAndReliableTransferSurvivePacketLoss() {
        val sharedSecret = "d".repeat(64)
        val payload = ByteArray(256 * 1024) { idx -> ((idx * 31 + 17) and 0xFF).toByte() }
        val expectedHash = MeshProtocol.bytesToHex(
            java.security.MessageDigest.getInstance("SHA-256").digest(payload)
        )

        val host = MeshP2pUdp(
            getLocalDeviceId = { "dev_mac_host" },
            getLocalMeshSecret = { sharedSecret },
            getPeerSecrets = { listOf(sharedSecret) },
            onVirtualRequest = { method, path, _, _, _ ->
                if (method == "GET" && path == "/mesh/media/sample") {
                    RudpVirtualResponse(
                        status = 206,
                        headers = mapOf("Content-Type" to "application/octet-stream"),
                        body = payload
                    )
                } else {
                    RudpVirtualResponse(404, emptyMap(), ByteArray(0))
                }
            },
            preferredPort = 0,
            disablePublicRendezvous = true,
            simulateDropRate = 0.10
        )
        val client = MeshP2pUdp(
            getLocalDeviceId = { "dev_android_client" },
            getLocalMeshSecret = { sharedSecret },
            getPeerSecrets = { listOf(sharedSecret) },
            preferredPort = 0,
            disablePublicRendezvous = true
        )

        try {
            val hostPort = host.start()
            client.start()
            assertTrue(hostPort in 1..65535)

            val punched = client.punchToPeerBlocking(
                targetDeviceId = "dev_mac_host",
                secret = sharedSecret,
                directEndpoints = listOf("127.0.0.1:$hostPort"),
                timeoutMs = 3000L
            )
            assertEquals("dev_mac_host", punched.deviceId)
            assertEquals(hostPort, punched.port)

            val resp = client.requestPeerBlocking(
                targetDeviceId = "dev_mac_host",
                secret = sharedSecret,
                endpoint = punched,
                method = "GET",
                path = "/mesh/media/sample",
                timeoutMs = 10_000L
            )
            assertEquals(206, resp.status)
            assertEquals(payload.size, resp.body.size)
            val actualHash = MeshProtocol.bytesToHex(
                java.security.MessageDigest.getInstance("SHA-256").digest(resp.body)
            )
            assertEquals(expectedHash, actualHash)

            // Verify RFC 5389 STUN XOR-MAPPED-ADDRESS decoding (103.169.236.163:62535)
            val txId = ByteArray(12) { (it + 1).toByte() }
            val cookie = 0x2112a442
            val stun = java.nio.ByteBuffer.allocate(32).apply {
                putShort(0x0101)
                putShort(12)
                putInt(cookie)
                put(txId)
                putShort(0x0020)
                putShort(8)
                put(0)
                put(1)
                putShort((62535 xor (cookie ushr 16)).toShort())
                put((103 xor ((cookie ushr 24) and 0xFF)).toByte())
                put((169 xor ((cookie ushr 16) and 0xFF)).toByte())
                put((236 xor ((cookie ushr 8) and 0xFF)).toByte())
                put((163 xor (cookie and 0xFF)).toByte())
            }.array()
            val mapped = MeshP2pUdp.parseStunBindingResponse(stun, stun.size, txId)
            assertEquals("103.169.236.163" to 62535, mapped)
        } finally {
            client.stop()
            host.stop()
        }
    }

    @Test
    fun cloudRelayEncodesMultiChunkFramesAndTransfersEndToEndEncrypted() {
        val secret = "9".repeat(64)
        val topicHash = MeshCloudRelay.deriveTopicHash("pair", "tok_123")
        assertEquals(24, topicHash.length)

        // Verify multi-chunk SVC1 frame encode/decode across 220 KB ciphertext (> 2 x 96 KB slices)
        val reqId = ByteArray(8) { (it + 10).toByte() }
        val rawCipher = ByteArray(220 * 1024) { ((it * 13 + 7) and 0xFF).toByte() }
        val frames = MeshCloudRelay.encodeCloudFrames(0x02, reqId, "dev_mac_01", rawCipher)
        assertEquals(3, frames.size)
        val reassembled = java.io.ByteArrayOutputStream()
        for (i in frames.indices) {
            val dec = MeshCloudRelay.decodeCloudFrame(frames[i])
            assertNotNull(dec)
            assertEquals(i, dec!!.chunkIdx)
            assertEquals(3, dec.totalChunks)
            assertEquals("dev_mac_01", dec.fromDeviceId)
            reassembled.write(dec.payload)
        }
        assertArrayEquals(rawCipher, reassembled.toByteArray())

        // Verify full loopback MQTT 3.1.1 broker E2EE pairing + 200 KB binary range transfer
        val brokerServer = java.net.ServerSocket(0, 16, java.net.InetAddress.getByName("127.0.0.1"))
        val brokerPort = brokerServer.localPort
        val brokerPool = java.util.concurrent.Executors.newCachedThreadPool()
        val subsBySocket = java.util.concurrent.ConcurrentHashMap<java.net.Socket, MutableSet<String>>()
        val brokerRunning = java.util.concurrent.atomic.AtomicBoolean(true)

        fun encodeVarInt(n: Int): ByteArray {
            val out = java.io.ByteArrayOutputStream()
            var v = n
            do {
                var b = v % 128
                v /= 128
                if (v > 0) b = b or 128
                out.write(b)
            } while (v > 0)
            return out.toByteArray()
        }

        brokerPool.execute {
            while (brokerRunning.get()) {
                val sock = try { brokerServer.accept() } catch (_: Exception) { break }
                subsBySocket[sock] = java.util.concurrent.ConcurrentHashMap.newKeySet()
                brokerPool.execute {
                    try {
                        val inp = java.io.BufferedInputStream(sock.getInputStream())
                        val out = sock.getOutputStream()
                        while (brokerRunning.get() && !sock.isClosed) {
                            val hdr = inp.read()
                            if (hdr == -1) break
                            var mult = 1
                            var remLen = 0
                            var eof = false
                            while (true) {
                                val b = inp.read()
                                if (b == -1) { eof = true; break }
                                remLen += (b and 127) * mult
                                if ((b and 128) == 0) break
                                mult *= 128
                            }
                            if (eof) break
                            val body = ByteArray(remLen)
                            var off = 0
                            while (off < remLen) {
                                val n = inp.read(body, off, remLen - off)
                                if (n <= 0) { eof = true; break }
                                off += n
                            }
                            if (eof) break
                            val type = (hdr ushr 4) and 0x0F
                            if (type == 1) {
                                synchronized(out) { out.write(byteArrayOf(0x20, 0x02, 0x00, 0x00)); out.flush() }
                            } else if (type == 8) {
                                val tLen = ((body[2].toInt() and 0xFF) shl 8) or (body[3].toInt() and 0xFF)
                                val topic = String(body, 4, tLen, Charsets.UTF_8)
                                subsBySocket[sock]?.add(topic)
                                synchronized(out) { out.write(byteArrayOf(0x90.toByte(), 0x03, body[0], body[1], 0x00)); out.flush() }
                            } else if (type == 10) {
                                val tLen = ((body[2].toInt() and 0xFF) shl 8) or (body[3].toInt() and 0xFF)
                                val topic = String(body, 4, tLen, Charsets.UTF_8)
                                subsBySocket[sock]?.remove(topic)
                                synchronized(out) { out.write(byteArrayOf(0xB0.toByte(), 0x02, body[0], body[1])); out.flush() }
                            } else if (type == 3) {
                                val tLen = ((body[0].toInt() and 0xFF) shl 8) or (body[1].toInt() and 0xFF)
                                val topic = String(body, 2, tLen, Charsets.UTF_8)
                                val varLen = encodeVarInt(body.size)
                                val pkt = ByteArray(1 + varLen.size + body.size)
                                pkt[0] = 0x30
                                System.arraycopy(varLen, 0, pkt, 1, varLen.size)
                                System.arraycopy(body, 0, pkt, 1 + varLen.size, body.size)
                                for ((s, topics) in subsBySocket) {
                                    if (topic in topics && !s.isClosed) {
                                        runCatching {
                                            val so = s.getOutputStream()
                                            synchronized(so) { so.write(pkt); so.flush() }
                                        }
                                    }
                                }
                            } else if (type == 12) {
                                synchronized(out) { out.write(byteArrayOf(0xD0.toByte(), 0x00)); out.flush() }
                            }
                        }
                    } catch (_: Throwable) {
                    } finally {
                        subsBySocket.remove(sock)
                        runCatching { sock.close() }
                    }
                }
            }
        }

        val payload = ByteArray(200 * 1024) { ((it * 19 + 3) and 0xFF).toByte() }
        val mockSpecs = listOf(CloudBrokerSpec("mock", "127.0.0.1", brokerPort))
        val plainSocket: (String, Int) -> java.net.Socket = { h, p -> java.net.Socket(h, p) }

        val host = MeshCloudRelay(
            getLocalDeviceId = { "dev_mac_host" },
            getLocalMeshSecret = { secret },
            getPeerSecrets = { listOf(secret) },
            resolvePeerSecret = { secret },
            onVirtualRequest = { method, path, _, _, _ ->
                if (method == "POST" && path == "/mesh/pair/accept") {
                    RudpVirtualResponse(200, mapOf("content-type" to "application/json"), """{"ok":true}""".toByteArray())
                } else if (method == "GET" && path == "/mesh/media/movie1") {
                    RudpVirtualResponse(206, mapOf("content-type" to "application/octet-stream"), payload)
                } else {
                    RudpVirtualResponse(404, emptyMap(), ByteArray(0))
                }
            },
            brokers = mockSpecs,
            customSocketFactory = plainSocket
        )
        val client = MeshCloudRelay(
            getLocalDeviceId = { "dev_android_phone" },
            getLocalMeshSecret = { secret },
            getPeerSecrets = { listOf(secret) },
            resolvePeerSecret = { secret },
            brokers = mockSpecs,
            customSocketFactory = plainSocket
        )

        try {
            host.start()
            client.start()
            Thread.sleep(300L)
            assertTrue(host.isConnected())
            assertTrue(client.isConnected())

            host.startPairingListener("pair_tok_xyz", secret, 60_000L)
            Thread.sleep(150L)

            val pairResp = client.pairOverCloudBlocking(
                pairToken = "pair_tok_xyz",
                secret = secret,
                bodyBytes = """{"pairToken":"pair_tok_xyz"}""".toByteArray(),
                timeoutMs = 5000L
            )
            assertEquals(200, pairResp.status)
            assertTrue(String(pairResp.body, Charsets.UTF_8).contains("\"ok\":true"))

            val mediaResp = client.requestPeerBlocking(
                targetDeviceId = "dev_mac_host",
                secret = secret,
                method = "GET",
                path = "/mesh/media/movie1",
                timeoutMs = 8000L
            )
            assertEquals(206, mediaResp.status)
            assertArrayEquals(payload, mediaResp.body)
        } finally {
            client.stop()
            host.stop()
            brokerRunning.set(false)
            runCatching { brokerServer.close() }
            runCatching { brokerPool.shutdownNow() }
        }
    }

    @Test
    fun cloudRelayWatchdogReconnectsHalfOpenBroker() {
        val secret = MeshProtocol.randomHex(32)
        val brokerServer = java.net.ServerSocket(0)
        val brokerPort = brokerServer.localPort
        val brokerRunning = java.util.concurrent.atomic.AtomicBoolean(true)
        val brokerPool = java.util.concurrent.Executors.newCachedThreadPool()
        val clients = java.util.concurrent.CopyOnWriteArrayList<Pair<java.net.Socket, MutableSet<String>>>()
        val connectionCount = java.util.concurrent.atomic.AtomicInteger(0)

        fun encodeVarInt(value: Int): ByteArray {
            val out = java.io.ByteArrayOutputStream()
            var v = value
            do {
                var b = v % 128
                v /= 128
                if (v > 0) b = b or 128
                out.write(b)
            } while (v > 0)
            return out.toByteArray()
        }

        brokerPool.execute {
            while (brokerRunning.get()) {
                val sock = try { brokerServer.accept() } catch (_: Throwable) { break }
                val connNum = connectionCount.incrementAndGet()
                val subs = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
                val pair = sock to subs
                clients.add(pair)
                brokerPool.execute {
                    try {
                        val inp = java.io.BufferedInputStream(sock.getInputStream())
                        val out = sock.getOutputStream()
                        while (brokerRunning.get() && !sock.isClosed) {
                            val hdr = inp.read()
                            if (hdr == -1) break
                            var mult = 1; var remLen = 0; var eof = false
                            while (true) {
                                val b = inp.read()
                                if (b == -1) { eof = true; break }
                                remLen += (b and 127) * mult
                                if ((b and 128) == 0) break
                                mult *= 128
                            }
                            if (eof) break
                            val body = ByteArray(remLen)
                            var off = 0
                            while (off < remLen) {
                                val n = inp.read(body, off, remLen - off)
                                if (n <= 0) { eof = true; break }
                                off += n
                            }
                            if (eof) break
                            when ((hdr ushr 4) and 0x0F) {
                                1 -> { synchronized(out) { out.write(byteArrayOf(0x20, 0x02, 0x00, 0x00)); out.flush() } }
                                8 -> {
                                    val tLen = ((body[2].toInt() and 0xFF) shl 8) or (body[3].toInt() and 0xFF)
                                    subs.add(String(body, 4, tLen, Charsets.UTF_8))
                                    synchronized(out) { out.write(byteArrayOf(0x90.toByte(), 0x03, body[0], body[1], 0x00)); out.flush() }
                                }
                                3 -> {
                                    val tLen = ((body[0].toInt() and 0xFF) shl 8) or (body[1].toInt() and 0xFF)
                                    val topic = String(body, 2, tLen, Charsets.UTF_8)
                                    val pl = body.copyOfRange(2 + tLen, body.size)
                                    val tBytes = topic.toByteArray(Charsets.UTF_8)
                                    val rem = ByteArray(2 + tBytes.size + pl.size)
                                    rem[0] = ((tBytes.size ushr 8) and 0xFF).toByte()
                                    rem[1] = (tBytes.size and 0xFF).toByte()
                                    System.arraycopy(tBytes, 0, rem, 2, tBytes.size)
                                    System.arraycopy(pl, 0, rem, 2 + tBytes.size, pl.size)
                                    val varLen = encodeVarInt(rem.size)
                                    val pkt = ByteArray(1 + varLen.size + rem.size)
                                    pkt[0] = 0x30
                                    System.arraycopy(varLen, 0, pkt, 1, varLen.size)
                                    System.arraycopy(rem, 0, pkt, 1 + varLen.size, rem.size)
                                    for ((cs, csubs) in clients) {
                                        if (topic in csubs && !cs.isClosed) {
                                            runCatching {
                                                val so = cs.getOutputStream()
                                                synchronized(so) { so.write(pkt); so.flush() }
                                            }
                                        }
                                    }
                                }
                                12 -> {
                                    // Silence PINGRESP on the first connection to simulate a dead half-open socket
                                    if (connNum != 1) {
                                        synchronized(out) { out.write(byteArrayOf(0xD0.toByte(), 0x00)); out.flush() }
                                    }
                                }
                            }
                        }
                    } catch (_: Throwable) {
                    } finally {
                        clients.remove(pair)
                        runCatching { sock.close() }
                    }
                }
            }
        }

        val specs = listOf(CloudBrokerSpec("mock", "127.0.0.1", brokerPort))
        val plainSocket: (String, Int) -> java.net.Socket = { h, p -> java.net.Socket(h, p) }
        val host = MeshCloudRelay(
            getLocalDeviceId = { "dev_watchdog_host" },
            getLocalMeshSecret = { secret },
            getPeerSecrets = { listOf(secret) },
            resolvePeerSecret = { secret },
            onVirtualRequest = { _, _, _, _, _ -> RudpVirtualResponse(200, mapOf("content-type" to "application/json"), """{"ok":true}""".toByteArray()) },
            brokers = specs,
            customSocketFactory = plainSocket,
            pingIntervalMs = 120L,
            pongTimeoutMs = 80L,
            watchdogIntervalMs = 40L,
            maxIdleMs = 5000L
        )
        val client = MeshCloudRelay(
            getLocalDeviceId = { "dev_watchdog_cli" },
            getLocalMeshSecret = { secret },
            getPeerSecrets = { listOf(secret) },
            resolvePeerSecret = { secret },
            brokers = specs,
            customSocketFactory = plainSocket,
            pingIntervalMs = 120L,
            pongTimeoutMs = 80L,
            watchdogIntervalMs = 40L,
            maxIdleMs = 5000L
        )
        try {
            host.start()
            client.start()
            assertTrue(host.waitForFreshConnection(2000L))
            assertTrue(client.waitForFreshConnection(2000L))
            assertTrue("Expected at least 2 initial connections, got ${connectionCount.get()}", connectionCount.get() >= 2)

            // Wait deterministically for the watchdog to detect missed PINGRESP and automatically reconnect
            val deadline = System.currentTimeMillis() + 3000L
            while (connectionCount.get() < 3 && System.currentTimeMillis() < deadline) {
                Thread.sleep(50L)
            }
            assertTrue("Expected watchdog reconnect, got ${connectionCount.get()}", connectionCount.get() >= 3)
            assertTrue(host.waitForFreshConnection(2000L))
            assertTrue(client.waitForFreshConnection(2000L))
            Thread.sleep(100L)

            val resp = client.requestPeerBlocking(
                targetDeviceId = "dev_watchdog_host",
                secret = secret,
                path = "/mesh/ping",
                timeoutMs = 4000L
            )
            assertEquals(200, resp.status)
        } finally {
            client.stop()
            host.stop()
            brokerRunning.set(false)
            runCatching { brokerServer.close() }
            runCatching { brokerPool.shutdownNow() }
        }
    }
}
