package com.svorrent.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.util.Base64
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

data class RemotePlayLaunchEvent(
    val streamUrl: String,
    val title: String,
    val subtitlePath: String?,
    val startTimeSec: Int
)

object MeshManager {
    private const val MESH_MULTICAST_ADDR = "239.255.77.83"
    private const val MESH_DISCOVERY_PORT = 51591
    private const val PREFERRED_MESH_PORT = 51590
    private const val PAIRING_TTL_MS = 5 * 60 * 1000L

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val serverExecutor = Executors.newCachedThreadPool()
    private val initialized = AtomicBoolean(false)

    private lateinit var appContext: Context
    private lateinit var stateFile: File
    private lateinit var resumeFile: File
    private lateinit var streamCacheDir: File

    @Volatile private var deviceId: String = ""
    @Volatile private var deviceName: String = "Android Device"
    @Volatile private var meshId: String = ""
    @Volatile private var meshSecret: String = ""
    @Volatile private var relayUrl: String = ""
    @Volatile private var remoteEndpoint: String = ""
    @Volatile private var meshPort: Int = 0
    @Volatile private var localProxyPort: Int = 0
    @Volatile private var relayConnected: Boolean = false

    private var peerServerSocket: ServerSocket? = null
    private var localProxySocket: ServerSocket? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var p2pUdp: MeshP2pUdp? = null
    private var cloudRelay: MeshCloudRelay? = null

    private val peers = ConcurrentHashMap<String, PairedDeviceInfo>()
    private val pairingTokens = ConcurrentHashMap<String, Long>()
    private val directTokens = ConcurrentHashMap<String, DirectTokenEntry>()
    private val nearbyPeers = ConcurrentHashMap<String, NearbyPeerBeacon>()
    private val activeRoutes = ConcurrentHashMap<String, PeerRoute>()
    private val resumeEntries = ConcurrentHashMap<String, MeshResumeEntry>()
    private val resolvedLocalItems = ConcurrentHashMap<String, ResolvedLocalMedia>()
    private val proxySessions = ConcurrentHashMap<String, LocalProxySession>()
    private val transfers = ConcurrentHashMap<String, TransferRuntime>()
    private val relayPending = ConcurrentHashMap<String, RelayPendingCall>()
    private val relayOnlineIds = ConcurrentHashMap.newKeySet<String>()

    private val _uiState = MutableStateFlow(MeshUiSnapshot())
    val uiState: StateFlow<MeshUiSnapshot> = _uiState.asStateFlow()

    private val _remotePlayEvents = MutableSharedFlow<RemotePlayLaunchEvent>(extraBufferCapacity = 4)
    val remotePlayEvents: SharedFlow<RemotePlayLaunchEvent> = _remotePlayEvents.asSharedFlow()

    private val VIDEO_EXTENSIONS = setOf(".mkv", ".mp4", ".avi", ".mov", ".m4v", ".webm", ".ts", ".flv", ".wmv", ".m2ts")
    private val SUB_EXTENSIONS = setOf(".srt", ".vtt", ".ass", ".ssa")

    private data class DirectTokenEntry(
        val itemId: String,
        val expiresAt: Long
    )

    private data class NearbyPeerBeacon(
        val deviceId: String,
        val deviceName: String,
        val platform: String,
        val address: String,
        val transport: String,
        val lastSeenAt: Long
    )

    private data class PeerRoute(
        val transport: String,
        val address: String,
        val rttMs: Int,
        val hostSupportsTranscode: Boolean,
        val verifiedAt: Long
    )

    private data class ResolvedLocalMedia(
        val item: MeshMediaItem,
        val file: File,
        val subtitles: List<File>
    )

    private data class HttpResp(
        val status: Int,
        val headers: Map<String, String>,
        val body: ByteArray
    )

    private class RelayPendingCall(
        val meshSecret: String,
        val latch: java.util.concurrent.CountDownLatch = java.util.concurrent.CountDownLatch(1)
    ) {
        @Volatile var result: HttpResp? = null
        @Volatile var error: Throwable? = null
    }

    private class TransferRuntime(
        @Volatile var state: MeshTransferState,
        val cancelled: AtomicBoolean = AtomicBoolean(false)
    )

    private class LocalProxySession(
        val sessionId: String,
        val deviceId: String,
        val deviceName: String,
        val item: MeshMediaItem,
        val plan: MeshStreamPlan,
        val cacheFile: File,
        val subtitlePath: String?,
        val startTimeSec: Int,
        val directExternalUrl: String? = null
    ) {
        val raf: RandomAccessFile? = if (directExternalUrl == null) RandomAccessFile(cacheFile, "rw") else null
        val totalChunks: Int = if (directExternalUrl != null) 1 else max(1, ceil(item.size.toDouble() / plan.chunkSize.toDouble()).toInt())
        val chunkState = IntArray(totalChunks) // 0=missing, 1=fetching, 2=ready
        val chunkLocks = ConcurrentHashMap<Int, Any>()
        val hlsCache = ConcurrentHashMap<Int, ByteArray>()
        val hlsInFlight = ConcurrentHashMap.newKeySet<Int>()
        @Volatile var lastHlsSegIdx: Int = 0
        val activeReadAheadWorkers = AtomicInteger(0)
        @Volatile var hlsPlaylistRaw: String? = null
        @Volatile var activeTransport: String = plan.transport
        @Volatile var status: String = "buffering"
        @Volatile var readCursorChunk: Int = 0
        @Volatile var speedBytesPerSec: Long = 0L
        val closed = AtomicBoolean(false)
        val lastActivityAt = AtomicLong(System.currentTimeMillis())

        fun chunkBounds(idx: Int): Pair<Long, Long> {
            val start = idx.toLong() * plan.chunkSize.toLong()
            val end = min(item.size - 1L, start + plan.chunkSize.toLong() - 1L)
            return start to end
        }

        fun bufferAheadBytes(): Long {
            if (plan.mode == "hls-transcode") {
                var ahead = 0L
                var i = lastHlsSegIdx
                while (true) {
                    val seg = hlsCache[i] ?: break
                    ahead += seg.size.toLong()
                    i += 1
                }
                return ahead
            }
            var ahead = 0L
            for (i in readCursorChunk until totalChunks) {
                if (chunkState[i] == 2) {
                    val (s, e) = chunkBounds(i)
                    ahead += (e - s + 1L)
                } else {
                    break
                }
            }
            return ahead
        }

        fun close() {
            if (!closed.compareAndSet(false, true)) return
            status = "closed"
            runCatching { raf?.close() }
            if (directExternalUrl == null) {
                runCatching { if (cacheFile.exists()) cacheFile.delete() }
            }
            subtitlePath?.let { p -> runCatching { File(p).delete() } }
            hlsCache.clear()
        }
    }

    fun hasActiveOperations(): Boolean {
        val activeStreams = proxySessions.values.any { !it.closed.get() }
        val activeTransfers = transfers.values.any { it.state.status == "downloading" }
        return activeStreams || activeTransfers
    }

    fun init(context: Context) {
        if (!initialized.compareAndSet(false, true)) return
        appContext = context.applicationContext
        stateFile = File(appContext.filesDir, "mesh.json")
        resumeFile = File(appContext.filesDir, "mesh-resume.json")
        streamCacheDir = File(appContext.cacheDir, "mesh-stream-cache").apply {
            mkdirs()
            listFiles()?.forEach { runCatching { it.delete() } }
        }

        loadIdentityAndPeers()
        loadResumeEntries()
        p2pUdp = MeshP2pUdp(
            getLocalDeviceId = { deviceId },
            getLocalMeshSecret = { meshSecret },
            getPeerSecrets = { peers.values.map { it.meshSecret } },
            onVirtualRequest = { m, p, h, b, ip ->
                val resp = handleVirtualMeshRequest(m, p, h, b, ip)
                RudpVirtualResponse(resp.status, resp.headers, resp.body)
            },
            preferredPort = PREFERRED_MESH_PORT + 4
        )
        cloudRelay = MeshCloudRelay(
            getLocalDeviceId = { deviceId },
            getLocalMeshSecret = { meshSecret },
            getPeerSecrets = { peers.values.map { it.meshSecret } },
            resolvePeerSecret = ::resolvePeerSecret,
            onVirtualRequest = { m, p, h, b, ip ->
                val resp = handleVirtualMeshRequest(m, p, h, b, ip)
                RudpVirtualResponse(resp.status, resp.headers, resp.body)
            },
            onConnectionStateChanged = { publishState() }
        )
        startPeerHttpServer()
        scope.launch { runCatching { p2pUdp?.start() } }
        scope.launch { runCatching { cloudRelay?.start() } }
        startLocalProxyServer()
        startDiscoveryLoop()
        startRelayLoop()
        registerNetworkChangeCallback()
        publishState()

        scope.launch {
            while (isActive) {
                delay(30_000L)
                runCatching { syncAllPeers(silent = true) }
            }
        }
    }

    private fun defaultAndroidName(): String {
        val model = (Build.MODEL ?: "Android").trim()
        val mfr = (Build.MANUFACTURER ?: "").trim()
        val combined = if (mfr.isNotEmpty() && !model.startsWith(mfr, ignoreCase = true)) {
            "${mfr.replaceFirstChar { it.uppercase() }} $model"
        } else {
            model
        }
        return combined.take(48).ifEmpty { "Android Device" }
    }

    private fun loadIdentityAndPeers() {
        try {
            if (stateFile.exists()) {
                val obj = JSONObject(stateFile.readText(Charsets.UTF_8))
                val dId = obj.optString("deviceId", "")
                val secret = obj.optString("meshSecret", "")
                if (MeshProtocol.isSafeMeshId(dId) && secret.length >= 32) {
                    deviceId = dId
                    deviceName = obj.optString("deviceName", defaultAndroidName()).take(48).ifEmpty { defaultAndroidName() }
                    meshId = obj.optString("meshId", "").takeIf { MeshProtocol.isSafeMeshId(it) } ?: MeshProtocol.randomHex(16)
                    meshSecret = secret
                    relayUrl = obj.optString("relayUrl", "")
                    remoteEndpoint = obj.optString("remoteEndpoint", "")
                    val arr = obj.optJSONArray("peers") ?: JSONArray()
                    for (i in 0 until arr.length()) {
                        val p = arr.optJSONObject(i) ?: continue
                        val pId = p.optString("deviceId", "")
                        if (!MeshProtocol.isSafeMeshId(pId) || pId == deviceId) continue
                        val lanList = ArrayList<String>()
                        val lanArr = p.optJSONArray("lanAddresses") ?: JSONArray()
                        for (j in 0 until lanArr.length()) {
                            lanArr.optString(j, "").takeIf { it.isNotBlank() }?.let { lanList.add(it) }
                        }
                        val cachedItems = parseCatalogItems(p.optJSONArray("cachedCatalog"))
                        peers[pId] = PairedDeviceInfo(
                            deviceId = pId,
                            deviceName = p.optString("deviceName", "Paired Device"),
                            platform = p.optString("platform", "unknown"),
                            meshId = p.optString("meshId", meshId),
                            meshSecret = p.optString("meshSecret", meshSecret).ifEmpty { meshSecret },
                            lanAddresses = lanList,
                            publicUdpAddress = p.optString("publicUdpAddress", ""),
                            remoteEndpoint = p.optString("remoteEndpoint", ""),
                            relayUrl = p.optString("relayUrl", ""),
                            addedAt = p.optLong("addedAt", 0L),
                            lastSeenAt = p.optLong("lastSeenAt", 0L),
                            items = cachedItems
                        )
                    }
                    return
                }
            }
        } catch (_: Throwable) {
        }

        deviceId = MeshProtocol.randomHex(16)
        deviceName = defaultAndroidName()
        meshId = MeshProtocol.randomHex(16)
        meshSecret = MeshProtocol.randomHex(32)
        persistIdentityAndPeers()
    }

    @Synchronized
    private fun persistIdentityAndPeers() {
        runCatching {
            val root = JSONObject().apply {
                put("version", 1)
                put("deviceId", deviceId)
                put("deviceName", deviceName)
                put("platform", "android")
                put("meshId", meshId)
                put("meshSecret", meshSecret)
                put("relayUrl", relayUrl)
                put("remoteEndpoint", remoteEndpoint)
                val arr = JSONArray()
                for (p in peers.values) {
                    arr.put(JSONObject().apply {
                        put("deviceId", p.deviceId)
                        put("deviceName", p.deviceName)
                        put("platform", p.platform)
                        put("meshId", p.meshId)
                        put("meshSecret", p.meshSecret)
                        put("lanAddresses", JSONArray(p.lanAddresses))
                        put("publicUdpAddress", p.publicUdpAddress)
                        put("remoteEndpoint", p.remoteEndpoint)
                        put("relayUrl", p.relayUrl)
                        put("addedAt", p.addedAt)
                        put("lastSeenAt", p.lastSeenAt)
                        put("cachedCatalog", serializeCatalogItems(p.items))
                    })
                }
                put("peers", arr)
            }
            val tmp = File(stateFile.parentFile, "mesh.json.tmp")
            tmp.writeText(root.toString(), Charsets.UTF_8)
            tmp.renameTo(stateFile)
        }
    }

    private fun loadResumeEntries() {
        runCatching {
            if (!resumeFile.exists()) return
            val arr = JSONArray(resumeFile.readText(Charsets.UTF_8))
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val key = o.optString("itemKey", "")
                if (key.isEmpty()) continue
                resumeEntries[key] = MeshResumeEntry(
                    itemKey = key,
                    titleKey = o.optString("titleKey", MeshProtocol.normalizeTitleKey(o.optString("title", ""))),
                    title = o.optString("title", ""),
                    positionSec = o.optInt("positionSec", 0),
                    durationSec = o.optInt("durationSec", 0),
                    progressRatio = o.optDouble("progressRatio", 0.0),
                    completed = o.optBoolean("completed", false),
                    sourceDeviceId = o.optString("sourceDeviceId", ""),
                    updatedByDeviceId = o.optString("updatedByDeviceId", ""),
                    updatedByDeviceName = o.optString("updatedByDeviceName", ""),
                    updatedAt = o.optLong("updatedAt", 0L)
                )
            }
        }
    }

    @Synchronized
    private fun persistResumeEntries() {
        runCatching {
            val arr = JSONArray()
            for (e in resumeEntries.values.sortedByDescending { it.updatedAt }.take(500)) {
                arr.put(JSONObject().apply {
                    put("itemKey", e.itemKey)
                    put("titleKey", e.titleKey)
                    put("title", e.title)
                    put("positionSec", e.positionSec)
                    put("durationSec", e.durationSec)
                    put("progressRatio", e.progressRatio)
                    put("completed", e.completed)
                    put("sourceDeviceId", e.sourceDeviceId)
                    put("updatedByDeviceId", e.updatedByDeviceId)
                    put("updatedByDeviceName", e.updatedByDeviceName)
                    put("updatedAt", e.updatedAt)
                })
            }
            resumeFile.writeText(arr.toString(), Charsets.UTF_8)
        }
    }

    fun collectLocalLanAddresses(port: Int = meshPort): List<String> {
        if (port <= 0) return emptyList()
        val preferred = LinkedHashSet<String>()
        val secondary = LinkedHashSet<String>()
        runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return emptyList()
            while (ifaces.hasMoreElements()) {
                val nif = ifaces.nextElement()
                if (!nif.isUp || nif.isLoopback) continue
                val ifaceName = (nif.name ?: "").lowercase(Locale.US)
                // Skip cellular carrier CGNAT interfaces (not reachable as LAN peers)
                if (ifaceName.startsWith("rmnet") || ifaceName.startsWith("ccmni") ||
                    ifaceName.startsWith("pdp") || ifaceName.startsWith("v4-rmnet")
                ) {
                    continue
                }
                val isPrimaryLan = ifaceName.startsWith("wlan") || ifaceName.startsWith("ap") ||
                    ifaceName.startsWith("swlan") || ifaceName.startsWith("rndis") ||
                    ifaceName.startsWith("usb") || ifaceName.startsWith("eth")
                val addrs = nif.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val ip = addr.hostAddress ?: continue
                        if (ip.startsWith("169.254.")) continue
                        if (isPrimaryLan) preferred.add("$ip:$port") else secondary.add("$ip:$port")
                    }
                }
            }
        }
        return (preferred + secondary).toList()
    }

    private val lanBlockedUntil = ConcurrentHashMap<String, Pair<String, Long>>()
    private val beaconSyncAt = ConcurrentHashMap<String, Long>()
    @Volatile private var lastDefaultNetworkHandle: Long? = null

    private fun isLanAddressBlocked(deviceId: String, address: String): Boolean {
        val entry = lanBlockedUntil[deviceId] ?: return false
        return entry.first == address && System.currentTimeMillis() < entry.second
    }

    private fun registerNetworkChangeCallback() {
        runCatching {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    val handle = runCatching { network.networkHandle }.getOrNull()
                    val prev = lastDefaultNetworkHandle
                    lastDefaultNetworkHandle = handle
                    if (prev != null && prev != handle) {
                        handleNetworkTransition()
                    }
                }

                override fun onLost(network: Network) {
                    val handle = runCatching { network.networkHandle }.getOrNull()
                    if (lastDefaultNetworkHandle != null && handle == lastDefaultNetworkHandle) {
                        lastDefaultNetworkHandle = -1L
                        handleNetworkTransition()
                    }
                }
            })
        }
    }

    private fun handleNetworkTransition() {
        lanBlockedUntil.clear()
        activeRoutes.clear()
        cloudRelay?.onNetworkChanged()
        scope.launch {
            delay(900L)
            runCatching { syncAllPeers(silent = true) }
        }
    }

    private fun findLocalLanNetwork(): Network? {
        try {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                ?: return null
            val all = cm.allNetworks
            var fallback: Network? = null
            for (net in all) {
                val caps = cm.getNetworkCapabilities(net) ?: continue
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return net
                if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) && fallback == null) fallback = net
            }
            return fallback
        } catch (_: Throwable) {
            return null
        }
    }

    // -----------------------------------------------------------------------
    // Local Media Catalog (Active Torrents + Download/Svorrent folder)
    // -----------------------------------------------------------------------
    fun buildLocalCatalog(): List<MeshMediaItem> {
        val result = ArrayList<MeshMediaItem>()
        val seenPaths = HashSet<String>()
        val resolved = HashMap<String, ResolvedLocalMedia>()
        val rootDir = runCatching { SvorrentEngine.downloadDir }.getOrNull()

        // 1. Active & completed torrents from SvorrentEngine
        for (t in SvorrentEngine.torrents.value) {
            val pPath = t.primaryVideoFile ?: continue
            val f = File(pPath)
            if (!f.exists() || !f.isFile || f.length() <= 0L) continue
            val canon = runCatching { f.canonicalPath }.getOrNull() ?: continue
            seenPaths.add(canon)

            val itemId = MeshProtocol.sha256Hex("torrent:${t.infoHash}:${f.name}").take(24)
            val subs = findSidecarSubtitles(f)
            val totalSize = max(f.length(), t.length)
            val dur = estimateDurationSec(totalSize)
            val resume = findResume(itemId, f.name)
            val item = MeshMediaItem(
                itemId = itemId,
                infoHash = t.infoHash,
                title = t.name.ifBlank { f.name },
                fileName = f.name,
                ext = ".${f.extension.lowercase(Locale.US)}",
                mimeType = MeshProtocol.mimeForFile(f.name),
                size = totalSize,
                progress = t.progress.toDouble(),
                done = t.done,
                isActiveDownload = !t.done && !t.paused,
                duration = dur,
                bitrateBps = if (dur > 0) (totalSize * 8L) / dur else 8_000_000L,
                tags = extractTags(t.name.ifBlank { f.name }),
                subtitles = subs.mapIndexed { idx, sf -> MeshSubtitleItem(idx, sf.name, ".${sf.extension.lowercase(Locale.US)}") },
                mtime = f.lastModified(),
                resumePositionSec = resume?.positionSec ?: 0,
                resumeProgress = resume?.progressRatio ?: 0.0
            )
            result.add(item)
            resolved[itemId] = ResolvedLocalMedia(item, f, subs)
        }

        // 2. Standalone media files inside Download/Svorrent
        if (rootDir != null && rootDir.exists()) {
            val files = ArrayList<File>()
            collectVideoFiles(rootDir, files, depth = 0)
            for (f in files) {
                val canon = runCatching { f.canonicalPath }.getOrNull() ?: continue
                if (canon in seenPaths) continue
                seenPaths.add(canon)
                val itemId = MeshProtocol.sha256Hex("folder:${f.parentFile?.name ?: ""}:${f.name}").take(24)
                val subs = findSidecarSubtitles(f)
                val dur = estimateDurationSec(f.length())
                val resume = findResume(itemId, f.name)
                val item = MeshMediaItem(
                    itemId = itemId,
                    title = f.name,
                    fileName = f.name,
                    ext = ".${f.extension.lowercase(Locale.US)}",
                    mimeType = MeshProtocol.mimeForFile(f.name),
                    size = f.length(),
                    progress = 1.0,
                    done = true,
                    duration = dur,
                    bitrateBps = if (dur > 0) (f.length() * 8L) / dur else 8_000_000L,
                    tags = extractTags(f.name),
                    subtitles = subs.mapIndexed { idx, sf -> MeshSubtitleItem(idx, sf.name, ".${sf.extension.lowercase(Locale.US)}") },
                    mtime = f.lastModified(),
                    resumePositionSec = resume?.positionSec ?: 0,
                    resumeProgress = resume?.progressRatio ?: 0.0
                )
                result.add(item)
                resolved[itemId] = ResolvedLocalMedia(item, f, subs)
            }
        }

        resolvedLocalItems.clear()
        resolvedLocalItems.putAll(resolved)
        result.sortByDescending { it.mtime }
        return result
    }

    private fun collectVideoFiles(dir: File, out: MutableList<File>, depth: Int) {
        if (depth > 2) return
        val list = dir.listFiles() ?: return
        for (f in list) {
            if (f.isDirectory) {
                collectVideoFiles(f, out, depth + 1)
            } else if (f.isFile && f.length() > 1024L) {
                val ext = ".${f.extension.lowercase(Locale.US)}"
                if (ext in VIDEO_EXTENSIONS && !f.name.endsWith(".svorrent-part")) {
                    out.add(f)
                }
            }
        }
    }

    private fun findSidecarSubtitles(videoFile: File): List<File> {
        val dir = videoFile.parentFile ?: return emptyList()
        val stem = videoFile.nameWithoutExtension.lowercase(Locale.US)
        val subs = ArrayList<File>()
        val entries = dir.listFiles() ?: return emptyList()
        for (f in entries) {
            if (f.isFile) {
                val ext = ".${f.extension.lowercase(Locale.US)}"
                if (ext in SUB_EXTENSIONS && (f.nameWithoutExtension.lowercase(Locale.US).startsWith(stem) || entries.size <= 8)) {
                    subs.add(f)
                }
            }
        }
        return subs.take(8)
    }

    private fun estimateDurationSec(sizeBytes: Long): Int {
        if (sizeBytes <= 0L) return 5400
        return when {
            sizeBytes > 25L * 1024 * 1024 * 1024 -> (sizeBytes / (5.6 * 1024 * 1024)).toInt().coerceIn(3600, 14400)
            sizeBytes > 4L * 1024 * 1024 * 1024 -> (sizeBytes / (1.25 * 1024 * 1024)).toInt().coerceIn(3600, 10800)
            else -> (sizeBytes / (0.44 * 1024 * 1024)).toInt().coerceIn(1800, 7200)
        }
    }

    private fun extractTags(name: String): List<String> {
        val tags = ArrayList<String>()
        val lower = name.lowercase(Locale.US)
        when {
            Regex("(?:^|[^a-z0-9])(2160p|4k|uhd)(?:$|[^a-z0-9])").containsMatchIn(lower) -> tags.add("4K")
            Regex("(?:^|[^a-z0-9])1080[pi](?:$|[^a-z0-9])").containsMatchIn(lower) -> tags.add("1080p")
            Regex("(?:^|[^a-z0-9])720p(?:$|[^a-z0-9])").containsMatchIn(lower) -> tags.add("720p")
        }
        when {
            lower.contains("remux") -> tags.add("Remux")
            lower.contains("bluray") || lower.contains("blu-ray") || lower.contains("bdrip") -> tags.add("BluRay")
            lower.contains("web-dl") || lower.contains("webdl") || lower.contains("webrip") -> tags.add("WEB-DL")
        }
        if (lower.contains("hevc") || lower.contains("x265") || lower.contains("h265")) tags.add("HEVC")
        return tags.take(4)
    }

    private fun findResume(itemId: String, title: String): MeshResumeEntry? {
        resumeEntries[itemId]?.let { return it }
        val key = MeshProtocol.normalizeTitleKey(title)
        if (key.isEmpty()) return null
        return resumeEntries.values.filter { it.titleKey == key }.maxByOrNull { it.updatedAt }
    }

    // -----------------------------------------------------------------------
    // Phase 1: Embedded Authenticated Mesh Peer HTTP Server (0.0.0.0:51590)
    // -----------------------------------------------------------------------
    private fun startPeerHttpServer() {
        var srv: ServerSocket? = null
        for (p in PREFERRED_MESH_PORT until PREFERRED_MESH_PORT + 10) {
            try {
                srv = ServerSocket().apply {
                    reuseAddress = true
                    bind(InetSocketAddress("0.0.0.0", p))
                }
                break
            } catch (_: Exception) {
            }
        }
        if (srv == null) {
            srv = ServerSocket().apply {
                reuseAddress = true
                bind(InetSocketAddress("0.0.0.0", 0))
            }
        }
        peerServerSocket = srv
        meshPort = srv.localPort

        serverExecutor.execute {
            while (!srv.isClosed) {
                try {
                    val client = srv.accept()
                    serverExecutor.execute { handlePeerSocket(client) }
                } catch (_: Exception) {
                    if (srv.isClosed) break
                }
            }
        }
    }

    private fun handlePeerSocket(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 20_000
            val input = BufferedInputStream(sock.getInputStream())
            val output = sock.getOutputStream()

            val requestLine = readAsciiLine(input) ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val method = parts[0].uppercase(Locale.US)
            val rawPath = parts[1]

            val headers = LinkedHashMap<String, String>()
            while (true) {
                val line = readAsciiLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    headers[line.substring(0, colon).trim().lowercase(Locale.US)] =
                        line.substring(colon + 1).trim()
                }
            }

            val contentLen = headers["content-length"]?.toIntOrNull()?.coerceIn(0, 256 * 1024) ?: 0
            val bodyBytes = if (contentLen > 0) readExact(input, contentLen) else ByteArray(0)
            val remoteIp = sock.inetAddress?.hostAddress ?: ""

            // Streaming file range directly from disk avoids allocating full file in RAM
            val qIdx = rawPath.indexOf('?')
            val pathname = if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath
            val directMatch = Regex("^/mesh/direct/([a-f0-9]{64})(?:/.*)?$").matchEntire(pathname)
            if ((method == "GET" || method == "HEAD") && directMatch != null) {
                val cleanRemote = remoteIp.removePrefix("::ffff:")
                val isLocalPeer = cleanRemote == "127.0.0.1" || cleanRemote == "::1" ||
                    cleanRemote.startsWith("fe80:", ignoreCase = true) || MeshProtocol.isPrivateIpv4(cleanRemote)
                if (!isLocalPeer) {
                    writeHttpResponse(output, 403, mapOf("Content-Type" to "application/json"), """{"error":"Direct stream restricted to local LAN"}""".toByteArray())
                    return
                }
                val entry = directTokens[directMatch.groupValues[1]]
                if (entry == null || entry.expiresAt < System.currentTimeMillis()) {
                    directTokens.remove(directMatch.groupValues[1])
                    writeHttpResponse(output, 403, mapOf("Content-Type" to "application/json"), """{"error":"Direct stream token expired or invalid"}""".toByteArray())
                    return
                }
                serveDirectMediaFile(output, method, entry.itemId, headers["range"])
                return
            }
            val mediaMatch = Regex("^/mesh/media/([a-zA-Z0-9_-]{8,64})$").matchEntire(pathname)
            if ((method == "GET" || method == "HEAD") && mediaMatch != null) {
                val (authOk, authMsg) = MeshProtocol.verifyAuthHeaders(headers, method, rawPath, ::resolvePeerSecret)
                if (!authOk) {
                    writeHttpResponse(output, 401, mapOf("Content-Type" to "application/json"), """{"error":"$authMsg"}""".toByteArray())
                    return
                }
                serveDirectMediaFile(output, method, mediaMatch.groupValues[1], headers["range"])
                return
            }

            val resp = handleVirtualMeshRequest(method, rawPath, headers, bodyBytes, remoteIp)
            writeHttpResponse(output, resp.status, resp.headers, if (method == "HEAD") ByteArray(0) else resp.body)
        }
    }

    private fun serveDirectMediaFile(output: OutputStream, method: String, itemId: String, rangeHeader: String?) {
        val resolved = resolvedLocalItems[itemId] ?: run {
            buildLocalCatalog()
            resolvedLocalItems[itemId]
        }
        if (resolved == null || !resolved.file.exists()) {
            writeHttpResponse(output, 404, mapOf("Content-Type" to "application/json"), """{"error":"Media item not found"}""".toByteArray())
            return
        }
        val file = resolved.file
        val fileSize = file.length()
        val mime = MeshProtocol.mimeForFile(file.name)

        val start: Long
        val end: Long
        val status: Int
        if (!rangeHeader.isNullOrBlank()) {
            val parsed = MeshProtocol.parseHttpRange(rangeHeader, fileSize)
            if (parsed == null) {
                writeHttpResponse(output, 416, mapOf("Content-Range" to "bytes */$fileSize"), ByteArray(0))
                return
            }
            start = parsed.start
            end = parsed.end
            status = 206
        } else {
            start = 0L
            end = fileSize - 1L
            status = 200
        }

        val length = end - start + 1L
        val respHeaders = LinkedHashMap<String, String>().apply {
            put("Content-Type", mime)
            put("Accept-Ranges", "bytes")
            put("Content-Length", length.toString())
            put("Cache-Control", "no-store")
            if (status == 206) put("Content-Range", "bytes $start-$end/$fileSize")
        }
        writeHttpHeaders(output, status, respHeaders)
        if (method == "HEAD") {
            output.flush()
            return
        }
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            val buf = ByteArray(64 * 1024)
            var remaining = length
            while (remaining > 0L) {
                val toRead = min(buf.size.toLong(), remaining).toInt()
                val n = raf.read(buf, 0, toRead)
                if (n <= 0) break
                output.write(buf, 0, n)
                remaining -= n.toLong()
            }
            output.flush()
        }
    }

    private fun resolvePeerSecret(callerDeviceId: String): String? {
        if (callerDeviceId == deviceId) return meshSecret
        return peers[callerDeviceId]?.meshSecret
    }

    private fun handleVirtualMeshRequest(
        method: String,
        rawPath: String,
        headers: Map<String, String>,
        bodyBytes: ByteArray,
        remoteIp: String
    ): HttpResp {
        val qIdx = rawPath.indexOf('?')
        val pathname = if (qIdx >= 0) rawPath.substring(0, qIdx) else rawPath
        val query = if (qIdx >= 0) rawPath.substring(qIdx + 1) else ""

        fun json(status: Int, obj: JSONObject): HttpResp = HttpResp(
            status = status,
            headers = mapOf("Content-Type" to "application/json", "Cache-Control" to "no-store"),
            body = obj.toString().toByteArray(Charsets.UTF_8)
        )

        if (method == "POST" && pathname == "/mesh/pair/accept") {
            val req = runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
            val token = req.optString("pairToken", "")
            val exp = pairingTokens.remove(token)
            if (exp == null || exp <= System.currentTimeMillis()) {
                return json(403, JSONObject().put("error", "Pairing code expired or already used"))
            }
            val callerId = req.optString("deviceId", "")
            if (!MeshProtocol.isSafeMeshId(callerId)) {
                return json(400, JSONObject().put("error", "Invalid caller deviceId"))
            }
            val isP2pRemote = remoteIp.startsWith("p2p:")
            val p2pUdpAddr = if (isP2pRemote) remoteIp.substring(4) else ""
            val cleanRemoteIp = if (isP2pRemote) "" else remoteIp
            val lanList = ArrayList<String>()
            val callerPort = req.optInt("meshPort", 0)
            if (cleanRemoteIp.isNotBlank() && cleanRemoteIp != "relay" && cleanRemoteIp != "cloud" && callerPort in 1..65535) {
                lanList.add("$cleanRemoteIp:$callerPort")
            }
            val reqLans = req.optJSONArray("lanAddresses") ?: JSONArray()
            for (i in 0 until reqLans.length()) {
                val a = reqLans.optString(i, "")
                if (a.isNotBlank() && a !in lanList) lanList.add(a)
            }

            peers[callerId] = PairedDeviceInfo(
                deviceId = callerId,
                deviceName = req.optString("deviceName", "Svorrent Device").take(48),
                platform = req.optString("platform", "unknown").take(20),
                meshId = meshId,
                meshSecret = meshSecret,
                lanAddresses = lanList.take(8),
                publicUdpAddress = p2pUdpAddr.ifBlank { req.optString("publicUdpAddress", "") },
                remoteEndpoint = req.optString("remoteEndpoint", ""),
                relayUrl = req.optString("relayUrl", relayUrl),
                addedAt = System.currentTimeMillis(),
                lastSeenAt = System.currentTimeMillis(),
                online = true,
                transport = when {
                    remoteIp == "relay" -> "relay"
                    remoteIp == "cloud" -> "cloud"
                    isP2pRemote -> "p2p"
                    else -> "lan"
                }
            )
            persistIdentityAndPeers()
            publishState()

            val hostObj = JSONObject().apply {
                put("deviceId", deviceId)
                put("deviceName", deviceName)
                put("platform", "android")
                put("meshId", meshId)
                put("meshPort", meshPort)
                put("lanAddresses", JSONArray(collectLocalLanAddresses()))
                put("publicUdpAddress", p2pUdp?.getPublicAddressString() ?: "")
                put("remoteEndpoint", remoteEndpoint)
                put("relayUrl", relayUrl)
            }
            val knownArr = JSONArray()
            for (p in peers.values) {
                if (p.deviceId == callerId) continue
                knownArr.put(JSONObject().apply {
                    put("deviceId", p.deviceId)
                    put("deviceName", p.deviceName)
                    put("platform", p.platform)
                    put("lanAddresses", JSONArray(p.lanAddresses))
                    put("publicUdpAddress", p.publicUdpAddress)
                    put("remoteEndpoint", p.remoteEndpoint)
                    put("relayUrl", p.relayUrl)
                })
            }
            return json(200, JSONObject().put("ok", true).put("host", hostObj).put("knownPeers", knownArr))
        }

        val (authOk, authResult) = MeshProtocol.verifyAuthHeaders(headers, method, rawPath, ::resolvePeerSecret)
        if (!authOk) {
            return json(401, JSONObject().put("error", authResult))
        }

        if (method == "GET" && pathname == "/mesh/ping") {
            return json(200, JSONObject().apply {
                put("ok", true)
                put("deviceId", deviceId)
                put("deviceName", deviceName)
                put("platform", "android")
                put("meshId", meshId)
                put("meshPort", meshPort)
                put("serverTime", System.currentTimeMillis())
                put("capabilities", JSONObject().apply {
                    put("rangeStreaming", true)
                    put("subtitles", true)
                    put("probe", true)
                    put("resumeSync", true)
                    put("hlsTranscode", false)
                    put("remotePlay", true)
                    put("directToken", true)
                })
            })
        }

        if (method == "POST" && pathname == "/mesh/direct/token") {
            val req = runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
            val reqItemId = req.optString("itemId", "").trim()
            val resolved = resolvedLocalItems[reqItemId] ?: run {
                buildLocalCatalog()
                resolvedLocalItems[reqItemId]
            }
            if (resolved == null || !resolved.file.exists()) {
                return json(404, JSONObject().put("error", "Media item not found"))
            }
            val now = System.currentTimeMillis()
            directTokens.entries.removeIf { it.value.expiresAt <= now }
            if (directTokens.size >= 64) {
                directTokens.keys.firstOrNull()?.let { directTokens.remove(it) }
            }
            val token = MeshProtocol.randomHex(32)
            val expiresAt = now + 6L * 60L * 60L * 1000L
            directTokens[token] = DirectTokenEntry(reqItemId, expiresAt)
            val safeName = resolved.file.name.replace(Regex("[^a-zA-Z0-9._-]"), "_").ifBlank { "video.mkv" }
            return json(200, JSONObject().apply {
                put("ok", true)
                put("token", token)
                put("path", "/mesh/direct/$token/$safeName")
                put("expiresAt", expiresAt)
            })
        }

        if (method == "POST" && pathname == "/mesh/p2p/signal") {
            val req = runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
            val callerUdp = MeshProtocol.parseSafeEndpoint(req.optString("publicUdpAddress", ""))?.address ?: ""
            val udp = p2pUdp
            if (udp != null) {
                if (udp.getPublicAddressString().isBlank()) runCatching { udp.refreshStun() }
                val peerSec = resolvePeerSecret(authResult)
                if (callerUdp.isNotBlank() && peerSec != null) {
                    peers[authResult]?.let { existing ->
                        peers[authResult] = existing.copy(publicUdpAddress = callerUdp)
                    }
                    scope.launch {
                        runCatching {
                            udp.punchToPeerBlocking(
                                targetDeviceId = authResult,
                                secret = peerSec,
                                directEndpoints = listOf(callerUdp),
                                timeoutMs = 4500L
                            )
                        }
                    }
                }
            }
            return json(200, JSONObject().put("ok", true).put("publicUdpAddress", udp?.getPublicAddressString() ?: ""))
        }

        if (method == "GET" && pathname == "/mesh/catalog") {
            val items = buildLocalCatalog()
            val resumeArr = JSONArray()
            for (r in resumeEntries.values.take(150)) {
                resumeArr.put(JSONObject().apply {
                    put("itemKey", r.itemKey)
                    put("title", r.title)
                    put("positionSec", r.positionSec)
                    put("durationSec", r.durationSec)
                    put("progressRatio", r.progressRatio)
                    put("completed", r.completed)
                    put("updatedByDeviceId", r.updatedByDeviceId)
                    put("updatedByDeviceName", r.updatedByDeviceName)
                    put("updatedAt", r.updatedAt)
                })
            }
            return json(200, JSONObject().apply {
                put("items", serializeCatalogItems(items))
                put("resumeEntries", resumeArr)
                put("generatedAt", System.currentTimeMillis())
            })
        }

        if ((method == "GET" || method == "POST") && pathname == "/mesh/probe") {
            val bytesParam = Regex("bytes=(\\d+)").find(query)?.groupValues?.get(1)?.toIntOrNull() ?: 524288
            val size = bytesParam.coerceIn(16 * 1024, 2 * 1024 * 1024)
            val payload = ByteArray(size) { 0x53 }
            return HttpResp(
                status = 200,
                headers = mapOf(
                    "Content-Type" to "application/octet-stream",
                    "Content-Length" to size.toString()
                ),
                body = payload
            )
        }

        if (pathname == "/mesh/sync/resume") {
            if (method == "POST") {
                val req = runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
                mergeRemoteResume(req.optJSONArray("entries"))
            }
            val arr = JSONArray()
            for (r in resumeEntries.values.take(150)) {
                arr.put(JSONObject().apply {
                    put("itemKey", r.itemKey)
                    put("title", r.title)
                    put("positionSec", r.positionSec)
                    put("durationSec", r.durationSec)
                    put("progressRatio", r.progressRatio)
                    put("completed", r.completed)
                    put("updatedAt", r.updatedAt)
                })
            }
            return json(200, JSONObject().put("ok", true).put("entries", arr))
        }

        if (method == "POST" && pathname == "/mesh/remote/play") {
            val req = runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
            val sourceId = req.optString("sourceDeviceId", authResult)
            val itemId = req.optString("itemId", "")
            val quality = req.optString("quality", "auto")
            val startSec = req.optInt("startTimeSec", 0)
            scope.launch {
                runCatching {
                    val prepared = prepareStream(sourceId, itemId, quality, startSec)
                    _remotePlayEvents.tryEmit(
                        RemotePlayLaunchEvent(
                            streamUrl = prepared.localUrl,
                            title = prepared.title,
                            subtitlePath = prepared.subtitlePath,
                            startTimeSec = startSec
                        )
                    )
                }
            }
            return json(200, JSONObject().put("ok", true).put("launched", true))
        }

        if (method == "POST" && pathname == "/mesh/remote/download") {
            val req = runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrElse { JSONObject() }
            val magnet = req.optString("magnet", "").trim()
            if (!magnet.startsWith("magnet:?", ignoreCase = true) || magnet.length > 8192) {
                return json(400, JSONObject().put("error", "Valid magnet URI is required"))
            }
            val added = SvorrentEngine.addMagnet(magnet)
            return if (added.isSuccess) {
                json(200, JSONObject().put("ok", true).put("queued", true))
            } else {
                json(500, JSONObject().put("error", added.exceptionOrNull()?.message ?: "Failed to queue magnet"))
            }
        }

        // Virtual range read (used when serving over E2EE Relay!)
        val mediaMatch = Regex("^/mesh/media/([a-zA-Z0-9_-]{8,64})$").matchEntire(pathname)
        if ((method == "GET" || method == "HEAD") && mediaMatch != null) {
            val resolved = resolvedLocalItems[mediaMatch.groupValues[1]] ?: run {
                buildLocalCatalog()
                resolvedLocalItems[mediaMatch.groupValues[1]]
            }
            if (resolved == null || !resolved.file.exists()) {
                return json(404, JSONObject().put("error", "Media item not found"))
            }
            val fileSize = resolved.file.length()
            val rangeHdr = headers["range"]
            val parsed = if (!rangeHdr.isNullOrBlank()) MeshProtocol.parseHttpRange(rangeHdr, fileSize) else null
            val start = parsed?.start ?: 0L
            val end = parsed?.end ?: min(fileSize - 1L, 2L * 1024 * 1024 - 1L)
            val len = (end - start + 1L).toInt().coerceAtLeast(0)
            val out = ByteArray(len)
            if (method != "HEAD" && len > 0) {
                RandomAccessFile(resolved.file, "r").use { raf ->
                    raf.seek(start)
                    raf.readFully(out)
                }
            }
            return HttpResp(
                status = if (parsed != null) 206 else 200,
                headers = mapOf(
                    "Content-Type" to MeshProtocol.mimeForFile(resolved.file.name),
                    "Content-Range" to "bytes $start-$end/$fileSize",
                    "Content-Length" to len.toString()
                ),
                body = out
            )
        }

        val subMatch = Regex("^/mesh/media/([a-zA-Z0-9_-]{8,64})/subtitle/(\\d{1,2})$").matchEntire(pathname)
        if (method == "GET" && subMatch != null) {
            val resolved = resolvedLocalItems[subMatch.groupValues[1]]
            val idx = subMatch.groupValues[2].toIntOrNull() ?: -1
            val sf = resolved?.subtitles?.getOrNull(idx)
            if (sf == null || !sf.exists()) return json(404, JSONObject().put("error", "Subtitle not found"))
            val bytes = sf.readBytes()
            return HttpResp(
                status = 200,
                headers = mapOf("Content-Type" to MeshProtocol.mimeForFile(sf.name), "Content-Length" to bytes.size.toString()),
                body = bytes
            )
        }

        return json(404, JSONObject().put("error", "Unknown mesh endpoint"))
    }

    // -----------------------------------------------------------------------
    // Localhost Virtual Stream Proxy (127.0.0.1 -> VLC / Android Video Player)
    // -----------------------------------------------------------------------
    private fun startLocalProxyServer() {
        val srv = ServerSocket().apply {
            reuseAddress = true
            bind(InetSocketAddress("127.0.0.1", 0))
        }
        localProxySocket = srv
        localProxyPort = srv.localPort

        serverExecutor.execute {
            while (!srv.isClosed) {
                try {
                    val client = srv.accept()
                    serverExecutor.execute { handleLocalProxyClient(client) }
                } catch (_: Exception) {
                    if (srv.isClosed) break
                }
            }
        }
    }

    private fun handleLocalProxyClient(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 30_000
            val input = BufferedInputStream(sock.getInputStream())
            val output = sock.getOutputStream()

            val requestLine = readAsciiLine(input) ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val method = parts[0].uppercase(Locale.US)
            val rawPath = parts[1].substringBefore('?')

            val headers = LinkedHashMap<String, String>()
            while (true) {
                val line = readAsciiLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) headers[line.substring(0, colon).trim().lowercase(Locale.US)] = line.substring(colon + 1).trim()
            }

            // HLS playlist: /proxy/<sessionId>/hls/<name>.m3u8 (including index.m3u8)
            val hlsPlMatch = Regex("^/proxy/([a-zA-Z0-9_-]+)/hls/[^/]+\\.m3u8$").matchEntire(rawPath)
            if (hlsPlMatch != null) {
                val sess = proxySessions[hlsPlMatch.groupValues[1]]
                if (sess == null || sess.closed.get()) {
                    writeHttpResponse(output, 404, emptyMap(), ByteArray(0))
                    return
                }
                val qs = buildHlsQuery(sess.plan)
                val rawM3u8 = sess.hlsPlaylistRaw ?: run {
                    val r = requestPeerBlocking(sess.deviceId, "GET", "/mesh/media/${sess.item.itemId}/hls/index.m3u8$qs")
                    String(r.body, Charsets.UTF_8).also { sess.hlsPlaylistRaw = it }
                }
                val rewritten = rawM3u8.replace(Regex("^seg/(\\d+)\\.ts$", RegexOption.MULTILINE)) { m ->
                    "/proxy/${sess.sessionId}/hls/seg/${m.groupValues[1]}.ts"
                }
                writeHttpResponse(output, 200, mapOf("Content-Type" to "application/vnd.apple.mpegurl; charset=utf-8"), rewritten.toByteArray(Charsets.UTF_8))
                return
            }

            // HLS segment: /proxy/<sessionId>/hls/seg/<idx>.ts
            val hlsSegMatch = Regex("^/proxy/([a-zA-Z0-9_-]+)/hls/seg/(\\d+)\\.ts$").matchEntire(rawPath)
            if (hlsSegMatch != null) {
                val sess = proxySessions[hlsSegMatch.groupValues[1]]
                val segIdx = hlsSegMatch.groupValues[2].toIntOrNull() ?: 0
                if (sess == null || sess.closed.get()) {
                    writeHttpResponse(output, 404, emptyMap(), ByteArray(0))
                    return
                }
                val qs = buildHlsQuery(sess.plan)
                sess.lastHlsSegIdx = segIdx
                sess.status = "streaming"
                val bytes = sess.hlsCache[segIdx] ?: run {
                    val r = requestPeerBlocking(sess.deviceId, "GET", "/mesh/media/${sess.item.itemId}/hls/seg/$segIdx.ts$qs", timeoutMs = 35_000)
                    r.body.also {
                        sess.hlsCache[segIdx] = it
                        if (sess.hlsCache.size > 24) {
                            sess.hlsCache.keys.filter { k -> k < segIdx - 2 || k > segIdx + 16 }.forEach { k -> sess.hlsCache.remove(k) }
                        }
                    }
                }
                prefetchHlsSegments(sess, segIdx + 1, 8)
                recordLocalResume(sess.item.itemId, sess.item.title, segIdx * 4, sess.item.duration, sess.deviceId)
                writeHttpResponse(output, 200, mapOf("Content-Type" to "video/mp2t", "Content-Length" to bytes.size.toString()), bytes)
                return
            }

            // Direct Byte-Range stream: /proxy/<sessionId>/<filename>
            val streamMatch = Regex("^/proxy/([a-zA-Z0-9_-]+)/.+$").matchEntire(rawPath)
            if (streamMatch != null) {
                val sess = proxySessions[streamMatch.groupValues[1]]
                if (sess == null || sess.closed.get()) {
                    writeHttpResponse(output, 404, emptyMap(), ByteArray(0))
                    return
                }
                sess.status = "streaming"
                sess.lastActivityAt.set(System.currentTimeMillis())

                val fileSize = sess.item.size
                val rangeHdr = headers["range"]
                val start: Long
                val end: Long
                val status: Int
                if (!rangeHdr.isNullOrBlank()) {
                    val parsed = MeshProtocol.parseHttpRange(rangeHdr, fileSize)
                    if (parsed == null) {
                        writeHttpResponse(output, 416, mapOf("Content-Range" to "bytes */$fileSize"), ByteArray(0))
                        return
                    }
                    start = parsed.start
                    end = parsed.end
                    status = 206
                } else {
                    start = 0L
                    end = fileSize - 1L
                    status = 200
                }

                val respHeaders = LinkedHashMap<String, String>().apply {
                    put("Content-Type", sess.item.mimeType)
                    put("Accept-Ranges", "bytes")
                    put("Content-Length", (end - start + 1L).toString())
                    put("Cache-Control", "no-store")
                    if (status == 206) put("Content-Range", "bytes $start-$end/$fileSize")
                }
                writeHttpHeaders(output, status, respHeaders)
                if (method == "HEAD") {
                    output.flush()
                    return
                }

                var cursor = start
                val step = min(sess.plan.chunkSize.toLong(), 512L * 1024L)
                while (cursor <= end && !sess.closed.get()) {
                    val sliceEnd = min(end, cursor + step - 1L)
                    val data = readSessionRange(sess, cursor, sliceEnd)
                    output.write(data)
                    cursor = sliceEnd + 1L
                }
                output.flush()
                return
            }

            writeHttpResponse(output, 404, emptyMap(), ByteArray(0))
        }
    }

    private fun buildHlsQuery(plan: MeshStreamPlan): String {
        val sb = StringBuilder("?preset=${plan.preset}")
        if (plan.targetBitrateKbps > 0) sb.append("&bitrateKbps=${plan.targetBitrateKbps}")
        return sb.toString()
    }

    private fun ensureChunkCached(sess: LocalProxySession, idx: Int) {
        if (idx < 0 || idx >= sess.totalChunks || sess.closed.get()) return
        if (sess.chunkState[idx] == 2) return
        val lock = sess.chunkLocks.computeIfAbsent(idx) { Any() }
        synchronized(lock) {
            if (sess.chunkState[idx] == 2 || sess.closed.get()) return
            sess.chunkState[idx] = 1
            val (start, end) = sess.chunkBounds(idx)
            var lastErr: Throwable? = null
            for (attempt in 0 until 3) {
                if (sess.closed.get()) return
                try {
                    val t0 = System.nanoTime()
                    val r = requestPeerBlocking(
                        sess.deviceId,
                        "GET",
                        "/mesh/media/${sess.item.itemId}",
                        extraHeaders = mapOf("Range" to "bytes=$start-$end"),
                        timeoutMs = 20_000
                    )
                    if (r.status != 206 && r.status != 200) throw IllegalStateException("Range HTTP ${r.status}")
                    val raf = sess.raf ?: throw IllegalStateException("Direct session has no disk cache")
                    synchronized(raf) {
                        raf.seek(start)
                        raf.write(r.body)
                    }
                    val elapsedMs = max(1L, (System.nanoTime() - t0) / 1_000_000L)
                    sess.speedBytesPerSec = (r.body.size.toLong() * 1000L) / elapsedMs
                    sess.chunkState[idx] = 2
                    activeRoutes[sess.deviceId]?.let { sess.activeTransport = it.transport }
                    sess.lastActivityAt.set(System.currentTimeMillis())
                    return
                } catch (t: Throwable) {
                    lastErr = t
                    Thread.sleep(200L * (attempt + 1))
                }
            }
            sess.chunkState[idx] = 0
            throw lastErr ?: IllegalStateException("Failed to fetch stream chunk $idx")
        }
    }

    private fun readSessionRange(sess: LocalProxySession, start: Long, end: Long): ByteArray {
        val firstChunk = (start / sess.plan.chunkSize).toInt()
        val lastChunk = (end / sess.plan.chunkSize).toInt()
        sess.readCursorChunk = firstChunk
        for (c in firstChunk..lastChunk) {
            ensureChunkCached(sess, c)
        }
        val len = (end - start + 1L).toInt()
        val buf = ByteArray(len)
        val raf = sess.raf ?: throw IllegalStateException("Direct session has no disk cache")
        synchronized(raf) {
            raf.seek(start)
            raf.readFully(buf)
        }

        // Bounded parallel background read-ahead ahead of VLC's playhead (keeps up to 64 MB cached ahead)
        scheduleParallelReadAhead(sess)

        val ratio = end.toDouble() / max(1L, sess.item.size).toDouble()
        if (ratio in 0.02..0.96 && sess.item.duration > 30) {
            recordLocalResume(sess.item.itemId, sess.item.title, (ratio * sess.item.duration).roundToInt(), sess.item.duration, sess.deviceId)
        }
        return buf
    }

    private fun scheduleParallelReadAhead(sess: LocalProxySession) {
        val maxWorkers = sess.plan.concurrency.coerceIn(1, 6)
        val windowChunks = ((128 * 1024 * 1024) / max(1, sess.plan.chunkSize)).coerceIn(24, 256)
        while (!sess.closed.get()) {
            val cur = sess.activeReadAheadWorkers.get()
            if (cur >= maxWorkers) break
            if (!sess.activeReadAheadWorkers.compareAndSet(cur, cur + 1)) continue
            scope.launch(Dispatchers.IO) {
                try {
                    while (!sess.closed.get()) {
                        val startIdx = max(0, sess.readCursorChunk + 1)
                        val endIdx = min(sess.totalChunks - 1, startIdx + windowChunks)
                        var nextIdx = -1
                        if (startIdx <= endIdx) {
                            for (c in startIdx..endIdx) {
                                if (sess.chunkState[c] == 0) {
                                    nextIdx = c
                                    break
                                }
                            }
                        }
                        if (nextIdx < 0) break
                        if (runCatching { ensureChunkCached(sess, nextIdx) }.isFailure) break
                    }
                } finally {
                    sess.activeReadAheadWorkers.decrementAndGet()
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Phase 1: LAN / Hotspot / USB UDP Discovery
    // -----------------------------------------------------------------------
    private fun startDiscoveryLoop() {
        runCatching {
            val wm = appContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            multicastLock = wm?.createMulticastLock("svorrent_mesh_mdns")?.apply {
                setReferenceCounted(false)
                acquire()
            }
        }

        // Listener socket
        scope.launch {
            try {
                val mSock = MulticastSocket(MESH_DISCOVERY_PORT).apply {
                    reuseAddress = true
                    runCatching { joinGroup(InetAddress.getByName(MESH_MULTICAST_ADDR)) }
                }
                val buf = ByteArray(1024)
                while (isActive && !mSock.isClosed) {
                    val pkt = DatagramPacket(buf, buf.size)
                    mSock.receive(pkt)
                    handleDiscoveryPacket(pkt.data.copyOf(pkt.length), pkt.address?.hostAddress ?: "")
                }
            } catch (_: Throwable) {
            }
        }

        // Periodic beacon sender
        scope.launch {
            while (isActive) {
                runCatching { broadcastBeacon() }
                delay(4000L)
            }
        }
    }

    fun broadcastBeacon() {
        if (meshPort <= 0) return
        val payload = JSONObject().apply {
            put("t", "svorrent-mesh-v1")
            put("d", deviceId)
            put("n", deviceName)
            put("p", "android")
            put("m", MeshProtocol.meshHash(meshId))
            put("port", meshPort)
            put("ts", System.currentTimeMillis())
        }.toString().toByteArray(Charsets.UTF_8)

        runCatching {
            DatagramSocket().use { sock ->
                sock.broadcast = true
                runCatching {
                    sock.send(DatagramPacket(payload, payload.size, InetAddress.getByName(MESH_MULTICAST_ADDR), MESH_DISCOVERY_PORT))
                }
                val ifaces = NetworkInterface.getNetworkInterfaces()
                while (ifaces != null && ifaces.hasMoreElements()) {
                    val nif = ifaces.nextElement()
                    if (!nif.isUp || nif.isLoopback) continue
                    for (ia in nif.interfaceAddresses) {
                        val bcast = ia.broadcast ?: continue
                        runCatching {
                            sock.send(DatagramPacket(payload, payload.size, bcast, MESH_DISCOVERY_PORT))
                        }
                    }
                }
            }
        }
    }

    private fun handleDiscoveryPacket(bytes: ByteArray, senderIp: String) {
        val obj = runCatching { JSONObject(String(bytes, Charsets.UTF_8)) }.getOrNull() ?: return
        if (obj.optString("t") != "svorrent-mesh-v1") return
        val remoteId = obj.optString("d", "")
        if (!MeshProtocol.isSafeMeshId(remoteId) || remoteId == deviceId) return
        val port = obj.optInt("port", 0)
        if (port !in 1..65535 || senderIp.isBlank()) return

        val address = "$senderIp:$port"
        val transport = when {
            senderIp.startsWith("172.20.10.") || senderIp.startsWith("192.168.43.") -> "hotspot"
            else -> "lan"
        }
        nearbyPeers[remoteId] = NearbyPeerBeacon(
            deviceId = remoteId,
            deviceName = obj.optString("n", "Svorrent Device").take(48),
            platform = obj.optString("p", "unknown").take(20),
            address = address,
            transport = transport,
            lastSeenAt = System.currentTimeMillis()
        )

        val existing = peers[remoteId]
        if (existing != null) {
            val newLans = if (address in existing.lanAddresses) existing.lanAddresses else (listOf(address) + existing.lanAddresses).take(8)
            val updated = existing.copy(
                deviceName = obj.optString("n", existing.deviceName).take(48),
                lanAddresses = newLans
            )
            peers[remoteId] = updated
            // Never fake "Nearby · Wi-Fi · 2 ms" from an unverified UDP beacon when Campus Wi-Fi
            // drops direct TCP or overwrite a verified Cloud/P2P route; verify TCP via debounced sync.
            val alreadyVerifiedLan = existing.online && existing.transport in setOf("lan", "hotspot", "usb")
            if (!alreadyVerifiedLan && !isLanAddressBlocked(remoteId, address)) {
                val now = System.currentTimeMillis()
                val lastTry = beaconSyncAt[remoteId] ?: 0L
                if (now - lastTry > 15_000L) {
                    beaconSyncAt[remoteId] = now
                    scope.launch { runCatching { syncPeer(remoteId) } }
                }
            }
            publishState()
        }
    }

    // -----------------------------------------------------------------------
    // Phase 2: Blind E2EE Relay Long-Poll Client (100% Node.js compatible!)
    // -----------------------------------------------------------------------
    private fun startRelayLoop() {
        scope.launch {
            while (isActive) {
                val ep = MeshProtocol.parseSafeEndpoint(relayUrl)
                if (ep == null) {
                    relayConnected = false
                    delay(3000L)
                    continue
                }
                try {
                    val mHash = MeshProtocol.meshHash(meshId)
                    val url = URL("${ep.origin}/relay/poll?deviceId=${URLEncoder.encode(deviceId, "UTF-8")}&meshHash=$mHash")
                    val conn = (url.openConnection() as HttpURLConnection).apply {
                        requestMethod = "GET"
                        connectTimeout = 6000
                        readTimeout = 25000
                    }
                    val status = conn.responseCode
                    relayConnected = status == 200 || status == 204
                    if (status == 200) {
                        val from = conn.getHeaderField("X-Relay-From") ?: ""
                        val to = conn.getHeaderField("X-Relay-To") ?: ""
                        val reqId = conn.getHeaderField("X-Relay-Req-Id") ?: ""
                        val kind = conn.getHeaderField("X-Relay-Kind") ?: ""
                        val cipherBytes = conn.inputStream.use { it.readBytes() }
                        conn.disconnect()
                        if (cipherBytes.isNotEmpty()) {
                            scope.launch { handleIncomingRelayFrame(ep, from, to, reqId, kind, cipherBytes) }
                        }
                    } else {
                        conn.disconnect()
                        delay(1500L)
                    }
                } catch (_: Throwable) {
                    relayConnected = false
                    delay(2000L)
                }
            }
        }
    }

    private fun packClearEnvelope(meta: JSONObject, body: ByteArray): ByteArray {
        val metaBytes = meta.toString().toByteArray(Charsets.UTF_8)
        val out = ByteArray(4 + metaBytes.size + body.size)
        ByteBuffer.wrap(out, 0, 4).putInt(metaBytes.size)
        System.arraycopy(metaBytes, 0, out, 4, metaBytes.size)
        if (body.isNotEmpty()) System.arraycopy(body, 0, out, 4 + metaBytes.size, body.size)
        return out
    }

    private fun unpackClearEnvelope(clear: ByteArray): Pair<JSONObject, ByteArray> {
        val metaLen = ByteBuffer.wrap(clear, 0, 4).int
        val meta = JSONObject(String(clear, 4, metaLen, Charsets.UTF_8))
        val body = clear.copyOfRange(4 + metaLen, clear.size)
        return meta to body
    }

    private fun handleIncomingRelayFrame(
        ep: MeshEndpoint,
        from: String,
        to: String,
        reqId: String,
        kind: String,
        ciphertext: ByteArray
    ) {
        if (kind == "res") {
            val pending = relayPending.remove(reqId) ?: return
            try {
                val clear = MeshProtocol.decryptEnvelope(pending.meshSecret, ciphertext, "$from:$to:$reqId:res")
                val (meta, body) = unpackClearEnvelope(clear)
                val hdrs = HashMap<String, String>()
                val hObj = meta.optJSONObject("headers")
                if (hObj != null) {
                    val keys = hObj.keys()
                    while (keys.hasNext()) {
                        val k = keys.next()
                        hdrs[k.lowercase(Locale.US)] = hObj.optString(k, "")
                    }
                }
                pending.result = HttpResp(meta.optInt("status", 200), hdrs, body)
            } catch (t: Throwable) {
                pending.error = t
            } finally {
                pending.latch.countDown()
            }
            return
        }

        if (kind == "req") {
            val secret = resolvePeerSecret(from) ?: meshSecret
            val (meta, body) = try {
                val clear = MeshProtocol.decryptEnvelope(secret, ciphertext, "$from:$deviceId:$reqId:req")
                unpackClearEnvelope(clear)
            } catch (_: Throwable) {
                return
            }
            val hdrs = HashMap<String, String>()
            meta.optJSONObject("headers")?.let { hObj ->
                val keys = hObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    hdrs[k.lowercase(Locale.US)] = hObj.optString(k, "")
                }
            }
            val resp = handleVirtualMeshRequest(
                method = meta.optString("method", "GET"),
                rawPath = meta.optString("path", "/"),
                headers = hdrs,
                bodyBytes = body,
                remoteIp = "relay"
            )
            val respMeta = JSONObject().apply {
                put("status", resp.status)
                put("headers", JSONObject(resp.headers))
            }
            val enc = MeshProtocol.encryptEnvelope(secret, packClearEnvelope(respMeta, resp.body), "$deviceId:$from:$reqId:res")
            runCatching {
                val conn = (URL("${ep.origin}/relay/frame").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    doOutput = true
                    connectTimeout = 6000
                    readTimeout = 15000
                    setRequestProperty("Content-Type", "application/octet-stream")
                    setRequestProperty("X-Relay-From", deviceId)
                    setRequestProperty("X-Relay-To", from)
                    setRequestProperty("X-Relay-Req-Id", reqId)
                    setRequestProperty("X-Relay-Kind", "res")
                    setRequestProperty("X-Relay-Mesh-Hash", MeshProtocol.meshHash(meshId))
                }
                conn.outputStream.use { it.write(enc) }
                conn.responseCode
                conn.disconnect()
            }
        }
    }

    private fun requestViaRelay(
        targetDeviceId: String,
        secret: String,
        method: String,
        path: String,
        headers: Map<String, String>,
        body: ByteArray,
        overrideRelayUrl: String?,
        timeoutMs: Int
    ): HttpResp {
        val ep = MeshProtocol.parseSafeEndpoint(overrideRelayUrl?.ifBlank { relayUrl } ?: relayUrl)
            ?: throw IllegalStateException("No relay URL configured")
        val reqId = MeshProtocol.randomHex(10)
        val pending = RelayPendingCall(secret)
        relayPending[reqId] = pending

        val meta = JSONObject().apply {
            put("method", method)
            put("path", path)
            put("headers", JSONObject(headers))
        }
        val enc = MeshProtocol.encryptEnvelope(secret, packClearEnvelope(meta, body), "$deviceId:$targetDeviceId:$reqId:req")

        val conn = (URL("${ep.origin}/relay/frame").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            doOutput = true
            connectTimeout = 6000
            readTimeout = min(timeoutMs, 10000)
            setRequestProperty("Content-Type", "application/octet-stream")
            setRequestProperty("X-Relay-From", deviceId)
            setRequestProperty("X-Relay-To", targetDeviceId)
            setRequestProperty("X-Relay-Req-Id", reqId)
            setRequestProperty("X-Relay-Kind", "req")
            setRequestProperty("X-Relay-Mesh-Hash", MeshProtocol.meshHash(meshId))
        }
        conn.outputStream.use { it.write(enc) }
        val status = conn.responseCode
        conn.disconnect()
        if (status != 202) {
            relayPending.remove(reqId)
            throw IllegalStateException("Target device offline on relay ($status)")
        }

        val ok = pending.latch.await(timeoutMs.toLong(), java.util.concurrent.TimeUnit.MILLISECONDS)
        relayPending.remove(reqId)
        if (!ok) throw IllegalStateException("Relay request timed out")
        pending.error?.let { throw it }
        return pending.result ?: throw IllegalStateException("Empty relay response")
    }

    // -----------------------------------------------------------------------
    // Peer HTTP Client + LAN-first Path Racing & Failover
    // -----------------------------------------------------------------------
    private fun openBoundConnection(url: URL, preferWifi: Boolean): HttpURLConnection {
        if (preferWifi) {
            val wifiNet = findLocalLanNetwork()
            if (wifiNet != null) {
                try {
                    return wifiNet.openConnection(url) as HttpURLConnection
                } catch (_: Throwable) {
                }
            }
        }
        return url.openConnection() as HttpURLConnection
    }

    private fun directHttpCall(
        address: String,
        method: String,
        path: String,
        headers: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Int = 8000
    ): HttpResp {
        val ep = MeshProtocol.parseSafeEndpoint(address) ?: throw IllegalArgumentException("Invalid peer endpoint")
        val targetUrl = URL("${ep.origin}$path")

        fun runOnce(preferWifi: Boolean): HttpResp {
            val conn = openBoundConnection(targetUrl, preferWifi).apply {
                requestMethod = method
                connectTimeout = min(timeoutMs, 3500)
                readTimeout = timeoutMs
                for ((k, v) in headers) setRequestProperty(k, v)
                if (body != null && body.isNotEmpty()) {
                    doOutput = true
                    if (!headers.keys.any { it.equals("content-type", ignoreCase = true) }) {
                        setRequestProperty("Content-Type", "application/json")
                    }
                }
            }
            if (body != null && body.isNotEmpty()) {
                conn.outputStream.use { it.write(body) }
            }
            val status = conn.responseCode
            val stream = if (status in 200..399) conn.inputStream else conn.errorStream
            val respBody = stream?.use { it.readBytes() } ?: ByteArray(0)
            val respHeaders = HashMap<String, String>()
            for ((k, v) in conn.headerFields) {
                if (k != null && !v.isNullOrEmpty()) respHeaders[k.lowercase(Locale.US)] = v.first()
            }
            conn.disconnect()
            return HttpResp(status, respHeaders, respBody)
        }

        val wifiNet = if (ep.isPrivateLan) findLocalLanNetwork() else null
        if (wifiNet != null) {
            return try {
                runOnce(preferWifi = true)
            } catch (t: Throwable) {
                // Only fall back to default routing when the default active network differs from Wi-Fi
                // (e.g. local Hotspot / USB tether bridge); avoids double-waiting on blocked Campus Wi-Fi!
                val cm = runCatching { appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager }.getOrNull()
                val activeNet = runCatching { cm?.activeNetwork }.getOrNull()
                if (activeNet != null && activeNet == wifiNet) throw t
                runOnce(preferWifi = false)
            }
        }
        return runOnce(preferWifi = false)
    }

    private fun resolveBestRouteBlocking(targetDeviceId: String, forceRefresh: Boolean = false, forceLocalOnly: Boolean = false): PeerRoute {
        val peer = peers[targetDeviceId] ?: throw IllegalStateException("Device is not paired")
        val now = System.currentTimeMillis()
        val cached = if (!forceRefresh) activeRoutes[targetDeviceId]?.takeIf { now - it.verifiedAt < 45_000L } else null
        val nearby = nearbyPeers[targetDeviceId]?.takeIf { now - it.lastSeenAt < 15_000L }
        val lanIsBlocked = nearby != null && isLanAddressBlocked(targetDeviceId, nearby.address)
        if (!forceLocalOnly && cached != null && (cached.transport in setOf("lan", "hotspot", "usb") || nearby == null || lanIsBlocked)) {
            return cached
        }

        val secret = peer.meshSecret
        fun tryPing(addr: String, transport: String, timeoutMs: Int): PeerRoute? {
            try {
                val t0 = System.currentTimeMillis()
                val auth = MeshProtocol.createAuthHeaders(secret, "GET", "/mesh/ping", deviceId)
                val r = directHttpCall(addr, "GET", "/mesh/ping", auth, timeoutMs = timeoutMs)
                if (r.status != 200) return null
                val json = JSONObject(String(r.body, Charsets.UTF_8))
                val caps = json.optJSONObject("capabilities")
                return PeerRoute(
                    transport = transport,
                    address = addr,
                    rttMs = max(1, (System.currentTimeMillis() - t0).toInt()),
                    hostSupportsTranscode = caps?.optBoolean("hlsTranscode", false) == true,
                    verifiedAt = System.currentTimeMillis()
                )
            } catch (_: Throwable) {
                return null
            }
        }

        // Tier 1: Local LAN / Hotspot
        val lanCandidates = LinkedHashMap<String, String>()
        if (nearby != null) lanCandidates[nearby.address] = nearby.transport
        for (a in peer.lanAddresses) lanCandidates.putIfAbsent(a, "lan")
        val lanTimeout = if (forceLocalOnly) 1500 else 1000
        for ((addr, tr) in lanCandidates) {
            val r = tryPing(addr, tr, lanTimeout)
            if (r != null) {
                lanBlockedUntil.remove(targetDeviceId)
                activeRoutes[targetDeviceId] = r
                return r
            }
        }
        if (nearby != null) {
            lanBlockedUntil[targetDeviceId] = nearby.address to (System.currentTimeMillis() + 45_000L)
        }

        if (forceLocalOnly) {
            throw IllegalStateException("Force local failed: \"${peer.deviceName}\" is not reachable over local Wi-Fi or Hotspot.")
        }

        // Tier 2: Direct P2P UDP Hole-Punching (prefer if already punched; avoid 3.5s stall when Cloud E2EE is online!)
        val udp = p2pUdp
        val cloud = cloudRelay
        val cloudReady = cloud?.isConnected() == true
        if (udp != null) {
            try {
                var punched = udp.getPunchedPeer(targetDeviceId)
                if (punched == null && !cloudReady) {
                    punched = udp.punchToPeerBlocking(
                        targetDeviceId = targetDeviceId,
                        secret = secret,
                        directEndpoints = if (peer.publicUdpAddress.isNotBlank()) listOf(peer.publicUdpAddress) else emptyList(),
                        rendezvousHash = MeshP2pUdp.deriveRendezvousHash("mesh-p2p", secret),
                        timeoutMs = 3500L
                    )
                } else if (punched == null && cloudReady) {
                    scope.launch {
                        runCatching {
                            udp.punchToPeerBlocking(
                                targetDeviceId = targetDeviceId,
                                secret = secret,
                                directEndpoints = if (peer.publicUdpAddress.isNotBlank()) listOf(peer.publicUdpAddress) else emptyList(),
                                rendezvousHash = MeshP2pUdp.deriveRendezvousHash("mesh-p2p", secret),
                                timeoutMs = 4000L
                            )
                        }
                    }
                }
                if (punched != null) {
                    val t0 = System.currentTimeMillis()
                    val auth = MeshProtocol.createAuthHeaders(secret, "GET", "/mesh/ping", deviceId)
                    val r = udp.requestPeerBlocking(
                        targetDeviceId = targetDeviceId,
                        secret = secret,
                        endpoint = punched,
                        method = "GET",
                        path = "/mesh/ping",
                        headers = auth,
                        timeoutMs = 3500L
                    )
                    if (r.status == 200) {
                        val json = JSONObject(String(r.body, Charsets.UTF_8))
                        val caps = json.optJSONObject("capabilities")
                        val p2pRoute = PeerRoute(
                            transport = "p2p",
                            address = punched.address,
                            rttMs = max(1, (System.currentTimeMillis() - t0).toInt()),
                            hostSupportsTranscode = caps?.optBoolean("hlsTranscode", false) == true,
                            verifiedAt = System.currentTimeMillis()
                        )
                        activeRoutes[targetDeviceId] = p2pRoute
                        return p2pRoute
                    }
                }
            } catch (_: Throwable) {
            }
        }

        // Tier 3: Direct WAN endpoint
        if (peer.remoteEndpoint.isNotBlank()) {
            val r = tryPing(peer.remoteEndpoint, "wan", 2500)
            if (r != null) {
                activeRoutes[targetDeviceId] = r
                return r
            }
        }

        // Tier 4: Self-Hosted E2EE Relay
        val rUrl = peer.relayUrl.ifBlank { relayUrl }
        if (rUrl.isNotBlank()) {
            try {
                val t0 = System.currentTimeMillis()
                val auth = MeshProtocol.createAuthHeaders(secret, "GET", "/mesh/ping", deviceId)
                val r = requestViaRelay(targetDeviceId, secret, "GET", "/mesh/ping", auth, ByteArray(0), rUrl, 5000)
                if (r.status == 200) {
                    val json = JSONObject(String(r.body, Charsets.UTF_8))
                    val caps = json.optJSONObject("capabilities")
                    val route = PeerRoute(
                        transport = "relay",
                        address = rUrl,
                        rttMs = max(1, (System.currentTimeMillis() - t0).toInt()),
                        hostSupportsTranscode = caps?.optBoolean("hlsTranscode", false) == true,
                        verifiedAt = System.currentTimeMillis()
                    )
                    activeRoutes[targetDeviceId] = route
                    return route
                }
            } catch (_: Throwable) {
            }
        }

        // Tier 5: Built-In Zero-Config E2EE Cloud TLS Relay (works on 5G CGNAT, Campus Wi-Fi, Firewalls!)
        if (cloud != null) {
            for (attempt in 0..1) {
                try {
                    val t0 = System.currentTimeMillis()
                    val auth = MeshProtocol.createAuthHeaders(secret, "GET", "/mesh/ping", deviceId)
                    val r = cloud.requestPeerBlocking(
                        targetDeviceId = targetDeviceId,
                        secret = secret,
                        method = "GET",
                        path = "/mesh/ping",
                        headers = auth,
                        timeoutMs = 5500L
                    )
                    if (r.status == 200) {
                        val json = JSONObject(String(r.body, Charsets.UTF_8))
                        val caps = json.optJSONObject("capabilities")
                        val cloudRoute = PeerRoute(
                            transport = "cloud",
                            address = "cloud",
                            rttMs = max(1, (System.currentTimeMillis() - t0).toInt()),
                            hostSupportsTranscode = caps?.optBoolean("hlsTranscode", false) == true,
                            verifiedAt = System.currentTimeMillis()
                        )
                        activeRoutes[targetDeviceId] = cloudRoute
                        scope.launch { runCatching { attemptIceP2pUpgrade(targetDeviceId, secret) } }
                        return cloudRoute
                    }
                } catch (_: Throwable) {
                }
                if (attempt == 0) {
                    // Self-heal stale half-open TLS sockets after Wi-Fi / Hotspot / 5G transition or Doze
                    cloud.reconnectStaleOrAll(10_000L)
                    if (!cloud.waitForFreshConnection(3500L)) break
                }
            }
        }

        activeRoutes.remove(targetDeviceId)
        throw IllegalStateException("Device \"${peer.deviceName}\" is currently unreachable")
    }

    private fun attemptIceP2pUpgrade(targetDeviceId: String, secret: String) {
        val udp = p2pUdp ?: return
        val cloud = cloudRelay ?: return
        if (!cloud.isConnected() || udp.getPunchedPeer(targetDeviceId) != null) return
        if (udp.getPublicAddressString().isBlank()) runCatching { udp.refreshStun() }
        val myUdp = udp.getPublicAddressString()
        if (myUdp.isBlank()) return

        val auth = MeshProtocol.createAuthHeaders(secret, "POST", "/mesh/p2p/signal", deviceId)
        val headers = LinkedHashMap<String, String>(auth).apply { put("content-type", "application/json") }
        val body = JSONObject().put("publicUdpAddress", myUdp).toString().toByteArray(Charsets.UTF_8)
        val res = cloud.requestPeerBlocking(
            targetDeviceId = targetDeviceId,
            secret = secret,
            method = "POST",
            path = "/mesh/p2p/signal",
            headers = headers,
            body = body,
            timeoutMs = 4000L
        )
        if (res.status != 200) return
        val json = runCatching { JSONObject(String(res.body, Charsets.UTF_8)) }.getOrNull() ?: return
        val remoteUdp = MeshProtocol.parseSafeEndpoint(json.optString("publicUdpAddress", ""))?.address ?: return
        peers[targetDeviceId]?.let { existing ->
            peers[targetDeviceId] = existing.copy(publicUdpAddress = remoteUdp)
        }
        val punched = udp.punchToPeerBlocking(
            targetDeviceId = targetDeviceId,
            secret = secret,
            directEndpoints = listOf(remoteUdp),
            timeoutMs = 4500L
        )
        val prevCaps = activeRoutes[targetDeviceId]?.hostSupportsTranscode == true
        activeRoutes[targetDeviceId] = PeerRoute(
            transport = "p2p",
            address = punched.address,
            rttMs = punched.rttMs,
            hostSupportsTranscode = prevCaps,
            verifiedAt = System.currentTimeMillis()
        )
        publishState()
    }

    private fun requestPeerBlocking(
        targetDeviceId: String,
        method: String,
        path: String,
        extraHeaders: Map<String, String> = emptyMap(),
        body: ByteArray? = null,
        timeoutMs: Int = 15000
    ): HttpResp {
        val peer = peers[targetDeviceId] ?: throw IllegalStateException("Device not paired")
        val secret = peer.meshSecret

        fun execute(route: PeerRoute): HttpResp {
            val auth = MeshProtocol.createAuthHeaders(secret, method, path, deviceId)
            val merged = LinkedHashMap<String, String>().apply {
                putAll(extraHeaders)
                putAll(auth)
            }
            return when (route.transport) {
                "cloud" -> {
                    val cloud = cloudRelay ?: throw IllegalStateException("Cloud E2EE relay unavailable")
                    val r = cloud.requestPeerBlocking(
                        targetDeviceId = targetDeviceId,
                        secret = secret,
                        method = method,
                        path = path,
                        headers = merged,
                        body = body,
                        timeoutMs = timeoutMs.toLong()
                    )
                    HttpResp(r.status, r.headers, r.body)
                }
                "p2p" -> {
                    val udp = p2pUdp ?: throw IllegalStateException("P2P UDP transport unavailable")
                    val ep = MeshProtocol.parseSafeEndpoint(route.address)?.let {
                        UdpPeerEndpoint(targetDeviceId, it.hostname, it.port, route.rttMs, System.currentTimeMillis())
                    }
                    val r = udp.requestPeerBlocking(
                        targetDeviceId = targetDeviceId,
                        secret = secret,
                        endpoint = ep,
                        method = method,
                        path = path,
                        headers = merged,
                        body = body,
                        timeoutMs = timeoutMs.toLong()
                    )
                    HttpResp(r.status, r.headers, r.body)
                }
                "relay" -> requestViaRelay(targetDeviceId, secret, method, path, merged, body ?: ByteArray(0), route.address, timeoutMs)
                else -> directHttpCall(route.address, method, path, merged, body, timeoutMs)
            }
        }

        val route = resolveBestRouteBlocking(targetDeviceId)
        return try {
            execute(route)
        } catch (_: Throwable) {
            activeRoutes.remove(targetDeviceId)
            val freshRoute = resolveBestRouteBlocking(targetDeviceId, forceRefresh = true)
            execute(freshRoute)
        }
    }

    // -----------------------------------------------------------------------
    // Public Actions for Compose UI
    // -----------------------------------------------------------------------
    fun createPairingSession(): PairingSessionUi {
        val now = System.currentTimeMillis()
        pairingTokens.entries.removeIf { it.value <= now }
        val token = MeshProtocol.randomHex(16)
        val expiresAt = now + PAIRING_TTL_MS
        pairingTokens[token] = expiresAt

        val lans = collectLocalLanAddresses().take(4)
        val pubUdp = p2pUdp?.getPublicAddressString() ?: ""
        val sb = StringBuilder("svorrent://pair?v=1")
        sb.append("&d=").append(URLEncoder.encode(deviceId, "UTF-8"))
        sb.append("&n=").append(URLEncoder.encode(deviceName, "UTF-8"))
        sb.append("&p=android")
        sb.append("&m=").append(URLEncoder.encode(meshId, "UTF-8"))
        sb.append("&k=").append(URLEncoder.encode(meshSecret, "UTF-8"))
        sb.append("&t=").append(URLEncoder.encode(token, "UTF-8"))
        if (lans.isNotEmpty()) sb.append("&a=").append(URLEncoder.encode(lans.joinToString(","), "UTF-8"))
        if (pubUdp.isNotBlank()) sb.append("&u=").append(URLEncoder.encode(pubUdp, "UTF-8"))
        if (remoteEndpoint.isNotBlank()) sb.append("&e=").append(URLEncoder.encode(remoteEndpoint, "UTF-8"))
        if (relayUrl.isNotBlank()) sb.append("&r=").append(URLEncoder.encode(relayUrl, "UTF-8"))

        p2pUdp?.startPairingRendezvous(token, meshSecret, PAIRING_TTL_MS)
        cloudRelay?.startPairingListener(token, meshSecret, PAIRING_TTL_MS)

        val uri = sb.toString()
        val code = "SV1-" + Base64.getUrlEncoder().withoutPadding().encodeToString(uri.toByteArray(Charsets.UTF_8))
        val qr = MeshQrEncoder.encode(uri)
        return PairingSessionUi(token, uri, code, qr, lans, expiresAt)
    }

    suspend fun pairWithCode(rawCode: String): PairedDeviceInfo = withContext(Dispatchers.IO) {
        val parsed = MeshProtocol.parsePairingInput(rawCode)
        val localLans = collectLocalLanAddresses()
        val bodyObj = JSONObject().apply {
            put("pairToken", parsed.pairToken)
            put("deviceId", deviceId)
            put("deviceName", deviceName)
            put("platform", "android")
            put("meshPort", meshPort)
            put("lanAddresses", JSONArray(localLans))
            put("publicUdpAddress", p2pUdp?.getPublicAddressString() ?: "")
            put("remoteEndpoint", remoteEndpoint)
            put("relayUrl", relayUrl.ifBlank { parsed.relayUrl })
        }
        val bodyBytes = bodyObj.toString().toByteArray(Charsets.UTF_8)

        val candidates = ArrayList<String>().apply {
            addAll(parsed.lanAddresses)
            if (parsed.remoteEndpoint.isNotBlank()) add(parsed.remoteEndpoint)
        }

        var responseJson: JSONObject? = null
        var usedAddr = ""
        var punchedUdpAddr = ""
        var lastErr: Throwable? = null

        // Tier 1: Direct LAN / Hotspot HTTP (short timeout on mobile-only so P2P UDP kicks in fast)
        val lanTimeoutMs = if (localLans.isEmpty() && findLocalLanNetwork() == null) 900 else 2200
        for (addr in candidates) {
            try {
                val r = directHttpCall(addr, "POST", "/mesh/pair/accept", body = bodyBytes, timeoutMs = lanTimeoutMs)
                val j = runCatching { JSONObject(String(r.body, Charsets.UTF_8)) }.getOrElse { JSONObject() }
                if (r.status in 200..299 && j.optBoolean("ok", false)) {
                    responseJson = j
                    usedAddr = addr
                    break
                }
                val err = IllegalStateException(j.optString("error", "Pairing rejected (${r.status})"))
                if (r.status in listOf(400, 401, 403)) throw err
                lastErr = err
            } catch (t: Throwable) {
                if (t is IllegalStateException && t.message?.contains("expired", ignoreCase = true) == true) throw t
                lastErr = t
            }
        }

        // Tier 2: Built-In Zero-Config E2EE Cloud TLS Relay (instant across 5G / Campus Wi-Fi / Firewalls!)
        val cloud = cloudRelay
        if (responseJson == null && cloud != null) {
            try {
                val r = cloud.pairOverCloudBlocking(
                    pairToken = parsed.pairToken,
                    secret = parsed.meshSecret,
                    bodyBytes = bodyBytes,
                    timeoutMs = 8500L
                )
                val j = runCatching { JSONObject(String(r.body, Charsets.UTF_8)) }.getOrElse { JSONObject() }
                if (r.status in 200..299 && j.optBoolean("ok", false)) {
                    responseJson = j
                    usedAddr = "cloud"
                } else {
                    val err = IllegalStateException(j.optString("error", "Cloud pairing rejected (${r.status})"))
                    if (r.status in listOf(400, 401, 403)) throw err
                    lastErr = err
                }
            } catch (t: Throwable) {
                if (t is IllegalStateException && t.message?.contains("expired", ignoreCase = true) == true) throw t
                lastErr = t
            }
        }

        // Tier 3: Direct P2P UDP Hole-Punching (fallback if cloud relay unreachable)
        val udp = p2pUdp
        if (responseJson == null && udp != null) {
            try {
                val punched = udp.punchToPeerBlocking(
                    targetDeviceId = parsed.deviceId,
                    secret = parsed.meshSecret,
                    directEndpoints = if (parsed.publicUdpAddress.isNotBlank()) listOf(parsed.publicUdpAddress) else emptyList(),
                    rendezvousHash = MeshP2pUdp.deriveRendezvousHash("pair", parsed.pairToken),
                    timeoutMs = 8000L
                )
                val r = udp.requestPeerBlocking(
                    targetDeviceId = parsed.deviceId,
                    secret = parsed.meshSecret,
                    endpoint = punched,
                    method = "POST",
                    path = "/mesh/pair/accept",
                    headers = mapOf("content-type" to "application/json"),
                    body = bodyBytes,
                    timeoutMs = 8000L
                )
                val j = runCatching { JSONObject(String(r.body, Charsets.UTF_8)) }.getOrElse { JSONObject() }
                if (r.status in 200..299 && j.optBoolean("ok", false)) {
                    responseJson = j
                    usedAddr = "p2p"
                    punchedUdpAddr = punched.address
                } else {
                    val err = IllegalStateException(j.optString("error", "P2P pairing rejected (${r.status})"))
                    if (r.status in listOf(400, 401, 403)) throw err
                    lastErr = err
                }
            } catch (t: Throwable) {
                if (t is IllegalStateException && t.message?.contains("expired", ignoreCase = true) == true) throw t
                lastErr = t
            }
        }

        if (responseJson == null && (parsed.relayUrl.isNotBlank() || relayUrl.isNotBlank())) {
            val r = requestViaRelay(
                targetDeviceId = parsed.deviceId,
                secret = parsed.meshSecret,
                method = "POST",
                path = "/mesh/pair/accept",
                headers = mapOf("content-type" to "application/json"),
                body = bodyBytes,
                overrideRelayUrl = parsed.relayUrl.ifBlank { relayUrl },
                timeoutMs = 8000
            )
            val j = runCatching { JSONObject(String(r.body, Charsets.UTF_8)) }.getOrElse { JSONObject() }
            if (r.status in 200..299 && j.optBoolean("ok", false)) {
                responseJson = j
                usedAddr = "relay"
            } else {
                lastErr = IllegalStateException(j.optString("error", "Relay pairing rejected (${r.status})"))
            }
        }

        val accepted = responseJson ?: run {
            val friendly = MeshProtocol.formatPairingUnreachableError(
                targetDeviceName = parsed.deviceName,
                targetLanAddresses = parsed.lanAddresses,
                localLanAddresses = collectLocalLanAddresses(),
                hasRelayConfigured = parsed.relayUrl.isNotBlank() || relayUrl.isNotBlank(),
                rawCause = lastErr?.message
            )
            throw IllegalStateException(friendly)
        }

        meshId = parsed.meshId
        meshSecret = parsed.meshSecret
        if (parsed.relayUrl.isNotBlank() && relayUrl.isBlank()) relayUrl = parsed.relayUrl

        val host = accepted.optJSONObject("host") ?: JSONObject()
        val lanList = LinkedHashSet<String>()
        if (usedAddr.isNotBlank() && usedAddr != "relay" && usedAddr != "p2p" && usedAddr != "cloud") lanList.add(usedAddr)
        host.optJSONArray("lanAddresses")?.let { arr ->
            for (i in 0 until arr.length()) arr.optString(i, "").takeIf { it.isNotBlank() }?.let { lanList.add(it) }
        }
        lanList.addAll(parsed.lanAddresses)

        val peerId = host.optString("deviceId", parsed.deviceId)
        val savedUdpAddr = punchedUdpAddr.ifBlank { host.optString("publicUdpAddress", parsed.publicUdpAddress) }
        val saved = PairedDeviceInfo(
            deviceId = peerId,
            deviceName = host.optString("deviceName", parsed.deviceName).take(48),
            platform = host.optString("platform", parsed.platform).take(20),
            meshId = parsed.meshId,
            meshSecret = parsed.meshSecret,
            lanAddresses = lanList.toList().take(8),
            publicUdpAddress = savedUdpAddr,
            remoteEndpoint = host.optString("remoteEndpoint", parsed.remoteEndpoint),
            relayUrl = host.optString("relayUrl", parsed.relayUrl),
            addedAt = System.currentTimeMillis(),
            lastSeenAt = System.currentTimeMillis(),
            online = true,
            transport = when (usedAddr) {
                "relay" -> "relay"
                "cloud" -> "cloud"
                "p2p" -> "p2p"
                else -> "lan"
            }
        )
        peers[peerId] = saved
        if (usedAddr == "cloud") {
            activeRoutes[peerId] = PeerRoute("cloud", "cloud", 160, false, System.currentTimeMillis())
        } else if (usedAddr == "p2p" && savedUdpAddr.isNotBlank()) {
            activeRoutes[peerId] = PeerRoute("p2p", savedUdpAddr, 35, false, System.currentTimeMillis())
        }
        persistIdentityAndPeers()
        cloudRelay?.refreshSubscriptions()
        scope.launch { runCatching { p2pUdp?.announceMeshRendezvous() } }
        runCatching { syncPeer(peerId) }
        publishState()
        saved
    }

    fun unpairDevice(targetDeviceId: String) {
        peers.remove(targetDeviceId)
        activeRoutes.remove(targetDeviceId)
        persistIdentityAndPeers()
        publishState()
    }

    fun updateSettings(newName: String, newRelayUrl: String, newRemoteEndpoint: String) {
        val cleanName = newName.trim().take(48)
        if (cleanName.isNotEmpty()) deviceName = cleanName
        val cleanRelay = newRelayUrl.trim()
        relayUrl = if (cleanRelay.isNotEmpty()) MeshProtocol.parseSafeEndpoint(cleanRelay)?.origin ?: throw IllegalArgumentException("Invalid relay URL") else ""
        val cleanEp = newRemoteEndpoint.trim()
        remoteEndpoint = if (cleanEp.isNotEmpty()) MeshProtocol.parseSafeEndpoint(cleanEp)?.origin ?: throw IllegalArgumentException("Invalid remote endpoint") else ""
        persistIdentityAndPeers()
        publishState()
    }

    fun exportRecoveryKey(): String {
        val obj = JSONObject().apply {
            put("v", 1)
            put("m", meshId)
            put("k", meshSecret)
            put("r", relayUrl)
        }
        return "SVKEY-" + Base64.getUrlEncoder().withoutPadding().encodeToString(obj.toString().toByteArray(Charsets.UTF_8))
    }

    fun importRecoveryKey(code: String) {
        val trimmed = code.trim()
        if (!trimmed.startsWith("SVKEY-")) throw IllegalArgumentException("Invalid recovery key format")
        val obj = JSONObject(String(Base64.getUrlDecoder().decode(trimmed.substring(6)), Charsets.UTF_8))
        val m = obj.optString("m", "")
        val k = obj.optString("k", "")
        if (!MeshProtocol.isSafeMeshId(m) || k.length < 32) throw IllegalArgumentException("Incomplete recovery key")
        meshId = m
        meshSecret = k
        obj.optString("r", "").takeIf { it.isNotBlank() }?.let { r ->
            MeshProtocol.parseSafeEndpoint(r)?.origin?.let { relayUrl = it }
        }
        persistIdentityAndPeers()
        cloudRelay?.refreshSubscriptions()
        publishState()
    }

    suspend fun syncPeer(targetDeviceId: String) = withContext(Dispatchers.IO) {
        val existing = peers[targetDeviceId] ?: return@withContext
        try {
            val r = requestPeerBlocking(targetDeviceId, "GET", "/mesh/catalog", timeoutMs = 8000)
            if (r.status != 200) throw IllegalStateException("Catalog HTTP ${r.status}")
            val json = JSONObject(String(r.body, Charsets.UTF_8))
            val items = parseCatalogItems(json.optJSONArray("items"))
            mergeRemoteResume(json.optJSONArray("resumeEntries"))
            val route = activeRoutes[targetDeviceId]
            peers[targetDeviceId] = existing.copy(
                online = true,
                transport = route?.transport ?: "lan",
                rttMs = route?.rttMs,
                lastSeenAt = System.currentTimeMillis(),
                items = items
            )
            persistIdentityAndPeers()
        } catch (_: Throwable) {
            val punched = p2pUdp?.getPunchedPeer(targetDeviceId)
            peers[targetDeviceId] = existing.copy(
                online = punched != null,
                transport = if (punched != null) "p2p" else "offline",
                rttMs = punched?.rttMs
            )
        }
        publishState()
    }

    suspend fun syncAllPeers(silent: Boolean = false) = withContext(Dispatchers.IO) {
        if (!silent) _uiState.value = _uiState.value.copy(isSyncing = true)
        runCatching { broadcastBeacon() }
        if (peers.isNotEmpty()) {
            scope.launch { runCatching { p2pUdp?.announceMeshRendezvous() } }
        }
        coroutineScope {
            peers.keys.map { id -> async { runCatching { syncPeer(id) } } }.awaitAll()
        }
        publishState(isSyncing = false)
    }

    suspend fun prepareStream(
        targetDeviceId: String,
        itemId: String,
        quality: String = "auto",
        startTimeSec: Int = 0,
        forceLocal: Boolean = false
    ): MeshActiveStreamState = withContext(Dispatchers.IO) {
        val peer = peers[targetDeviceId] ?: throw IllegalStateException("Device not paired")
        val item = peer.items.find { it.itemId == itemId } ?: throw IllegalStateException("Media item not found")

        val effectiveQuality = if (forceLocal) "original" else quality
        val route = resolveBestRouteBlocking(targetDeviceId, forceRefresh = true, forceLocalOnly = forceLocal)
        peers[targetDeviceId] = peer.copy(
            online = true,
            transport = route.transport,
            rttMs = route.rttMs,
            lastSeenAt = System.currentTimeMillis()
        )
        val sessionId = MeshProtocol.randomHex(12)

        fun fetchFirstSubtitle(): String? {
            if (item.subtitles.isEmpty()) return null
            return runCatching {
                val sub = item.subtitles.first()
                val sr = requestPeerBlocking(targetDeviceId, "GET", "/mesh/media/$itemId/subtitle/${sub.index}", timeoutMs = 6000)
                if (sr.status == 200 && sr.body.isNotEmpty()) {
                    val safeExt = if (sub.ext in SUB_EXTENSIONS) sub.ext else ".srt"
                    val f = File(streamCacheDir, "$sessionId$safeExt")
                    f.writeBytes(sr.body)
                    f.absolutePath
                } else null
            }.getOrNull()
        }

        // Zero-Copy Direct LAN fast-path: mints a 256-bit local stream token so VLC plays
        // directly from the host over LAN/Hotspot at full native bitrate with zero proxy overhead
        if (route.transport in setOf("lan", "hotspot", "usb") && (forceLocal || effectiveQuality == "original" || effectiveQuality == "auto")) {
            val tokenRes = runCatching {
                val body = JSONObject().put("itemId", itemId).toString().toByteArray(Charsets.UTF_8)
                requestPeerBlocking(
                    targetDeviceId,
                    "POST",
                    "/mesh/direct/token",
                    extraHeaders = mapOf("content-type" to "application/json"),
                    body = body,
                    timeoutMs = 5000
                )
            }.getOrNull()
            if (tokenRes != null && tokenRes.status == 200) {
                val tj = runCatching { JSONObject(String(tokenRes.body, Charsets.UTF_8)) }.getOrNull()
                val directPath = tj?.optString("path", "") ?: ""
                val ep = MeshProtocol.parseSafeEndpoint(route.address)
                if (directPath.startsWith("/mesh/direct/") && ep != null) {
                    val directPlan = MeshStreamPlan(
                        mode = "direct-lan",
                        preset = "original",
                        targetBitrateKbps = 0,
                        isLocal = true,
                        transport = route.transport,
                        concurrency = 1,
                        chunkSize = 256 * 1024,
                        prebufferBytes = 0L,
                        prebufferSeconds = 0,
                        recommendation = "Direct local ${route.transport.uppercase(Locale.US)} zero-copy stream"
                    )
                    val sess = LocalProxySession(
                        sessionId = sessionId,
                        deviceId = targetDeviceId,
                        deviceName = peer.deviceName,
                        item = item,
                        plan = directPlan,
                        cacheFile = File(streamCacheDir, "$sessionId.cache"),
                        subtitlePath = fetchFirstSubtitle(),
                        startTimeSec = startTimeSec,
                        directExternalUrl = "${ep.origin}$directPath"
                    )
                    sess.status = "ready"
                    proxySessions[sessionId] = sess
                    publishState()
                    return@withContext sessionToUiState(sess)
                }
            }
        }

        // Quick bandwidth & jitter probe
        val probe = probeBandwidthBlocking(targetDeviceId, route)
        val plan = MeshProtocol.computeStreamPlan(
            fileSize = item.size,
            mediaBitrateBps = item.bitrateBps,
            durationSec = item.duration,
            probe = probe,
            requestedQuality = effectiveQuality
        )

        val subPath = fetchFirstSubtitle()
        val cacheFile = File(streamCacheDir, "$sessionId.cache")
        val sess = LocalProxySession(
            sessionId = sessionId,
            deviceId = targetDeviceId,
            deviceName = peer.deviceName,
            item = item,
            plan = plan,
            cacheFile = cacheFile,
            subtitlePath = subPath,
            startTimeSec = startTimeSec
        )
        proxySessions[sessionId] = sess

        try {
            if (plan.mode == "hls-transcode") {
                val qs = buildHlsQuery(plan)
                val plRes = requestPeerBlocking(targetDeviceId, "GET", "/mesh/media/$itemId/hls/index.m3u8$qs", timeoutMs = 15_000)
                if (plRes.status != 200) throw IllegalStateException("Host HLS failed (${plRes.status})")
                sess.hlsPlaylistRaw = String(plRes.body, Charsets.UTF_8)
                // Deterministic remote HLS launch cushion: pre-fetch 4 segments (16s) in parallel before opening VLC
                coroutineScope {
                    (0..3).map { segIdx ->
                        async(Dispatchers.IO) {
                            runCatching {
                                val r = requestPeerBlocking(targetDeviceId, "GET", "/mesh/media/$itemId/hls/seg/$segIdx.ts$qs", timeoutMs = 35_000)
                                if (r.status == 200 && r.body.isNotEmpty() && !sess.closed.get()) {
                                    sess.hlsCache[segIdx] = r.body
                                }
                            }
                        }
                    }.awaitAll()
                }
                if (!sess.hlsCache.containsKey(0)) {
                    throw IllegalStateException("Host HLS initial segment timed out")
                }
                prefetchHlsSegments(sess, 4, 6)
            } else {
                // Deep deterministic cushion for remote Original/Remux streaming; bounded parallel workers fill up to 128 MB ahead
                val launchCap = if (plan.isLocal) 4L * 1024 * 1024 else if (plan.transport == "cloud") 20L * 1024 * 1024 else 32L * 1024 * 1024
                val launchBytes = min(plan.prebufferBytes, launchCap)
                val headCount = max(1, min(sess.totalChunks, ceil(launchBytes.toDouble() / plan.chunkSize.toDouble()).toInt()))
                val targets = ArrayList<Int>()
                for (i in 0 until headCount) targets.add(i)
                if (sess.totalChunks > headCount) targets.add(sess.totalChunks - 1)
                val nextPos = AtomicInteger(0)
                val workerCount = min(max(1, plan.concurrency), targets.size)
                coroutineScope {
                    (0 until workerCount).map {
                        async(Dispatchers.IO) {
                            while (true) {
                                val p = nextPos.getAndIncrement()
                                if (p >= targets.size) break
                                ensureChunkCached(sess, targets[p])
                            }
                        }
                    }.awaitAll()
                }
                scheduleParallelReadAhead(sess)
            }
            sess.status = "ready"
        } catch (t: Throwable) {
            sess.close()
            proxySessions.remove(sessionId)
            throw t
        }

        publishState()
        sessionToUiState(sess)
    }

    private fun prefetchHlsSegments(sess: LocalProxySession, startIdx: Int, count: Int) {
        val qs = buildHlsQuery(sess.plan)
        val maxConcurrent = 3
        for (idx in startIdx until (startIdx + count)) {
            if (sess.closed.get() || sess.hlsCache.containsKey(idx)) continue
            if (sess.hlsInFlight.size >= maxConcurrent) break
            if (!sess.hlsInFlight.add(idx)) continue
            scope.launch(Dispatchers.IO) {
                try {
                    val r = requestPeerBlocking(
                        sess.deviceId,
                        "GET",
                        "/mesh/media/${sess.item.itemId}/hls/seg/$idx.ts$qs",
                        timeoutMs = 35_000
                    )
                    if (r.status == 200 && r.body.isNotEmpty() && !sess.closed.get()) {
                        sess.hlsCache[idx] = r.body
                        if (sess.hlsCache.size > 24) {
                            val cur = sess.lastHlsSegIdx
                            sess.hlsCache.keys.filter { k -> k < cur - 2 || k > cur + 16 }.forEach { k -> sess.hlsCache.remove(k) }
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    sess.hlsInFlight.remove(idx)
                    if (!sess.closed.get()) {
                        prefetchHlsSegments(sess, sess.lastHlsSegIdx + 1, 8)
                    }
                }
            }
        }
    }

    private fun probeBandwidthBlocking(targetDeviceId: String, route: PeerRoute): MeshBandwidthProbe {
        if (route.transport == "cloud" || route.transport == "p2p") {
            val parallelCount = if (route.transport == "cloud") 3 else 2
            val sliceSize = 256 * 1024
            val warmupSize = if (route.transport == "cloud") 64 * 1024 else 128 * 1024
            runCatching { requestPeerBlocking(targetDeviceId, "GET", "/mesh/probe?bytes=$warmupSize", timeoutMs = 6000) }

            val totalBytes = AtomicLong(0L)
            val latch = CountDownLatch(parallelCount)
            val t0 = System.nanoTime()
            for (i in 0 until parallelCount) {
                scope.launch(Dispatchers.IO) {
                    try {
                        val r = requestPeerBlocking(targetDeviceId, "GET", "/mesh/probe?bytes=$sliceSize", timeoutMs = 12_000)
                        if (r.status == 200 && r.body.isNotEmpty()) {
                            totalBytes.addAndGet(r.body.size.toLong())
                        }
                    } catch (_: Throwable) {
                    } finally {
                        latch.countDown()
                    }
                }
            }
            latch.await(14, TimeUnit.SECONDS)
            val elapsedMs = max(1L, (System.nanoTime() - t0) / 1_000_000L)
            val bytesPerSec = if (totalBytes.get() > 0L) (totalBytes.get().toDouble() / elapsedMs.toDouble()) * 1000.0 else 350_000.0
            return MeshBandwidthProbe(
                transport = route.transport,
                rttMs = route.rttMs,
                bitsPerSec = (bytesPerSec * 8.0).toLong(),
                jitterRatio = 0.12,
                hostSupportsTranscode = route.hostSupportsTranscode
            )
        }

        val speeds = ArrayList<Double>()
        for (sz in listOf(256 * 1024, 512 * 1024)) {
            val t0 = System.nanoTime()
            val r = requestPeerBlocking(targetDeviceId, "GET", "/mesh/probe?bytes=$sz", timeoutMs = 8000)
            val elapsedMs = max(1L, (System.nanoTime() - t0) / 1_000_000L)
            if (r.status == 200 && r.body.isNotEmpty()) {
                speeds.add((r.body.size.toDouble() / elapsedMs.toDouble()) * 1000.0)
            }
        }
        val bestBytesPerSec = speeds.maxOrNull() ?: 4_000_000.0
        val avgBytesPerSec = if (speeds.isNotEmpty()) speeds.average() else bestBytesPerSec
        val maxSpeed = speeds.maxOrNull() ?: avgBytesPerSec
        val minSpeed = speeds.minOrNull() ?: avgBytesPerSec
        val jitter = if (speeds.size >= 2 && avgBytesPerSec > 0.0) {
            (maxSpeed - minSpeed) / avgBytesPerSec
        } else 0.05
        return MeshBandwidthProbe(
            transport = route.transport,
            rttMs = route.rttMs,
            bitsPerSec = (bestBytesPerSec * 8.0).toLong(),
            jitterRatio = jitter,
            hostSupportsTranscode = route.hostSupportsTranscode
        )
    }

    fun stopStream(sessionId: String) {
        proxySessions.remove(sessionId)?.close()
        publishState()
    }

    fun startCopy(targetDeviceId: String, itemId: String): MeshTransferState {
        val peer = peers[targetDeviceId] ?: throw IllegalStateException("Device not paired")
        val item = peer.items.find { it.itemId == itemId } ?: throw IllegalStateException("Media item not found")
        val dlDir = SvorrentEngine.downloadDir.apply { mkdirs() }
        val safeName = item.fileName.replace(Regex("[<>:\"/\\\\|?*\\x00-\\x1f]"), "_").ifBlank { "media.mkv" }
        val finalFile = File(dlDir, safeName)
        val partFile = File(dlDir, "$safeName.svorrent-part")
        val existingBytes = if (partFile.exists() && partFile.length() < item.size) partFile.length() else 0L

        val txId = MeshProtocol.randomHex(10)
        val initial = MeshTransferState(
            transferId = txId,
            deviceId = targetDeviceId,
            deviceName = peer.deviceName,
            itemId = itemId,
            title = item.title,
            fileName = safeName,
            totalBytes = item.size,
            downloadedBytes = existingBytes,
            progress = if (item.size > 0L) existingBytes.toDouble() / item.size.toDouble() else 0.0,
            speedBytesPerSec = 0L,
            transport = peer.transport,
            status = "downloading"
        )
        val runtime = TransferRuntime(initial)
        transfers[txId] = runtime
        publishState()

        scope.launch {
            try {
                runCatching { resolveBestRouteBlocking(targetDeviceId) }
                var offset = existingBytes
                val tStart = System.currentTimeMillis()
                var bytesSinceStart = 0L

                RandomAccessFile(partFile, "rw").use { raf ->
                    while (offset < item.size) {
                        if (runtime.cancelled.get()) {
                            runtime.state = runtime.state.copy(status = "cancelled")
                            publishState()
                            return@launch
                        }
                        val activeTr = activeRoutes[targetDeviceId]?.transport ?: peer.transport
                        val chunkBytes = when (activeTr) {
                            "cloud" -> 192L * 1024L
                            "p2p" -> 256L * 1024L
                            else -> 2L * 1024L * 1024L
                        }
                        val end = min(item.size - 1L, offset + chunkBytes - 1L)
                        val r = requestPeerBlocking(
                            targetDeviceId,
                            "GET",
                            "/mesh/media/$itemId",
                            extraHeaders = mapOf("Range" to "bytes=$offset-$end"),
                            timeoutMs = 25_000
                        )
                        if (r.status != 206 && r.status != 200) throw IllegalStateException("HTTP ${r.status}")
                        raf.seek(offset)
                        raf.write(r.body)
                        offset += r.body.size.toLong()
                        bytesSinceStart += r.body.size.toLong()
                        val sec = max(0.05, (System.currentTimeMillis() - tStart) / 1000.0)
                        runtime.state = runtime.state.copy(
                            downloadedBytes = offset,
                            progress = min(1.0, offset.toDouble() / max(1L, item.size).toDouble()),
                            speedBytesPerSec = (bytesSinceStart / sec).toLong(),
                            transport = activeRoutes[targetDeviceId]?.transport ?: runtime.state.transport
                        )
                        publishState()
                    }
                }
                if (finalFile.exists()) finalFile.delete()
                partFile.renameTo(finalFile)
                runtime.state = runtime.state.copy(status = "completed", progress = 1.0)
            } catch (t: Throwable) {
                runtime.state = runtime.state.copy(
                    status = if (runtime.cancelled.get()) "cancelled" else "error",
                    error = if (runtime.cancelled.get()) null else (t.message ?: "Transfer failed")
                )
            }
            publishState()
        }
        return initial
    }

    fun cancelCopy(transferId: String) {
        transfers[transferId]?.cancelled?.set(true)
        publishState()
    }

    suspend fun castToDevice(targetDeviceId: String, sourceDeviceId: String, itemId: String, quality: String = "auto") =
        withContext(Dispatchers.IO) {
            val payload = JSONObject().apply {
                put("sourceDeviceId", sourceDeviceId)
                put("itemId", itemId)
                put("quality", quality)
            }
            val r = requestPeerBlocking(
                targetDeviceId,
                "POST",
                "/mesh/remote/play",
                body = payload.toString().toByteArray(Charsets.UTF_8),
                timeoutMs = 15_000
            )
            if (r.status != 200) throw IllegalStateException("Remote cast failed (${r.status})")
        }

    private fun recordLocalResume(itemKey: String, title: String, posSec: Int, durationSec: Int, sourceDeviceId: String) {
        val ratio = if (durationSec > 0) min(1.0, posSec.toDouble() / durationSec.toDouble()) else 0.0
        val completed = durationSec > 60 && ratio >= 0.93
        resumeEntries[itemKey] = MeshResumeEntry(
            itemKey = itemKey,
            titleKey = MeshProtocol.normalizeTitleKey(title),
            title = title.take(180),
            positionSec = if (completed) 0 else posSec,
            durationSec = durationSec,
            progressRatio = if (completed) 1.0 else ratio,
            completed = completed,
            sourceDeviceId = sourceDeviceId,
            updatedByDeviceId = deviceId,
            updatedByDeviceName = deviceName,
            updatedAt = System.currentTimeMillis()
        )
        persistResumeEntries()
    }

    private fun mergeRemoteResume(arr: JSONArray?) {
        if (arr == null) return
        var changed = false
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val key = o.optString("itemKey", "")
            val updatedAt = o.optLong("updatedAt", 0L)
            if (key.isEmpty() || updatedAt <= 0L) continue
            val existing = resumeEntries[key]
            if (existing == null || updatedAt > existing.updatedAt) {
                val title = o.optString("title", "")
                resumeEntries[key] = MeshResumeEntry(
                    itemKey = key,
                    titleKey = MeshProtocol.normalizeTitleKey(title),
                    title = title.take(180),
                    positionSec = o.optInt("positionSec", 0),
                    durationSec = o.optInt("durationSec", 0),
                    progressRatio = o.optDouble("progressRatio", 0.0),
                    completed = o.optBoolean("completed", false),
                    updatedByDeviceId = o.optString("updatedByDeviceId", ""),
                    updatedByDeviceName = o.optString("updatedByDeviceName", ""),
                    updatedAt = updatedAt
                )
                changed = true
            }
        }
        if (changed) persistResumeEntries()
    }

    private fun sessionToUiState(s: LocalProxySession): MeshActiveStreamState {
        val safeName = URLEncoder.encode(s.item.fileName, "UTF-8").replace("+", "%20")
        val stem = s.item.fileName.substringBeforeLast('.').replace('/', ' ').trim().ifEmpty { "stream" }
        val hlsName = URLEncoder.encode(stem, "UTF-8").replace("+", "%20")
        val url = s.directExternalUrl ?: if (s.plan.mode == "hls-transcode") {
            "http://127.0.0.1:$localProxyPort/proxy/${s.sessionId}/hls/$hlsName.m3u8"
        } else {
            "http://127.0.0.1:$localProxyPort/proxy/${s.sessionId}/$safeName"
        }
        return MeshActiveStreamState(
            sessionId = s.sessionId,
            deviceId = s.deviceId,
            deviceName = s.deviceName,
            itemId = s.item.itemId,
            title = s.item.title,
            fileName = s.item.fileName,
            mode = s.plan.mode,
            preset = s.plan.preset,
            transport = s.activeTransport,
            status = s.status,
            localUrl = url,
            subtitlePath = s.subtitlePath,
            bufferAheadBytes = s.bufferAheadBytes(),
            speedBytesPerSec = s.speedBytesPerSec
        )
    }

    private fun publishState(isSyncing: Boolean = _uiState.value.isSyncing) {
        val localItems = runCatching { buildLocalCatalog() }.getOrElse { emptyList() }
        val enrichedPeers = peers.values.sortedByDescending { it.online }.map { p ->
            val items = p.items.map { mediaItem ->
                val r = findResume(mediaItem.itemId, mediaItem.fileName)
                if (r != null) mediaItem.copy(resumePositionSec = r.positionSec, resumeProgress = r.progressRatio) else mediaItem
            }
            val punched = if (!p.online) p2pUdp?.getPunchedPeer(p.deviceId) else null
            if (punched != null) {
                p.copy(online = true, transport = "p2p", rttMs = punched.rttMs, items = items)
            } else {
                p.copy(items = items)
            }
        }
        _uiState.value = MeshUiSnapshot(
            local = MeshLocalDeviceState(
                deviceId = deviceId,
                deviceName = deviceName,
                platform = "android",
                meshId = meshId,
                meshPort = meshPort,
                lanAddresses = collectLocalLanAddresses(),
                publicUdpAddress = p2pUdp?.getPublicAddressString() ?: "",
                relayUrl = relayUrl,
                remoteEndpoint = remoteEndpoint,
                relayConnected = relayConnected,
                cloudRelayConnected = cloudRelay?.isConnected() == true,
                localItems = localItems
            ),
            peers = enrichedPeers,
            activeStreams = proxySessions.values.filter { !it.closed.get() }.map(::sessionToUiState),
            transfers = transfers.values.map { it.state },
            isSyncing = isSyncing
        )
    }

    // -----------------------------------------------------------------------
    // JSON & Raw HTTP Socket Helpers
    // -----------------------------------------------------------------------
    private fun serializeCatalogItems(items: List<MeshMediaItem>): JSONArray {
        val arr = JSONArray()
        for (it in items) {
            arr.put(JSONObject().apply {
                put("itemId", it.itemId)
                if (it.infoHash != null) put("infoHash", it.infoHash)
                put("title", it.title)
                put("fileName", it.fileName)
                put("ext", it.ext)
                put("mimeType", it.mimeType)
                put("size", it.size)
                put("progress", it.progress)
                put("done", it.done)
                put("isActiveDownload", it.isActiveDownload)
                put("duration", it.duration)
                put("bitrateBps", it.bitrateBps)
                put("resolution", it.resolution)
                put("tags", JSONArray(it.tags))
                val subs = JSONArray()
                for (s in it.subtitles) {
                    subs.put(JSONObject().put("index", s.index).put("name", s.name).put("ext", s.ext))
                }
                put("subtitles", subs)
                put("mtime", it.mtime)
                put("resumePositionSec", it.resumePositionSec)
                put("resumeProgress", it.resumeProgress)
            })
        }
        return arr
    }

    private fun parseCatalogItems(arr: JSONArray?): List<MeshMediaItem> {
        if (arr == null) return emptyList()
        val out = ArrayList<MeshMediaItem>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val itemId = o.optString("itemId", "")
            if (itemId.isEmpty()) continue
            val tags = ArrayList<String>()
            o.optJSONArray("tags")?.let { tArr ->
                for (j in 0 until tArr.length()) tArr.optString(j, "").takeIf { it.isNotBlank() }?.let { tags.add(it) }
            }
            val subs = ArrayList<MeshSubtitleItem>()
            o.optJSONArray("subtitles")?.let { sArr ->
                for (j in 0 until sArr.length()) {
                    val s = sArr.optJSONObject(j) ?: continue
                    subs.add(MeshSubtitleItem(s.optInt("index", j), s.optString("name", ""), s.optString("ext", ".srt")))
                }
            }
            out.add(
                MeshMediaItem(
                    itemId = itemId,
                    infoHash = o.optString("infoHash", "").ifBlank { null },
                    title = o.optString("title", o.optString("fileName", "Video")),
                    fileName = o.optString("fileName", "video.mkv"),
                    ext = o.optString("ext", ".mkv"),
                    mimeType = o.optString("mimeType", "video/x-matroska"),
                    size = o.optLong("size", 0L),
                    progress = o.optDouble("progress", 1.0),
                    done = o.optBoolean("done", true),
                    isActiveDownload = o.optBoolean("isActiveDownload", false),
                    duration = o.optInt("duration", 5400),
                    bitrateBps = o.optLong("bitrateBps", 8_000_000L),
                    resolution = o.optString("resolution", ""),
                    tags = tags,
                    subtitles = subs,
                    mtime = o.optLong("mtime", 0L),
                    resumePositionSec = o.optInt("resumePositionSec", 0),
                    resumeProgress = o.optDouble("resumeProgress", 0.0)
                )
            )
        }
        return out
    }

    private fun readAsciiLine(input: InputStream): String? {
        val baos = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b == -1) return if (baos.size() == 0) null else baos.toString("ISO-8859-1")
            if (b == '\n'.code) break
            if (b != '\r'.code) baos.write(b)
        }
        return baos.toString("ISO-8859-1")
    }

    private fun readExact(input: InputStream, count: Int): ByteArray {
        val buf = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = input.read(buf, offset, count - offset)
            if (n <= 0) break
            offset += n
        }
        return if (offset == count) buf else buf.copyOf(offset)
    }

    private fun writeHttpHeaders(output: OutputStream, status: Int, headers: Map<String, String>) {
        val reason = when (status) {
            200 -> "OK"
            206 -> "Partial Content"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            403 -> "Forbidden"
            404 -> "Not Found"
            416 -> "Range Not Satisfiable"
            else -> "Error"
        }
        val sb = StringBuilder("HTTP/1.1 $status $reason\r\n")
        for ((k, v) in headers) sb.append(k).append(": ").append(v).append("\r\n")
        sb.append("Connection: close\r\n\r\n")
        output.write(sb.toString().toByteArray(Charsets.ISO_8859_1))
    }

    private fun writeHttpResponse(output: OutputStream, status: Int, headers: Map<String, String>, body: ByteArray) {
        val all = LinkedHashMap(headers)
        if (!all.keys.any { it.equals("content-length", ignoreCase = true) }) {
            all["Content-Length"] = body.size.toString()
        }
        writeHttpHeaders(output, status, all)
        if (body.isNotEmpty()) output.write(body)
        output.flush()
    }
}
