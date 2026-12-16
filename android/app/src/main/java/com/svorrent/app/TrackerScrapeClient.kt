package com.svorrent.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.SecureRandom
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

data class UdpScrapeTracker(
    val url: String,
    val host: String,
    val port: Int
)

data class LiveSwarmStats(
    val liveSeeds: Int,
    val livePeers: Int,
    val liveCompleted: Int = 0,
    val trackersResponded: Int = 0,
    val checkedAt: Long = System.currentTimeMillis()
)

data class TrackerScrapeRecord(
    val seeds: Int,
    val completed: Int,
    val peers: Int
)

/**
 * Pure-JVM BEP-15 UDP batch tracker scraper mirroring desktop backend/lib/tracker-scrape.js.
 * Verifies up to 50 infoHashes across public UDP trackers in parallel (~400-700ms) with
 * DNS caching, TTL result cache, and bounded timeout.
 */
object TrackerScrapeClient {
    val DEFAULT_TRACKERS = listOf(
        UdpScrapeTracker("udp://tracker.opentrackr.org:1337/announce", "tracker.opentrackr.org", 1337),
        UdpScrapeTracker("udp://open.stealth.si:80/announce", "open.stealth.si", 80),
        UdpScrapeTracker("udp://tracker.torrent.eu.org:451/announce", "tracker.torrent.eu.org", 451),
        UdpScrapeTracker("udp://open.demonii.com:1337/announce", "open.demonii.com", 1337)
    )

    private const val PROTOCOL_ID = 0x0000041727101980L
    private const val ACTION_CONNECT = 0
    private const val ACTION_SCRAPE = 2
    private const val ACTION_ERROR = 3

    private const val MAX_HASHES_PER_PACKET = 50
    private const val DNS_CACHE_TTL_MS = 15 * 60 * 1000L
    private const val SCRAPE_CACHE_TTL_MS = 3 * 60 * 1000L
    private const val SCRAPE_CACHE_MAX_SIZE = 1500
    private const val MAX_SANE_SWARM_COUNT = 500_000

    private val HEX_HASH_RE = Regex("^[a-f0-9]{40}$", RegexOption.IGNORE_CASE)
    private val random = SecureRandom()

    private data class CachedDns(val address: InetAddress, val expiresAt: Long)

    private val dnsCache = ConcurrentHashMap<String, CachedDns>()
    private val scrapeCache = ConcurrentHashMap<String, LiveSwarmStats>()

    fun clearCache() {
        scrapeCache.clear()
        dnsCache.clear()
    }

    fun isValidHexHash(raw: String?): Boolean {
        if (raw.isNullOrBlank()) return false
        return HEX_HASH_RE.matches(raw.trim())
    }

    fun normalizeHexHashes(hashes: List<String>, maxCount: Int = MAX_HASHES_PER_PACKET): List<String> {
        val out = ArrayList<String>(minOf(hashes.size, maxCount))
        val seen = HashSet<String>()
        for (raw in hashes) {
            if (!isValidHexHash(raw)) continue
            val clean = raw.trim().lowercase(Locale.US)
            if (seen.add(clean)) {
                out.add(clean)
                if (out.size >= maxCount) break
            }
        }
        return out
    }

    fun hexToBytes(hex: String): ByteArray {
        val out = ByteArray(hex.length / 2)
        var i = 0
        while (i < out.size) {
            val hi = Character.digit(hex[i * 2], 16)
            val lo = Character.digit(hex[i * 2 + 1], 16)
            out[i] = ((hi shl 4) or lo).toByte()
            i++
        }
        return out
    }

    fun buildConnectPacket(transactionId: Int): ByteArray {
        val buf = ByteBuffer.allocate(16).order(ByteOrder.BIG_ENDIAN)
        buf.putLong(PROTOCOL_ID)
        buf.putInt(ACTION_CONNECT)
        buf.putInt(transactionId)
        return buf.array()
    }

    fun buildScrapePacket(connectionId: Long, transactionId: Int, hashes: List<String>): ByteArray {
        val buf = ByteBuffer.allocate(16 + hashes.size * 20).order(ByteOrder.BIG_ENDIAN)
        buf.putLong(connectionId)
        buf.putInt(ACTION_SCRAPE)
        buf.putInt(transactionId)
        for (h in hashes) {
            buf.put(hexToBytes(h))
        }
        return buf.array()
    }

    fun parseScrapeResponse(
        data: ByteArray,
        length: Int,
        expectedTxId: Int,
        hashes: List<String>
    ): Map<String, TrackerScrapeRecord>? {
        if (length < 8 || data.size < length) return null
        val buf = ByteBuffer.wrap(data, 0, length).order(ByteOrder.BIG_ENDIAN)
        val action = buf.int
        val txId = buf.int
        if (txId != expectedTxId) return null
        if (action == ACTION_ERROR || action != ACTION_SCRAPE) return null

        val out = LinkedHashMap<String, TrackerScrapeRecord>(hashes.size)
        for (i in hashes.indices) {
            val off = 8 + i * 12
            if (off + 12 > length) break
            val seedsRaw = buf.getInt(off).toLong() and 0xFFFFFFFFL
            val completedRaw = buf.getInt(off + 4).toLong() and 0xFFFFFFFFL
            val peersRaw = buf.getInt(off + 8).toLong() and 0xFFFFFFFFL
            out[hashes[i]] = TrackerScrapeRecord(
                seeds = if (seedsRaw <= MAX_SANE_SWARM_COUNT) seedsRaw.toInt() else 0,
                completed = if (completedRaw <= MAX_SANE_SWARM_COUNT) completedRaw.toInt() else 0,
                peers = if (peersRaw <= MAX_SANE_SWARM_COUNT) peersRaw.toInt() else 0
            )
        }
        return out
    }

    private fun resolveIpv4(host: String): InetAddress? {
        val now = System.currentTimeMillis()
        dnsCache[host]?.let { cached ->
            if (cached.expiresAt > now) return cached.address
        }
        return try {
            val all = InetAddress.getAllByName(host)
            val addr = all.firstOrNull { it is Inet4Address } ?: all.firstOrNull() ?: return null
            dnsCache[host] = CachedDns(addr, now + DNS_CACHE_TTL_MS)
            addr
        } catch (_: Throwable) {
            null
        }
    }

    fun scrapeSingleTrackerBlocking(
        tracker: UdpScrapeTracker,
        hashes: List<String>,
        timeoutMs: Int = 1100
    ): Map<String, TrackerScrapeRecord>? {
        if (hashes.isEmpty()) return null
        val addr = resolveIpv4(tracker.host) ?: return null
        val deadline = System.currentTimeMillis() + timeoutMs.coerceAtLeast(150)

        var sock: DatagramSocket? = null
        try {
            sock = DatagramSocket()
            val connectTx = random.nextInt() and 0x7FFFFFFF
            val connectBytes = buildConnectPacket(connectTx)
            sock.send(DatagramPacket(connectBytes, connectBytes.size, addr, tracker.port))

            val recvBuf = ByteArray(2048)
            var connectionId: Long? = null
            while (connectionId == null) {
                val remain = (deadline - System.currentTimeMillis()).toInt()
                if (remain <= 0) return null
                sock.soTimeout = remain
                val packet = DatagramPacket(recvBuf, recvBuf.size)
                sock.receive(packet)
                if (packet.length >= 16) {
                    val bb = ByteBuffer.wrap(recvBuf, 0, packet.length).order(ByteOrder.BIG_ENDIAN)
                    val action = bb.int
                    val txId = bb.int
                    if (action == ACTION_CONNECT && txId == connectTx) {
                        connectionId = bb.long
                    }
                }
            }

            val scrapeTx = random.nextInt() and 0x7FFFFFFF
            val scrapeBytes = buildScrapePacket(connectionId, scrapeTx, hashes)
            sock.send(DatagramPacket(scrapeBytes, scrapeBytes.size, addr, tracker.port))

            while (true) {
                val remain = (deadline - System.currentTimeMillis()).toInt()
                if (remain <= 0) return null
                sock.soTimeout = remain
                val packet = DatagramPacket(recvBuf, recvBuf.size)
                sock.receive(packet)
                val parsed = parseScrapeResponse(recvBuf, packet.length, scrapeTx, hashes)
                if (parsed != null) return parsed
            }
        } catch (_: Throwable) {
            return null
        } finally {
            runCatching { sock?.close() }
        }
    }

    private fun writeCache(hash: String, stats: LiveSwarmStats) {
        if (scrapeCache.size >= SCRAPE_CACHE_MAX_SIZE) {
            val now = System.currentTimeMillis()
            val expired = scrapeCache.entries.filter { now - it.value.checkedAt >= SCRAPE_CACHE_TTL_MS }.map { it.key }
            for (k in expired) scrapeCache.remove(k)
            if (scrapeCache.size >= SCRAPE_CACHE_MAX_SIZE) {
                scrapeCache.entries.minByOrNull { it.value.checkedAt }?.key?.let { scrapeCache.remove(it) }
            }
        }
        scrapeCache[hash] = stats
    }

    suspend fun scrapeInfoHashesBatch(
        rawHashes: List<String>,
        trackers: List<UdpScrapeTracker> = DEFAULT_TRACKERS,
        timeoutMs: Long = 1100L,
        useCache: Boolean = true
    ): Map<String, LiveSwarmStats> = withContext(Dispatchers.IO) {
        val hashes = normalizeHexHashes(rawHashes, MAX_HASHES_PER_PACKET)
        val out = LinkedHashMap<String, LiveSwarmStats>(hashes.size)
        if (hashes.isEmpty()) return@withContext out

        val now = System.currentTimeMillis()
        val uncached = ArrayList<String>()
        for (h in hashes) {
            if (useCache) {
                val hit = scrapeCache[h]
                if (hit != null && now - hit.checkedAt < SCRAPE_CACHE_TTL_MS) {
                    out[h] = hit
                    continue
                }
            }
            uncached.add(h)
        }

        if (uncached.isEmpty() || trackers.isEmpty()) return@withContext out

        val collected = ArrayList<Map<String, TrackerScrapeRecord>>()
        withTimeoutOrNull(timeoutMs.coerceAtLeast(200L) + 120L) {
            coroutineScope {
                val jobs = trackers.map { tracker ->
                    async(Dispatchers.IO) {
                        scrapeSingleTrackerBlocking(tracker, uncached, timeoutMs.toInt())
                    }
                }
                for (job in jobs) {
                    val res = runCatching { job.await() }.getOrNull()
                    if (res != null && res.isNotEmpty()) {
                        collected.add(res)
                    }
                }
            }
        }

        if (collected.isEmpty()) return@withContext out
        val checkedAt = System.currentTimeMillis()

        for (h in uncached) {
            var maxSeeds = 0
            var maxPeers = 0
            var maxCompleted = 0
            var responders = 0
            for (batch in collected) {
                val rec = batch[h] ?: continue
                responders++
                if (rec.seeds > maxSeeds) maxSeeds = rec.seeds
                if (rec.peers > maxPeers) maxPeers = rec.peers
                if (rec.completed > maxCompleted) maxCompleted = rec.completed
            }
            if (responders > 0) {
                val stats = LiveSwarmStats(
                    liveSeeds = maxSeeds,
                    livePeers = maxPeers,
                    liveCompleted = maxCompleted,
                    trackersResponded = responders,
                    checkedAt = checkedAt
                )
                out[h] = stats
                if (useCache) writeCache(h, stats)
            }
        }

        out
    }
}
