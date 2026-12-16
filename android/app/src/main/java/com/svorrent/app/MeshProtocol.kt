package com.svorrent.app

import java.net.URI
import java.net.URLDecoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.roundToLong

data class MeshEndpoint(
    val protocol: String,
    val hostname: String,
    val port: Int,
    val isPrivateLan: Boolean,
    val address: String,
    val origin: String
)

data class HttpByteRange(
    val start: Long,
    val end: Long,
    val chunkSize: Long
)

data class MeshSubtitleItem(
    val index: Int,
    val name: String,
    val ext: String
)

data class MeshMediaItem(
    val itemId: String,
    val infoHash: String? = null,
    val title: String,
    val fileName: String,
    val ext: String,
    val mimeType: String,
    val size: Long,
    val progress: Double = 1.0,
    val done: Boolean = true,
    val isActiveDownload: Boolean = false,
    val duration: Int = 5400,
    val bitrateBps: Long = 8_000_000L,
    val resolution: String = "",
    val tags: List<String> = emptyList(),
    val subtitles: List<MeshSubtitleItem> = emptyList(),
    val mtime: Long = 0L,
    val resumePositionSec: Int = 0,
    val resumeProgress: Double = 0.0
)

data class PairedDeviceInfo(
    val deviceId: String,
    val deviceName: String,
    val platform: String,
    val meshId: String,
    val meshSecret: String,
    val lanAddresses: List<String> = emptyList(),
    val publicUdpAddress: String = "",
    val remoteEndpoint: String = "",
    val relayUrl: String = "",
    val addedAt: Long = 0L,
    val lastSeenAt: Long = 0L,
    val online: Boolean = false,
    val transport: String = "offline",
    val rttMs: Int? = null,
    val items: List<MeshMediaItem> = emptyList()
)

data class MeshResumeEntry(
    val itemKey: String,
    val titleKey: String,
    val title: String,
    val positionSec: Int,
    val durationSec: Int,
    val progressRatio: Double,
    val completed: Boolean = false,
    val sourceDeviceId: String = "",
    val updatedByDeviceId: String = "",
    val updatedByDeviceName: String = "",
    val updatedAt: Long = 0L
)

data class PairingPayload(
    val deviceId: String,
    val deviceName: String,
    val platform: String,
    val meshId: String,
    val meshSecret: String,
    val pairToken: String,
    val lanAddresses: List<String>,
    val publicUdpAddress: String = "",
    val remoteEndpoint: String,
    val relayUrl: String
)

data class PairingSessionUi(
    val pairToken: String,
    val uri: String,
    val code: String,
    val qrMatrix: QrMatrix,
    val lanAddresses: List<String>,
    val expiresAt: Long
)

data class MeshBandwidthProbe(
    val transport: String,
    val rttMs: Int,
    val bitsPerSec: Long,
    val jitterRatio: Double,
    val hostSupportsTranscode: Boolean = false
)

data class MeshStreamPlan(
    val mode: String, // direct-lan | direct-buffered | hls-transcode
    val preset: String,
    val targetBitrateKbps: Int = 0,
    val isLocal: Boolean,
    val transport: String,
    val concurrency: Int,
    val chunkSize: Int,
    val prebufferBytes: Long,
    val prebufferSeconds: Int,
    val recommendation: String
)

data class MeshActiveStreamState(
    val sessionId: String,
    val deviceId: String,
    val deviceName: String,
    val itemId: String,
    val title: String,
    val fileName: String,
    val mode: String,
    val preset: String,
    val transport: String,
    val status: String,
    val localUrl: String,
    val subtitlePath: String? = null,
    val bufferAheadBytes: Long = 0L,
    val speedBytesPerSec: Long = 0L
)

data class MeshTransferState(
    val transferId: String,
    val deviceId: String,
    val deviceName: String,
    val itemId: String,
    val title: String,
    val fileName: String,
    val totalBytes: Long,
    val downloadedBytes: Long,
    val progress: Double,
    val speedBytesPerSec: Long,
    val transport: String,
    val status: String, // downloading | completed | cancelled | error
    val error: String? = null
)

data class MeshLocalDeviceState(
    val deviceId: String = "",
    val deviceName: String = "Android Device",
    val platform: String = "android",
    val meshId: String = "",
    val meshPort: Int = 0,
    val lanAddresses: List<String> = emptyList(),
    val publicUdpAddress: String = "",
    val relayUrl: String = "",
    val remoteEndpoint: String = "",
    val relayConnected: Boolean = false,
    val cloudRelayConnected: Boolean = false,
    val localItems: List<MeshMediaItem> = emptyList()
)

data class MeshUiSnapshot(
    val local: MeshLocalDeviceState = MeshLocalDeviceState(),
    val peers: List<PairedDeviceInfo> = emptyList(),
    val activeStreams: List<MeshActiveStreamState> = emptyList(),
    val transfers: List<MeshTransferState> = emptyList(),
    val isSyncing: Boolean = false
)

/**
 * Wire-compatible protocol helpers shared 1:1 with backend/lib/mesh-crypto.js,
 * mesh-identity.js, mesh-server.js, and mesh-stream-proxy.js.
 */
object MeshProtocol {
    private val secureRandom = SecureRandom()
    private val safeIdRegex = Regex("^[a-zA-Z0-9_-]{1,128}$")
    private const val CLOCK_SKEW_MS = 5 * 60 * 1000L

    fun randomHex(byteCount: Int = 16): String {
        val bytes = ByteArray(byteCount)
        secureRandom.nextBytes(bytes)
        return bytesToHex(bytes)
    }

    fun bytesToHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) {
            val v = b.toInt() and 0xFF
            sb.append("0123456789abcdef"[v ushr 4])
            sb.append("0123456789abcdef"[v and 0x0F])
        }
        return sb.toString()
    }

    fun sha256Hex(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        return bytesToHex(digest)
    }

    fun meshHash(meshId: String): String = sha256Hex("svorrent-mesh:$meshId").take(16)

    fun isSafeMeshId(value: String?): Boolean = !value.isNullOrEmpty() && safeIdRegex.matches(value)

    fun timingSafeEquals(a: String, b: String): Boolean {
        return MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))
    }

    fun computeRequestSignature(
        secret: String,
        method: String,
        path: String,
        timestamp: String,
        nonce: String,
        deviceId: String
    ): String {
        val canonical = listOf(
            method.uppercase(Locale.US),
            path,
            timestamp,
            nonce,
            deviceId
        ).joinToString("\n")
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return bytesToHex(mac.doFinal(canonical.toByteArray(Charsets.UTF_8)))
    }

    fun createAuthHeaders(
        secret: String,
        method: String,
        path: String,
        deviceId: String,
        nowMs: Long = System.currentTimeMillis()
    ): Map<String, String> {
        val ts = nowMs.toString()
        val nonce = randomHex(12)
        val sig = computeRequestSignature(secret, method, path, ts, nonce, deviceId)
        return mapOf(
            "X-Svorrent-Device-Id" to deviceId,
            "X-Svorrent-Timestamp" to ts,
            "X-Svorrent-Nonce" to nonce,
            "X-Svorrent-Sig" to sig
        )
    }

    fun verifyAuthHeaders(
        headers: Map<String, String>,
        method: String,
        path: String,
        resolveSecret: (String) -> String?,
        nowMs: Long = System.currentTimeMillis()
    ): Pair<Boolean, String> {
        val lower = headers.entries.associate { it.key.lowercase(Locale.US) to it.value.trim() }
        val deviceId = lower["x-svorrent-device-id"] ?: ""
        val tsRaw = lower["x-svorrent-timestamp"] ?: ""
        val nonce = lower["x-svorrent-nonce"] ?: ""
        val sig = lower["x-svorrent-sig"] ?: ""

        if (!isSafeMeshId(deviceId) || tsRaw.isEmpty() || nonce.length < 8 || sig.isEmpty()) {
            return false to "Missing mesh authentication headers"
        }
        val ts = tsRaw.toLongOrNull() ?: return false to "Invalid timestamp"
        if (abs(nowMs - ts) > CLOCK_SKEW_MS) {
            return false to "Mesh request timestamp expired"
        }
        val secret = resolveSecret(deviceId) ?: return false to "Unknown paired device"
        val expected = computeRequestSignature(secret, method, path, tsRaw, nonce, deviceId)
        if (!timingSafeEquals(sig, expected)) {
            return false to "Invalid mesh signature"
        }
        return true to deviceId
    }

    /**
     * Exact Node.js wire-compatible AES-256-GCM envelope:
     * Wire layout: [IV 12 bytes][GCM AuthTag 16 bytes][Ciphertext N bytes]
     */
    private fun deriveRelayKey(meshSecret: String): ByteArray {
        return MessageDigest.getInstance("SHA-256")
            .digest("svorrent-relay-e2ee:v1:$meshSecret".toByteArray(Charsets.UTF_8))
    }

    fun encryptEnvelope(meshSecret: String, plaintext: ByteArray, aad: String = ""): ByteArray {
        val key = SecretKeySpec(deriveRelayKey(meshSecret), "AES")
        val iv = ByteArray(12)
        secureRandom.nextBytes(iv)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        val encWithTag = cipher.doFinal(plaintext)
        val cipherLen = encWithTag.size - 16
        val out = ByteArray(12 + 16 + cipherLen)
        System.arraycopy(iv, 0, out, 0, 12)
        System.arraycopy(encWithTag, cipherLen, out, 12, 16)
        System.arraycopy(encWithTag, 0, out, 28, cipherLen)
        return out
    }

    fun decryptEnvelope(meshSecret: String, frame: ByteArray, aad: String = ""): ByteArray {
        if (frame.size < 28) throw IllegalArgumentException("Encrypted relay frame truncated")
        val key = SecretKeySpec(deriveRelayKey(meshSecret), "AES")
        val iv = frame.copyOfRange(0, 12)
        val tag = frame.copyOfRange(12, 28)
        val cipherLen = frame.size - 28
        val combined = ByteArray(cipherLen + 16)
        System.arraycopy(frame, 28, combined, 0, cipherLen)
        System.arraycopy(tag, 0, combined, cipherLen, 16)

        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) cipher.updateAAD(aad.toByteArray(Charsets.UTF_8))
        return cipher.doFinal(combined)
    }

    fun isPrivateIpv4(ip: String): Boolean {
        val parts = ip.split(".")
        if (parts.size != 4) return false
        val nums = parts.map { it.toIntOrNull() ?: return false }
        if (nums.any { it !in 0..255 }) return false
        return nums[0] == 10 ||
            (nums[0] == 172 && nums[1] in 16..31) ||
            (nums[0] == 192 && nums[1] == 168) ||
            (nums[0] == 169 && nums[1] == 254) ||
            (nums[0] == 100 && nums[1] in 64..127)
    }

    fun parseSafeEndpoint(raw: String?): MeshEndpoint? {
        val trimmed = raw?.trim() ?: return null
        if (trimmed.isEmpty() || trimmed.length > 256) return null
        if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(trimmed) &&
            !trimmed.startsWith("http://", ignoreCase = true) &&
            !trimmed.startsWith("https://", ignoreCase = true)
        ) {
            return null
        }
        val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            trimmed
        } else {
            "http://$trimmed"
        }
        val uri = try {
            URI(withScheme)
        } catch (_: Exception) {
            return null
        }
        val proto = uri.scheme?.lowercase(Locale.US) ?: return null
        if (proto != "http" && proto != "https") return null
        if (!uri.userInfo.isNullOrEmpty()) return null
        if (!uri.rawPath.isNullOrEmpty() && uri.rawPath != "/") return null
        if (!uri.rawQuery.isNullOrEmpty() || !uri.rawFragment.isNullOrEmpty()) return null
        val host = uri.host?.trim()?.removePrefix("[")?.removeSuffix("]") ?: return null
        if (host.isEmpty() || host.length > 128) return null
        val port = if (uri.port > 0) uri.port else if (proto == "https") 443 else 80
        if (port !in 1..65535) return null
        val hostFmt = if (host.contains(":")) "[$host]" else host
        val address = "$hostFmt:$port"
        val isLan = isPrivateIpv4(host) || host == "127.0.0.1" || host == "::1"
        return MeshEndpoint(
            protocol = "$proto:",
            hostname = host,
            port = port,
            isPrivateLan = isLan,
            address = address,
            origin = "$proto://$address"
        )
    }

    fun parseHttpRange(rangeHeader: String?, fileSize: Long): HttpByteRange? {
        if (rangeHeader.isNullOrBlank() || fileSize <= 0L) return null
        val match = Regex("^bytes=(\\d*)-(\\d*)$", RegexOption.IGNORE_CASE).matchEntire(rangeHeader.trim())
            ?: return null
        val startStr = match.groupValues[1]
        val endStr = match.groupValues[2]
        if (startStr.isEmpty() && endStr.isEmpty()) return null

        val start: Long
        val end: Long
        if (startStr.isEmpty()) {
            val suffix = endStr.toLongOrNull() ?: return null
            if (suffix <= 0L) return null
            start = max(0L, fileSize - suffix)
            end = fileSize - 1L
        } else {
            start = startStr.toLongOrNull() ?: return null
            val parsedEnd = if (endStr.isEmpty()) fileSize - 1L else (endStr.toLongOrNull() ?: return null)
            end = min(fileSize - 1L, parsedEnd)
        }
        if (start < 0L || start >= fileSize || end < start) return null
        return HttpByteRange(start = start, end = end, chunkSize = end - start + 1L)
    }

    fun parsePairingInput(rawInput: String): PairingPayload {
        var str = rawInput.trim()
        if (str.isEmpty()) throw IllegalArgumentException("Pairing code or QR link is required")
        if (str.startsWith("SV1-")) {
            val decoded = Base64.getUrlDecoder().decode(str.substring(4))
            str = String(decoded, Charsets.UTF_8)
        }
        if (!str.startsWith("svorrent://pair?")) {
            throw IllegalArgumentException("Unsupported pairing format — expected QR link or SV1- code")
        }
        val query = str.substring("svorrent://pair?".length)
        val params = LinkedHashMap<String, String>()
        for (pair in query.split("&")) {
            val eq = pair.indexOf('=')
            if (eq > 0) {
                val k = URLDecoder.decode(pair.substring(0, eq), "UTF-8")
                val v = URLDecoder.decode(pair.substring(eq + 1), "UTF-8")
                params[k] = v
            }
        }
        val deviceId = params["d"] ?: ""
        val meshId = params["m"] ?: ""
        val meshSecret = params["k"] ?: ""
        val pairToken = params["t"] ?: ""
        if (!isSafeMeshId(deviceId) || !isSafeMeshId(meshId) || meshSecret.length < 32 || pairToken.isEmpty()) {
            throw IllegalArgumentException("Pairing payload is incomplete or corrupted")
        }
        val lanAddrs = (params["a"] ?: "")
            .split(",")
            .mapNotNull { parseSafeEndpoint(it)?.address }
        return PairingPayload(
            deviceId = deviceId,
            deviceName = (params["n"] ?: "Svorrent Device").take(48),
            platform = (params["p"] ?: "unknown").take(20),
            meshId = meshId,
            meshSecret = meshSecret,
            pairToken = pairToken,
            lanAddresses = lanAddrs,
            publicUdpAddress = parseSafeEndpoint(params["u"])?.address ?: "",
            remoteEndpoint = parseSafeEndpoint(params["e"])?.origin ?: "",
            relayUrl = parseSafeEndpoint(params["r"])?.origin ?: ""
        )
    }

    fun normalizeTitleKey(title: String): String {
        return title.lowercase(Locale.US)
            .replace(Regex("\\.[a-z0-9]{2,4}$"), "")
            .replace(Regex("[^a-z0-9]+"), " ")
            .trim()
    }

    fun computeStreamPlan(
        fileSize: Long,
        mediaBitrateBps: Long,
        durationSec: Int,
        probe: MeshBandwidthProbe,
        requestedQuality: String = "auto"
    ): MeshStreamPlan {
        val isLocal = probe.transport in setOf("lan", "hotspot", "usb")
        val measured = max(64_000L, probe.bitsPerSec)
        val movieBps = max(250_000L, mediaBitrateBps)
        val dur = max(10, durationSec)

        val presetKbps = when (requestedQuality) {
            "1080p" -> 8000
            "720p" -> 4500
            "480p" -> 2200
            else -> 0
        }
        if (presetKbps > 0) {
            val cloudLimit = when (requestedQuality) {
                "1080p" -> 4200
                "720p" -> 2400
                else -> 1400
            }
            val cappedKbps = if (probe.transport == "cloud") min(presetKbps, cloudLimit) else presetKbps
            return MeshStreamPlan(
                mode = if (probe.hostSupportsTranscode) "hls-transcode" else "direct-buffered",
                preset = requestedQuality,
                targetBitrateKbps = cappedKbps,
                isLocal = isLocal,
                transport = probe.transport,
                concurrency = if (probe.transport == "cloud") 3 else if (isLocal) 2 else 4,
                chunkSize = if (probe.transport == "cloud") 192 * 1024 else if (probe.transport == "p2p" || fileSize < 2 * 1024 * 1024) 256 * 1024 else 1024 * 1024,
                prebufferBytes = min(fileSize, if (isLocal) 1024 * 1024L else 4 * 1024 * 1024L),
                prebufferSeconds = if (isLocal) 2 else 16,
                recommendation = if (probe.hostSupportsTranscode) "Transcoding to $requestedQuality HLS" else "Buffered original stream"
            )
        }

        if (isLocal) {
            val chunkSize = if (fileSize < 4 * 1024 * 1024) 256 * 1024 else 2 * 1024 * 1024
            val prebuf = min(fileSize, max(256 * 1024L, min(4 * 1024 * 1024L, (movieBps / 8L) * 2L)))
            return MeshStreamPlan(
                mode = "direct-lan",
                preset = "original",
                isLocal = true,
                transport = probe.transport,
                concurrency = 2,
                chunkSize = chunkSize,
                prebufferBytes = prebuf,
                prebufferSeconds = 1,
                recommendation = "Direct local ${probe.transport.uppercase(Locale.US)} stream"
            )
        }

        val headroom = measured.toDouble() / movieBps.toDouble()
        if (requestedQuality == "auto" && headroom < 1.15 && probe.hostSupportsTranscode) {
            val safeKbps = max(900, ((measured * 0.65) / 1000.0).toInt())
            val chosen = when {
                safeKbps >= 3200 -> "1080p"
                safeKbps >= 1600 -> "720p"
                else -> "480p"
            }
            val rawCap = when (chosen) {
                "1080p" -> 8000
                "720p" -> 4500
                else -> 2200
            }
            val cloudCap = when (chosen) {
                "1080p" -> 4200
                "720p" -> 2400
                else -> 1400
            }
            val cap = if (probe.transport == "cloud") min(rawCap, cloudCap) else rawCap
            return MeshStreamPlan(
                mode = "hls-transcode",
                preset = chosen,
                targetBitrateKbps = min(cap, safeKbps),
                isLocal = false,
                transport = probe.transport,
                concurrency = if (probe.transport == "cloud") 3 else 4,
                chunkSize = if (probe.transport == "cloud") 192 * 1024 else if (probe.transport == "p2p") 256 * 1024 else 1024 * 1024,
                prebufferBytes = min(fileSize, 6 * 1024 * 1024L),
                prebufferSeconds = 16,
                recommendation = "Auto-fitted to $chosen lag-free HLS (${min(cap, safeKbps)} kbps)"
            )
        }

        val bufferSec = if (headroom >= 1.05) {
            (10.0 + (probe.rttMs / 25.0) + probe.jitterRatio * 16.0).roundToInt().coerceIn(10, 28)
        } else {
            val deficit = max(0.05, 1.0 - (measured.toDouble() / movieBps.toDouble()) * 0.9)
            (dur * deficit).roundToInt().coerceIn(20, max(20, (dur * 0.45).roundToInt()))
        }
        val chunkSize = when {
            probe.transport == "cloud" -> 512 * 1024
            probe.transport == "p2p" -> 512 * 1024
            fileSize < 2 * 1024 * 1024 -> 256 * 1024
            else -> 1024 * 1024
        }
        val rawPrebuf = ((movieBps / 8.0) * bufferSec).roundToLong()
        val maxCushion = min(fileSize, if (headroom >= 1.05) 48 * 1024 * 1024L else 256 * 1024 * 1024L)
        val prebuf = min(fileSize, max(min(fileSize, chunkSize.toLong()), min(maxCushion, rawPrebuf)))
        val waitSec = max(1, ceil((prebuf * 8.0) / measured.toDouble()).toInt())

        return MeshStreamPlan(
            mode = "direct-buffered",
            preset = "original",
            isLocal = false,
            transport = probe.transport,
            concurrency = if (probe.transport == "cloud") 4 else if (probe.rttMs > 40) 6 else 4,
            chunkSize = chunkSize,
            prebufferBytes = prebuf,
            prebufferSeconds = waitSec,
            recommendation = "Native original quality · parallel buffering over ${probe.transport.uppercase(Locale.US)}"
        )
    }

    fun mimeForFile(fileName: String): String {
        val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
        return when (ext) {
            "mkv" -> "video/x-matroska"
            "mp4" -> "video/mp4"
            "m4v" -> "video/x-m4v"
            "mov" -> "video/quicktime"
            "webm" -> "video/webm"
            "avi" -> "video/x-msvideo"
            "ts", "m2ts" -> "video/mp2t"
            "srt" -> "application/x-subrip; charset=utf-8"
            "vtt" -> "text/vtt; charset=utf-8"
            else -> "application/octet-stream"
        }
    }

    fun formatPairingUnreachableError(
        targetDeviceName: String,
        targetLanAddresses: List<String>,
        localLanAddresses: List<String>,
        hasRelayConfigured: Boolean,
        rawCause: String?
    ): String {
        val targetAddr = targetLanAddresses.firstOrNull() ?: "host"
        if (localLanAddresses.isEmpty() && !hasRelayConfigured) {
            return "Could not reach $targetDeviceName ($targetAddr) via mobile data, Cloud E2EE Relay, or Direct P2P UDP. Make sure Svorrent is updated & open with the QR screen visible on $targetDeviceName."
        }
        if (localLanAddresses.isNotEmpty() && !hasRelayConfigured) {
            val localIp = localLanAddresses.first().substringBefore(":")
            return "Could not reach $targetDeviceName ($targetAddr) from $localIp over Wi-Fi, Cloud E2EE Relay, or Direct P2P UDP. Keep the QR open on $targetDeviceName, update both apps, or use your phone's Hotspot."
        }
        val detail = rawCause?.take(120)?.ifBlank { null }
        return if (detail != null) {
            "Could not connect to $targetDeviceName ($targetAddr): $detail"
        } else {
            "Could not connect to $targetDeviceName ($targetAddr). Check that Svorrent is open on both devices."
        }
    }
}
