package com.svorrent.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

object SearchRepository {
    val PUBLIC_TRACKERS = listOf(
        "udp://tracker.opentrackr.org:1337/announce",
        "udp://open.stealth.si:80/announce",
        "udp://tracker.torrent.eu.org:451/announce",
        "udp://tracker.bittorrent.com:6969/announce",
        "udp://tracker.openbittorrent.com:6969/announce",
        "udp://explodie.org:6969/announce",
        "udp://tracker.cyberia.is:6969/announce"
    )

    private val INDEXER_HOSTS = listOf(
        "apibay.org",
        "api.knaben.org",
        "bitsearch.eu",
        "torrents-csv.com",
        "nyaa.si",
        "extto.org",
        "eztvx.to"
    )

    private val KNABEN_TRACKER_LABELS = mapOf(
        "1337x" to "1337x",
        "thepiratebay" to "ThePirateBay",
        "tpb" to "ThePirateBay",
        "yts" to "YTS",
        "eztv" to "EZTV",
        "rarbg" to "RARBG",
        "rutracker" to "RuTracker",
        "nyaa" to "Nyaa",
        "torrentgalaxy" to "TorrentGalaxy",
        "tgx" to "TorrentGalaxy",
        "solidtorrents" to "SolidTorrents",
        "kickass" to "KickAss",
        "limetorrents" to "Limetorrents",
        "ext" to "extto.org"
    )

    // Precompiled regular expressions to avoid per-item Pattern.compile overhead
    private val NUM_ENTITY_REGEX = Regex("&#(\\d+);")
    private val HTML_TAG_REGEX = Regex("<[^>]*>")
    private val BTIH_REGEX = Regex("""xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})""", RegexOption.IGNORE_CASE)
    private val SIZE_REGEX = Regex("""([\d.]+)\s*([KMGT]?i?B)""", RegexOption.IGNORE_CASE)
    private val WHITESPACE_REGEX = Regex("\\s+")
    private val SQUARE_BRACKET_REGEX = Regex("""\[[^\]]*]""")
    private val PAREN_BRACKET_REGEX = Regex("""\([^\)]*\)""")
    private val CURLY_BRACKET_REGEX = Regex("""\{[^\}]*\}""")
    private val NON_ALNUM_REGEX = Regex("""[^a-z0-9]+""")

    private val HIGH_RES_VIDEO_REGEX = Regex(
        """\b(2160p|1080p|4k|uhd|remux|bluray|blu-ray)\b""",
        RegexOption.IGNORE_CASE
    )
    private val STD_VIDEO_REGEX = Regex(
        """\b(720p|480p|web-dl|webrip|hdrip|bdrip|dvdrip|dvd|brrip|hdtv)\b""",
        RegexOption.IGNORE_CASE
    )
    private val VIDEO_CODEC_REGEX = Regex(
        """\b(x264|x265|hevc|h264|h265|avc|truehd|atmos|dts|ac3|eac3|ddp5\.1|aac|yts|rarbg|yify|swtyblz|galaxyrg|proper|extended)\b""",
        RegexOption.IGNORE_CASE
    )
    private val RELEASE_YEAR_REGEX = Regex("""\b(19\d\d|20\d\d)\b""")
    private val GAME_OR_SOFTWARE_REGEX = Regex(
        """\b(fitgirl|dodi|codex|skidrow|flt|plaza|cpass|telltale|dlc|switch|nsp|xci|iso|rom|emulator|crack|keygen|patch|trainer|mod|apk|setup\.exe)\b""",
        RegexOption.IGNORE_CASE
    )
    private val REPACK_WORD_REGEX = Regex("""\brepack\b""", RegexOption.IGNORE_CASE)

    private val BS_TITLE_REGEX = Regex("""<h3[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)</a>""", RegexOption.IGNORE_CASE)
    private val BS_MAGNET_REGEX = Regex("""href="(magnet:\?[^"]+)"""", RegexOption.IGNORE_CASE)
    private val BS_SEED_FIELD_REGEX = Regex("""data-swarm-field="seeders"[^>]*>\s*([\d,]+)\s*<""", RegexOption.IGNORE_CASE)
    private val BS_SEED_FALLBACK_REGEX = Regex("""text-green-600(?:(?!text-red-600|text-blue-600)[\s\S]){0,240}?<span class="font-medium">\s*(?:<span[^>]*>)?([\d,]+)\s*<""", RegexOption.IGNORE_CASE)
    private val BS_LEECH_FIELD_REGEX = Regex("""data-swarm-field="leechers"[^>]*>\s*([\d,]+)\s*<""", RegexOption.IGNORE_CASE)
    private val BS_LEECH_FALLBACK_REGEX = Regex("""text-red-600(?:(?!text-blue-600)[\s\S]){0,240}?<span class="font-medium">\s*(?:<span[^>]*>)?([\d,]+)\s*<""", RegexOption.IGNORE_CASE)
    private val BS_SIZE_REGEX = Regex("""fa-download[^>]*></i>[\s\S]{0,120}?<span>([\d.]+\s*[KMGT]?i?B)</span>""", RegexOption.IGNORE_CASE)
    private val BS_DATE_REGEX = Regex("""fa-calendar[^>]*></i>[\s\S]{0,120}?<span>\s*([^<]+?)\s*</span>""", RegexOption.IGNORE_CASE)
    private val VALID_TRACKER_URL_RE = Regex("""^(?:udp|https?|wss?)://\S+$""", RegexOption.IGNORE_CASE)

    private val DOUBLE_EXT_MALWARE_RE = Regex("""\.(?:mkv|mp4|avi|mov|wmv|flv|webm|m4v|srt|iso|pdf|mp3)\.(?:exe|scr|bat|cmd|msi|vbs|pif|lnk|ps1|hta)\b""", RegexOption.IGNORE_CASE)
    private val EXECUTABLE_EXT_RE = Regex("""\.(?:exe|msi|scr|bat|cmd|vbs|pif|lnk|ps1|hta)(?:$|[\s\]\)"',])""", RegexOption.IGNORE_CASE)
    private val VIDEO_TRAP_HINT_RE = Regex("""(?:^|[^a-z0-9])(2160p|1080[pi]|720p|480p|4k|uhd|hd|h264|h265|x264|x265|hevc|avc|bluray|blu-ray|bdrip|brrip|web-dl|webrip|camrip|hdcam|hdts|telesync|ts|dvdrip|mkv|mp4|avi|remux|dublado|subbed|dubbed|s\d{1,2}e\d{1,2})(?:$|[^a-z0-9])""", RegexOption.IGNORE_CASE)
    private val SOFTWARE_QUERY_HINT_RE = Regex("""\b(exe|msi|setup|installer|portable|crack|keygen|patch|repack|windows|win64|win32|software|driver|adobe|office|photoshop|game|fitgirl|dodi|codex|skidrow|apk|mac|dmg)\b""", RegexOption.IGNORE_CASE)
    private val HD_TRAP_RE = Regex("""(?:^|[^a-z0-9])(2160p|1080[pi]|4k|uhd|bluray|blu-ray|remux|web-dl|webrip|camrip|hdcam|hdts)(?:$|[^a-z0-9])""", RegexOption.IGNORE_CASE)
    private val SMALL_LEGIT_MEDIA_RE = Regex("""\b(sample|trailer|clip|teaser|srt|sub|subs|subtitle|subtitles|nfo|ost|soundtrack|theme|mp3|flac|short|ep|episode)\b""", RegexOption.IGNORE_CASE)
    private val SPECIALTY_TRACKER_PROVIDERS = setOf("RuTracker", "TokyoTosho", "Sukebei", "Nyaa")

    private val NYAA_ITEM_REGEX = Regex("""<item>([\s\S]*?)</item>""", RegexOption.IGNORE_CASE)
    private val NYAA_TITLE_REGEX = Regex("""<title>([\s\S]*?)</title>""", RegexOption.IGNORE_CASE)
    private val NYAA_CDATA_REGEX = Regex("""<!\[CDATA\[([\s\S]*?)\]\]>""")
    private val NYAA_HASH_REGEX = Regex("""<nyaa:infoHash>([a-fA-F0-9]{40})</nyaa:infoHash>""", RegexOption.IGNORE_CASE)
    private val NYAA_SEED_REGEX = Regex("""<nyaa:seeders>(\d+)</nyaa:seeders>""", RegexOption.IGNORE_CASE)
    private val NYAA_LEECH_REGEX = Regex("""<nyaa:leechers>(\d+)</nyaa:leechers>""", RegexOption.IGNORE_CASE)
    private val NYAA_SIZE_REGEX = Regex("""<nyaa:size>([\s\S]*?)</nyaa:size>""", RegexOption.IGNORE_CASE)

    private data class CachedQueryEntry(
        val timestampMs: Long,
        val results: List<SearchResultItem>
    )

    private data class ScoredSearchItem(
        val item: SearchResultItem,
        val score: Long
    )

    private const val QUERY_CACHE_TTL_MS = 90_000L
    private const val QUERY_CACHE_MAX_SIZE = 30
    private val queryCache = ConcurrentHashMap<String, CachedQueryEntry>()

    private val dnsCache = ConcurrentHashMap<String, String>()
    private val inFlightDns = ConcurrentHashMap<String, CompletableFuture<String?>>()
    private val blockedDirectHosts = ConcurrentHashMap.newKeySet<String>()
    private val unreachableHostsUntil = ConcurrentHashMap<String, Long>()
    private val networkRaceScope = CoroutineScope(Dispatchers.IO + SupervisorJob())

    fun decodeHtmlEntities(input: String?): String {
        if (input.isNullOrEmpty()) return ""
        if (!input.contains('&')) return input
        var str = input
            .replace("&amp;", "&", ignoreCase = true)
            .replace("&lt;", "<", ignoreCase = true)
            .replace("&gt;", ">", ignoreCase = true)
            .replace("&quot;", "\"", ignoreCase = true)
            .replace("&#039;", "'", ignoreCase = true)
            .replace("&#39;", "'", ignoreCase = true)
            .replace("&apos;", "'", ignoreCase = true)
            .replace("&#x27;", "'", ignoreCase = true)
            .replace("&#x3d;", "=", ignoreCase = true)
            .replace("&#61;", "=", ignoreCase = true)

        if (str.contains("&#")) {
            str = NUM_ENTITY_REGEX.replace(str) { match ->
                val code = match.groupValues[1].toIntOrNull()
                if (code != null && code in 32..126) code.toChar().toString() else match.value
            }
        }
        return str
    }

    fun stripHtmlTags(input: String?): String {
        if (input.isNullOrEmpty()) return ""
        if (!input.contains('<')) return input.trim()
        return input.replace(HTML_TAG_REGEX, "").trim()
    }

    fun sanitizeSwarmCount(raw: Any?): Int {
        if (raw == null) return 0
        val str = raw.toString().trim()
        val n = str.toLongOrNull() ?: return 0
        if (n <= 0) return 0
        // Mask out 64-bit internal tracking flags (e.g. 4294967301 = 2^32 + 5)
        val masked = (n and 0xFFFFFFFFL).toInt()
        if (masked > 500000 || masked < 0) return 0
        return masked
    }

    fun extractInfoHash(magnetOrHash: String?): String {
        if (magnetOrHash.isNullOrBlank()) return ""
        val trimmed = magnetOrHash.trim()
        if (trimmed.length == 40 && trimmed.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
            return trimmed.lowercase()
        }
        val match = BTIH_REGEX.find(trimmed)
        if (match != null) {
            return match.groupValues[1].lowercase()
        }
        return ""
    }

    fun parseFormattedSize(sizeStr: String): Long {
        val clean = sizeStr.trim()
        if (clean.isEmpty()) return 0L
        val match = SIZE_REGEX.find(clean) ?: return 0L
        val num = match.groupValues[1].toDoubleOrNull() ?: return 0L
        val unit = match.groupValues[2].uppercase()
        val multiplier = when {
            unit.startsWith("T") -> 1024L * 1024L * 1024L * 1024L
            unit.startsWith("G") -> 1024L * 1024L * 1024L
            unit.startsWith("M") -> 1024L * 1024L
            unit.startsWith("K") -> 1024L
            else -> 1L
        }
        return (num * multiplier).toLong()
    }

    fun buildSearchQueries(rawQuery: String): List<String> {
        val clean = rawQuery.trim()
        if (clean.isEmpty()) return emptyList()
        val variants = LinkedHashSet<String>()
        variants.add(clean)

        val words = clean.split(WHITESPACE_REGEX).filter { it.isNotEmpty() }
        if (words.isNotEmpty()) {
            val wildcardWords = words.map { w ->
                if (w.length >= 3 && !w.endsWith("*") && w.all { it.isLetterOrDigit() || it == '_' || it == '-' }) {
                    "$w*"
                } else {
                    w
                }
            }
            val wildcardQuery = wildcardWords.joinToString(" ")
            if (wildcardQuery != clean) {
                variants.add(wildcardQuery)
            }
        }
        return variants.toList()
    }

    fun buildMagnetUri(infoHash: String, displayName: String): String {
        val cleanHash = extractInfoHash(infoHash).ifEmpty { infoHash.trim().lowercase() }
        val encodedName = URLEncoder.encode(displayName, "UTF-8")
        val trackersPart = PUBLIC_TRACKERS.joinToString("") {
            "&tr=" + URLEncoder.encode(it, "UTF-8")
        }
        return "magnet:?xt=urn:btih:$cleanHash&dn=$encodedName$trackersPart"
    }

    fun sanitizeMagnetUri(rawMagnet: String, fallbackHash: String = "", fallbackTitle: String = ""): String {
        val hash = extractInfoHash(rawMagnet).ifEmpty { extractInfoHash(fallbackHash) }
        val trimmed = rawMagnet.trim()
        if (!trimmed.startsWith("magnet:?", ignoreCase = true)) {
            return if (hash.isNotEmpty()) buildMagnetUri(hash, fallbackTitle.ifBlank { "Torrent" }) else ""
        }
        val queryPart = trimmed.substringAfter('?', "")
        if (queryPart.isEmpty()) {
            return if (hash.isNotEmpty()) buildMagnetUri(hash, fallbackTitle.ifBlank { "Torrent" }) else ""
        }
        val outParams = ArrayList<String>()
        if (hash.isNotEmpty()) {
            outParams.add("xt=urn:btih:$hash")
        }
        var hasXt = hash.isNotEmpty()
        var hasDn = false
        val seenTrackers = HashSet<String>()
        for (pair in queryPart.split('&')) {
            if (pair.isEmpty()) continue
            val eq = pair.indexOf('=')
            val key = (if (eq >= 0) pair.substring(0, eq) else pair).lowercase(Locale.US)
            val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
            when (key) {
                "xt" -> {
                    if (!hasXt && rawVal.isNotBlank()) {
                        outParams.add("xt=$rawVal")
                        hasXt = true
                    }
                }
                "dn" -> {
                    if (!hasDn && rawVal.isNotBlank()) {
                        outParams.add("dn=$rawVal")
                        hasDn = true
                    }
                }
                "tr" -> {
                    val decoded = runCatching { java.net.URLDecoder.decode(rawVal, "UTF-8").trim() }.getOrDefault(rawVal.trim())
                    if (VALID_TRACKER_URL_RE.matches(decoded) && seenTrackers.add(decoded)) {
                        outParams.add("tr=${URLEncoder.encode(decoded, "UTF-8")}")
                    }
                }
                else -> outParams.add(pair)
            }
        }
        if (!hasXt) return ""
        if (!hasDn && fallbackTitle.isNotBlank()) {
            outParams.add(1, "dn=${URLEncoder.encode(fallbackTitle, "UTF-8")}")
        }
        return "magnet:?${outParams.joinToString("&")}"
    }

    fun isSuspectedFakeOrMalware(
        title: String,
        sizeBytes: Long = 0L,
        query: String = "",
        aliasTitles: List<String> = emptyList()
    ): Pair<Boolean, String> {
        val titles = (listOf(title) + aliasTitles).filter { it.isNotBlank() }
        if (titles.isEmpty()) return false to ""
        val queryWantsSoftware = SOFTWARE_QUERY_HINT_RE.containsMatchIn(query)

        for (t in titles) {
            if (DOUBLE_EXT_MALWARE_RE.containsMatchIn(t)) {
                return true to "Executable disguised as media file"
            }
            if (EXECUTABLE_EXT_RE.containsMatchIn(t)) {
                if (VIDEO_TRAP_HINT_RE.containsMatchIn(t)) {
                    return true to "Executable file (.exe) disguised as video release"
                }
                if (!queryWantsSoftware && RELEASE_YEAR_REGEX.containsMatchIn(t) && !GAME_OR_SOFTWARE_REGEX.containsMatchIn(t)) {
                    return true to "Suspicious executable file for media search"
                }
            }
        }

        val primary = titles[0]
        if (sizeBytes in 1L until (25L * 1024L * 1024L) &&
            HD_TRAP_RE.containsMatchIn(primary) &&
            !SMALL_LEGIT_MEDIA_RE.containsMatchIn(primary)
        ) {
            return true to "Suspiciously small file for HD video release"
        }

        return false to ""
    }

    fun classifySearchResultHealth(
        item: SearchResultItem,
        liveStats: LiveSwarmStats? = null,
        query: String = "",
        aliasTitles: List<String> = emptyList()
    ): SearchResultItem {
        val claimedSeeds = sanitizeSwarmCount(item.claimedSeeds.takeIf { it > 0 } ?: item.seeds)
        val claimedPeers = sanitizeSwarmCount(item.claimedPeers.takeIf { it > 0 } ?: item.leechers)
        val providers = item.providers.ifEmpty { if (item.provider.isNotBlank()) listOf(item.provider) else emptyList() }
        val (flaggedMalware, malwareReason) = if (item.risk == "malware") {
            true to (item.healthReason.ifBlank { "Suspicious executable file disguised as media release" })
        } else {
            isSuspectedFakeOrMalware(item.title, item.sizeBytes, query, aliasTitles)
        }
        val isCam = item.isCam || SearchFilterHelper.isCamRelease(item.title)

        val hasLive = liveStats != null && liveStats.trackersResponded > 0
        val rawLiveSeeds = if (hasLive) sanitizeSwarmCount(liveStats!!.liveSeeds) else 0
        val rawLivePeers = if (hasLive) sanitizeSwarmCount(liveStats!!.livePeers) else 0
        val responders = liveStats?.trackersResponded ?: 0

        val isSpecialtyFallback = hasLive &&
            rawLiveSeeds == 0 &&
            rawLivePeers == 0 &&
            claimedSeeds >= 25 &&
            providers.any { SPECIALTY_TRACKER_PROVIDERS.contains(it) }

        val liveVerified = hasLive && !isSpecialtyFallback
        val effectiveSeeds = if (liveVerified) rawLiveSeeds else claimedSeeds
        val effectivePeers = if (liveVerified) rawLivePeers else claimedPeers

        val health: String
        val risk: String?
        val reason: String

        when {
            flaggedMalware -> {
                health = "malware"
                risk = "malware"
                reason = malwareReason
            }
            liveVerified && rawLiveSeeds == 0 -> {
                health = "dead"
                risk = null
                reason = if (rawLivePeers > 0) {
                    "0 live seeders across $responders trackers ($rawLivePeers leechers only)"
                } else {
                    "Confirmed 0 live seeders across $responders trackers"
                }
            }
            liveVerified && rawLiveSeeds < 15 && claimedSeeds >= 50 && claimedSeeds >= rawLiveSeeds * 8 -> {
                health = "inflated"
                risk = null
                reason = "Live trackers report $rawLiveSeeds seeds (indexer claimed $claimedSeeds)"
            }
            liveVerified && rawLiveSeeds < 5 -> {
                health = "low"
                risk = null
                reason = "Low live swarm ($rawLiveSeeds seeds across $responders trackers)"
            }
            liveVerified -> {
                health = "verified"
                risk = null
                reason = "Verified live across $responders trackers"
            }
            isSpecialtyFallback -> {
                health = "unverified"
                risk = null
                reason = "Not listed on public UDP trackers (indexer reports $claimedSeeds seeds)"
            }
            claimedSeeds == 0 -> {
                health = "dead"
                risk = null
                reason = "Indexer reports 0 seeders"
            }
            claimedSeeds < 5 -> {
                health = "low"
                risk = null
                reason = "Indexer reports $claimedSeeds seeds"
            }
            else -> {
                health = "unverified"
                risk = null
                reason = "Indexer reported"
            }
        }

        return item.copy(
            seeds = effectiveSeeds,
            leechers = effectivePeers,
            claimedSeeds = claimedSeeds,
            claimedPeers = claimedPeers,
            liveVerified = liveVerified,
            health = health,
            healthReason = reason,
            risk = risk,
            isCam = isCam,
            providers = providers
        )
    }

    fun normalizeTitleForDedup(title: String): String {
        return title.lowercase()
            .replace(SQUARE_BRACKET_REGEX, " ")
            .replace(PAREN_BRACKET_REGEX, " ")
            .replace(CURLY_BRACKET_REGEX, " ")
            .replace(NON_ALNUM_REGEX, " ")
            .trim()
    }

    fun scoreSearchResult(item: SearchResultItem, query: String = ""): Long {
        val lowerQuery = query.trim().lowercase()
        val queryTokens = if (lowerQuery.isEmpty()) {
            emptyList()
        } else {
            lowerQuery.split(NON_ALNUM_REGEX).filter { it.length >= 2 }
        }
        return scoreSearchResultTokens(item, lowerQuery, queryTokens)
    }

    private fun scoreSearchResultTokens(
        item: SearchResultItem,
        lowerQuery: String,
        queryTokens: List<String>
    ): Long {
        var score = 0L
        val title = item.title.trim()
        val lowerTitle = title.lowercase()

        // 1. Query matching
        if (lowerQuery.isNotEmpty() && lowerTitle.contains(lowerQuery)) {
            score += 4000L
        }
        if (lowerQuery.isNotEmpty() && lowerTitle.startsWith(lowerQuery)) {
            score += 1500L
        }
        if (queryTokens.isNotEmpty()) {
            val matched = queryTokens.count { lowerTitle.contains(it) }
            score += ((matched.toDouble() / queryTokens.size) * 2000L).toLong()
        }

        // 2. Video & Movie Indicators (1080p/4K preferred over 720p/SD)
        val isHighResVideo = HIGH_RES_VIDEO_REGEX.containsMatchIn(lowerTitle)
        val isStdVideo = !isHighResVideo && STD_VIDEO_REGEX.containsMatchIn(lowerTitle)
        val hasVideoRes = isHighResVideo || isStdVideo
        if (isHighResVideo) {
            score += 4800L
        } else if (isStdVideo) {
            score += 4200L
        }

        if (VIDEO_CODEC_REGEX.containsMatchIn(lowerTitle)) {
            score += 2500L
        }

        if (RELEASE_YEAR_REGEX.containsMatchIn(lowerTitle)) {
            score += 2000L
        }

        // 3. File size heuristics for Movies vs tiny patches / cracks
        val sizeBytes = item.sizeBytes
        if (sizeBytes in (700L * 1024L * 1024L)..(90L * 1024L * 1024L * 1024L)) {
            score += 3000L
            if (sizeBytes in (1200L * 1024L * 1024L)..(35L * 1024L * 1024L * 1024L)) {
                score += 1500L
            }
        } else if (sizeBytes in 1L until (60L * 1024L * 1024L)) {
            score -= 6000L
        }

        // 4. Non-movie / Game / Software penalties (do not penalize scene BluRay/1080p REPACK movies)
        val isGameOrSoftware = GAME_OR_SOFTWARE_REGEX.containsMatchIn(lowerTitle) ||
            (!hasVideoRes && REPACK_WORD_REGEX.containsMatchIn(lowerTitle))
        if (isGameOrSoftware) {
            score -= 7000L
        }

        // 5. Penalize fragmented / bracket-only titles
        if (title.startsWith("(") && title.endsWith(")")) {
            score -= 8000L
        }

        // 6. Seed health, safety, quality trust & multi-source consensus
        val seeds = item.seeds.coerceAtLeast(0)
        val peers = item.leechers.coerceAtLeast(0)
        when {
            item.risk == "malware" || item.health == "malware" -> score -= 35000L
            item.health == "dead" || seeds == 0 -> score -= if (peers > 0) 11500L else 13000L
            else -> {
                score += seeds.coerceAtMost(2500) + (kotlin.math.log10(seeds + 1.0) * 900.0).toLong()
                if (item.liveVerified && seeds >= 5) {
                    score += 1200L
                } else if (item.health == "inflated") {
                    score -= 1200L
                }
            }
        }
        if (item.isCam || SearchFilterHelper.isCamRelease(title)) {
            score -= 2200L
        }
        val sourceCount = item.providers.size.coerceAtLeast(1)
        if (sourceCount >= 2) {
            score += ((sourceCount - 1) * 700L).coerceAtMost(2100L)
        }

        return score
    }

    private fun queryDoHEndpoint(dohUrl: String): String? {
        var conn: HttpsURLConnection? = null
        return try {
            conn = (URL(dohUrl).openConnection() as HttpsURLConnection).apply {
                requestMethod = "GET"
                setRequestProperty("Accept", "application/dns-json")
                connectTimeout = 2000
                readTimeout = 2000
            }
            if (conn.responseCode != 200) return null
            val body = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
            val json = JSONObject(body)
            val answers = json.optJSONArray("Answer") ?: return null
            for (i in 0 until answers.length()) {
                val ans = answers.getJSONObject(i)
                if (ans.optInt("type") == 1) {
                    val data = ans.optString("data")
                    if (data.isNotBlank()) {
                        return data
                    }
                }
            }
            null
        } catch (_: Exception) {
            null
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun resolveViaDoH(hostname: String): String? {
        dnsCache[hostname]?.let { return it }

        val future = CompletableFuture<String?>()
        val existing = inFlightDns.putIfAbsent(hostname, future)
        if (existing != null) {
            return runCatching { existing.get(3500, TimeUnit.MILLISECONDS) }.getOrNull()
        }

        return try {
            val encodedHost = URLEncoder.encode(hostname, "UTF-8")
            val ip = queryDoHEndpoint("https://1.1.1.1/dns-query?name=$encodedHost&type=A")
                ?: queryDoHEndpoint("https://8.8.8.8/resolve?name=$encodedHost&type=A")
            if (!ip.isNullOrBlank()) {
                dnsCache[hostname] = ip
            }
            future.complete(ip)
            ip
        } catch (_: Throwable) {
            future.complete(null)
            null
        } finally {
            inFlightDns.remove(hostname, future)
        }
    }

    suspend fun prewarmIndexers() = withContext(Dispatchers.IO) {
        runCatching {
            coroutineScope {
                INDEXER_HOSTS
                    .filter { !dnsCache.containsKey(it) }
                    .map { host -> async { resolveViaDoH(host) } }
                    .awaitAll()
            }
        }
    }

    private fun areAllIndexersMarkedUnreachable(nowMs: Long): Boolean {
        return INDEXER_HOSTS.all { host ->
            val until = unreachableHostsUntil[host]
            until != null && nowMs < until
        }
    }

    private fun fetchDirect(
        parsed: URL,
        headers: Map<String, String>,
        connectMs: Int,
        readMs: Int,
        method: String = "GET",
        bodyBytes: ByteArray? = null
    ): String {
        var conn: HttpURLConnection? = null
        try {
            conn = (parsed.openConnection() as HttpURLConnection).apply {
                requestMethod = method
                setRequestProperty("User-Agent", "Mozilla/5.0 (Android; Mobile; Svorrent/${BuildConfig.VERSION_NAME})")
                for ((k, v) in headers) {
                    setRequestProperty(k, v)
                }
                connectTimeout = connectMs
                readTimeout = readMs
                if (bodyBytes != null) {
                    doOutput = true
                    setFixedLengthStreamingMode(bodyBytes.size)
                }
            }
            if (bodyBytes != null) {
                conn.outputStream.use { it.write(bodyBytes) }
            }
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IOException("HTTP $code from ${parsed.host}")
            }
            return BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun fetchViaDoHIp(
        parsed: URL,
        resolvedIp: String,
        headers: Map<String, String>,
        connectMs: Int,
        readMs: Int,
        method: String = "GET",
        bodyBytes: ByteArray? = null
    ): String {
        val sniHost = parsed.host
        val baseFactory = SSLSocketFactory.getDefault() as SSLSocketFactory
        val sniFactory = object : SSLSocketFactory() {
            override fun getDefaultCipherSuites(): Array<String> = baseFactory.defaultCipherSuites
            override fun getSupportedCipherSuites(): Array<String> = baseFactory.supportedCipherSuites
            override fun createSocket(s: Socket?, host: String?, port: Int, autoClose: Boolean): Socket {
                val ssl = baseFactory.createSocket(s, sniHost, port, autoClose) as SSLSocket
                ssl.sslParameters = ssl.sslParameters.apply { serverNames = listOf(SNIHostName(sniHost)) }
                return ssl
            }
            override fun createSocket(host: String?, port: Int): Socket {
                val ssl = baseFactory.createSocket(InetAddress.getByName(resolvedIp), port) as SSLSocket
                ssl.sslParameters = SSLParameters().apply { serverNames = listOf(SNIHostName(sniHost)) }
                return ssl
            }
            override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
                createSocket(host, port)
            override fun createSocket(host: InetAddress?, port: Int): Socket =
                createSocket(sniHost, port)
            override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
                createSocket(sniHost, port)
        }

        val ipUrl = URL(parsed.protocol, resolvedIp, if (parsed.port == -1) 443 else parsed.port, parsed.file)
        var httpsConn: HttpsURLConnection? = null
        try {
            httpsConn = (ipUrl.openConnection() as HttpsURLConnection).apply {
                sslSocketFactory = sniFactory
                requestMethod = method
                setRequestProperty("Host", sniHost)
                setRequestProperty("User-Agent", "Mozilla/5.0 (Android; Mobile; Svorrent/${BuildConfig.VERSION_NAME})")
                for ((k, v) in headers) {
                    setRequestProperty(k, v)
                }
                setHostnameVerifier { _, session ->
                    HttpsURLConnection.getDefaultHostnameVerifier().verify(sniHost, session)
                }
                connectTimeout = connectMs
                readTimeout = readMs
                if (bodyBytes != null) {
                    doOutput = true
                    setFixedLengthStreamingMode(bodyBytes.size)
                }
            }
            if (bodyBytes != null) {
                httpsConn.outputStream.use { it.write(bodyBytes) }
            }
            val code = httpsConn.responseCode
            if (code !in 200..299) {
                throw IOException("HTTP $code from $sniHost via DoH")
            }
            return BufferedReader(InputStreamReader(httpsConn.inputStream)).use { it.readText() }
        } finally {
            runCatching { httpsConn?.disconnect() }
        }
    }

    internal suspend fun fetchBytesWithLimit(
        targetUrl: String,
        maxBytes: Int = 1_500_000,
        connectMs: Int = 3500,
        readMs: Int = 4500
    ): ByteArray? = withContext(Dispatchers.IO) {
        var currentUrl = targetUrl
        var hops = 0
        while (hops < 4) {
            var conn: HttpURLConnection? = null
            try {
                val parsed = URL(currentUrl)
                if (!parsed.protocol.equals("https", ignoreCase = true)) return@withContext null
                conn = (parsed.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    setRequestProperty("User-Agent", "Mozilla/5.0 (Android; Mobile; Svorrent/${BuildConfig.VERSION_NAME})")
                    setRequestProperty("Accept", "image/webp,image/jpeg,image/png,image/*;q=0.8")
                    connectTimeout = connectMs
                    readTimeout = readMs
                }
                val code = conn.responseCode
                if (code in 300..399) {
                    val location = conn.getHeaderField("Location") ?: return@withContext null
                    val nextUrl = URL(parsed, location).toString()
                    if (!DiscoverRepository.isAllowedPosterUrl(nextUrl)) return@withContext null
                    currentUrl = nextUrl
                    hops++
                    continue
                }
                if (code !in 200..299) return@withContext null
                val contentType = conn.contentType ?: ""
                if (contentType.isNotBlank() && !contentType.startsWith("image/", ignoreCase = true)) {
                    return@withContext null
                }
                val declaredLen = conn.contentLength
                if (declaredLen > maxBytes) return@withContext null
                val buffer = ByteArray(16 * 1024)
                val out = ByteArrayOutputStream(if (declaredLen in 1..maxBytes) declaredLen else 32 * 1024)
                conn.inputStream.use { input ->
                    var total = 0
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        total += read
                        if (total > maxBytes) return@withContext null
                        out.write(buffer, 0, read)
                    }
                }
                return@withContext out.toByteArray()
            } catch (_: Throwable) {
                return@withContext null
            } finally {
                runCatching { conn?.disconnect() }
            }
        }
        null
    }

    fun fetchUrlWithDoHFallback(targetUrl: String, headers: Map<String, String> = emptyMap()): String {
        val parsed = URL(targetUrl)
        val host = parsed.host

        if (!blockedDirectHosts.contains(host)) {
            try {
                return fetchDirect(parsed, headers, connectMs = 1800, readMs = 2800)
            } catch (_: Exception) {
                blockedDirectHosts.add(host)
            }
        }

        val resolvedIp = resolveViaDoH(host)
            ?: throw IOException("Could not reach search index ($host). Check internet connection.")

        return fetchViaDoHIp(parsed, resolvedIp, headers, connectMs = 2200, readMs = 3200)
    }

    internal suspend fun fetchUrlFast(
        targetUrl: String,
        headers: Map<String, String> = emptyMap()
    ): String = requestUrlFast(targetUrl, headers, method = "GET", bodyBytes = null)

    internal suspend fun postJsonFast(
        targetUrl: String,
        jsonBody: String,
        headers: Map<String, String> = emptyMap()
    ): String {
        val mergedHeaders = LinkedHashMap<String, String>(headers.size + 2).apply {
            put("Content-Type", "application/json")
            put("Accept", "application/json")
            putAll(headers)
        }
        return requestUrlFast(
            targetUrl = targetUrl,
            headers = mergedHeaders,
            method = "POST",
            bodyBytes = jsonBody.toByteArray(Charsets.UTF_8)
        )
    }

    private suspend fun requestUrlFast(
        targetUrl: String,
        headers: Map<String, String> = emptyMap(),
        method: String = "GET",
        bodyBytes: ByteArray? = null
    ): String = withContext(Dispatchers.IO) {
        val parsed = URL(targetUrl)
        val host = parsed.host
        val now = System.currentTimeMillis()

        val blockedUntil = unreachableHostsUntil[host]
        if (blockedUntil != null) {
            if (now < blockedUntil && !areAllIndexersMarkedUnreachable(now)) {
                throw IOException("Host $host temporarily unreachable")
            } else if (now >= blockedUntil) {
                unreachableHostsUntil.remove(host)
            }
        }

        if (blockedDirectHosts.contains(host)) {
            return@withContext try {
                val ip = resolveViaDoH(host)
                    ?: throw IOException("Could not resolve $host via DoH")
                fetchViaDoHIp(parsed, ip, headers, connectMs = 2000, readMs = 3000, method = method, bodyBytes = bodyBytes)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                unreachableHostsUntil[host] = System.currentTimeMillis() + 60_000L
                throw e
            }
        }

        val outcome = Channel<Result<String>>(Channel.UNLIMITED)
        val directFailed = CompletableDeferred<Unit>()

        val directJob = networkRaceScope.launch {
            val res = runCatching {
                fetchDirect(parsed, headers, connectMs = 1500, readMs = 2800, method = method, bodyBytes = bodyBytes)
            }
            if (res.exceptionOrNull() is CancellationException) return@launch
            if (res.isFailure) {
                blockedDirectHosts.add(host)
                directFailed.complete(Unit)
            }
            if (!isActive) return@launch
            outcome.trySend(res)
        }

        val dohJob = networkRaceScope.launch {
            withTimeoutOrNull(450L) {
                directFailed.await()
            }
            if (!isActive) return@launch
            val res = runCatching {
                val ip = resolveViaDoH(host)
                    ?: throw IOException("Could not resolve $host via DoH")
                fetchViaDoHIp(parsed, ip, headers, connectMs = 2000, readMs = 3000, method = method, bodyBytes = bodyBytes)
            }
            if (!isActive || res.exceptionOrNull() is CancellationException) return@launch
            outcome.trySend(res)
        }

        try {
            val first = outcome.receive()
            if (first.isSuccess) {
                return@withContext first.getOrThrow()
            }

            val second = outcome.receive()
            if (second.isSuccess) {
                return@withContext second.getOrThrow()
            }

            unreachableHostsUntil[host] = System.currentTimeMillis() + 60_000L
            throw second.exceptionOrNull()
                ?: first.exceptionOrNull()
                ?: IOException("Could not reach search index ($host)")
        } finally {
            directJob.cancel()
            dohJob.cancel()
        }
    }

    // 1. ThePirateBay (apibay.org JSON API)
    internal fun parseThePirateBayJson(raw: String, maxItems: Int = Int.MAX_VALUE): List<SearchResultItem> {
        val arr = JSONArray(raw)
        val cap = minOf(arr.length(), maxItems)
        val results = ArrayList<SearchResultItem>(cap)

        for (i in 0 until cap) {
            val obj = arr.getJSONObject(i)
            val name = decodeHtmlEntities(stripHtmlTags(obj.optString("name", "")))
            val infoHash = obj.optString("info_hash", "").trim().lowercase()
            if (name.isEmpty() || name.equals("No results returned", ignoreCase = true) || infoHash.length != 40 || infoHash == "0".repeat(40)) {
                continue
            }

            val sizeBytes = obj.optString("size", "0").toLongOrNull() ?: 0L
            val seeds = sanitizeSwarmCount(obj.opt("seeders"))
            val leechers = sanitizeSwarmCount(obj.opt("leechers"))
            val addedSec = obj.optString("added", "0").toLongOrNull() ?: 0L
            val age = if (addedSec > 1_000_000_000L) Formatters.formatRelativeAgeFromMs(addedSec * 1000L) else ""
            val imdbId = obj.optString("imdb", "").trim().takeIf { it.matches(Regex("""^tt\d+$""", RegexOption.IGNORE_CASE)) } ?: ""
            val catCode = obj.optString("category", "200").toIntOrNull() ?: 200
            val catName = when (catCode / 100) {
                1 -> "Audio"
                2 -> "Video"
                3 -> "Apps"
                4 -> "Games"
                else -> "Other"
            }

            results.add(
                SearchResultItem(
                    id = infoHash,
                    title = name,
                    sizeBytes = sizeBytes,
                    sizeFormatted = Formatters.formatBytes(sizeBytes),
                    seeds = seeds,
                    leechers = leechers,
                    provider = "ThePirateBay",
                    infoHash = infoHash,
                    magnet = buildMagnetUri(infoHash, name),
                    category = catName,
                    age = age,
                    imdbId = imdbId
                )
            )
        }
        return results
    }

    fun searchThePirateBay(query: String): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val raw = fetchUrlWithDoHFallback("https://apibay.org/q.php?q=$encoded&cat=0")
        return parseThePirateBayJson(raw)
    }

    private suspend fun searchThePirateBayFast(query: String): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val raw = fetchUrlFast("https://apibay.org/q.php?q=$encoded&cat=0")
        return parseThePirateBayJson(raw)
    }

    // 2. BitSearch (Linear chunked HTML parser - avoids lookahead backtracking on 180 KB HTML)
    private fun parseBitSearchDateMs(raw: String?): Long? {
        if (raw.isNullOrBlank()) return null
        val trimmed = raw.trim()
        val formats = arrayOf("MM/dd/yyyy", "yyyy-MM-dd", "dd/MM/yyyy", "MMM dd, yyyy")
        for (pattern in formats) {
            try {
                val sdf = SimpleDateFormat(pattern, Locale.US).apply {
                    timeZone = TimeZone.getTimeZone("UTC")
                    isLenient = false
                }
                val parsed = sdf.parse(trimmed)
                if (parsed != null) return parsed.time
            } catch (_: Throwable) {
            }
        }
        return null
    }

    internal fun parseBitSearchHtml(html: String, nowMs: Long = System.currentTimeMillis()): List<SearchResultItem> {
        val chunks = html.split("torrent-result-card", ignoreCase = true)
        if (chunks.size <= 1) return emptyList()
        val results = ArrayList<SearchResultItem>(chunks.size - 1)

        for (idx in 1 until chunks.size) {
            val card = chunks[idx].take(12288)

            val titleMatch = BS_TITLE_REGEX.find(card) ?: continue
            val title = decodeHtmlEntities(stripHtmlTags(titleMatch.groupValues[1]))
            if (title.isBlank()) continue

            val magnetMatch = BS_MAGNET_REGEX.find(card)
            val rawMagnet = magnetMatch?.groupValues?.get(1)
                ?.replace("&#x3D;", "=", ignoreCase = true)
                ?.replace("&amp;", "&")
                ?: ""
            val infoHash = extractInfoHash(rawMagnet)
            if (infoHash.isEmpty()) continue
            val magnet = sanitizeMagnetUri(rawMagnet, infoHash, title)

            val seedRaw = BS_SEED_FIELD_REGEX.find(card)?.groupValues?.get(1)
                ?: BS_SEED_FALLBACK_REGEX.find(card)?.groupValues?.get(1)
                ?: "0"
            val seeds = sanitizeSwarmCount(seedRaw.replace(",", ""))

            val leechRaw = BS_LEECH_FIELD_REGEX.find(card)?.groupValues?.get(1)
                ?: BS_LEECH_FALLBACK_REGEX.find(card)?.groupValues?.get(1)
                ?: "0"
            val leechers = sanitizeSwarmCount(leechRaw.replace(",", ""))

            val sizeFormatted = BS_SIZE_REGEX.find(card)?.groupValues?.get(1)?.trim() ?: ""
            val sizeBytes = parseFormattedSize(sizeFormatted)

            val dateStr = BS_DATE_REGEX.find(card)?.groupValues?.get(1)?.trim()
            val dateMs = parseBitSearchDateMs(dateStr)
            val age = if (dateMs != null) Formatters.formatRelativeAgeFromMs(dateMs, nowMs) else ""

            val lowerTitle = title.lowercase()
            val category = when {
                lowerTitle.contains("mp3") || lowerTitle.contains("flac") -> "Audio"
                lowerTitle.contains("apk") || lowerTitle.contains(".exe") -> "Apps"
                else -> "Video"
            }

            results.add(
                SearchResultItem(
                    id = infoHash,
                    title = title,
                    sizeBytes = sizeBytes,
                    sizeFormatted = if (sizeFormatted.isNotEmpty()) sizeFormatted else Formatters.formatBytes(sizeBytes),
                    seeds = seeds,
                    leechers = leechers,
                    provider = "BitSearch",
                    infoHash = infoHash,
                    magnet = magnet,
                    category = category,
                    age = age
                )
            )
        }
        return results
    }

    fun searchBitSearch(query: String, page: Int = 1): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val url = "https://bitsearch.eu/search?q=$encoded&page=$page"
        val html = fetchUrlWithDoHFallback(url, mapOf("Accept" to "text/html,application/xhtml+xml"))
        return parseBitSearchHtml(html)
    }

    private suspend fun searchBitSearchFast(query: String, page: Int = 1): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val url = "https://bitsearch.eu/search?q=$encoded&page=$page"
        val html = fetchUrlFast(url, mapOf("Accept" to "text/html,application/xhtml+xml"))
        return parseBitSearchHtml(html)
    }

    // 3. Torrents.csv (Open JSON Torrent Index)
    private fun parseTorrentsCsvJson(raw: String): List<SearchResultItem> {
        val obj = JSONObject(raw)
        val arr = obj.optJSONArray("torrents") ?: return emptyList()
        val results = ArrayList<SearchResultItem>(arr.length())

        for (i in 0 until arr.length()) {
            val item = arr.getJSONObject(i)
            val title = decodeHtmlEntities(stripHtmlTags(item.optString("name", "")))
            val infoHash = item.optString("infohash", "").trim().lowercase()
            if (title.isEmpty() || infoHash.length != 40) continue

            val sizeBytes = item.optLong("size_bytes", 0L)
            val seeds = sanitizeSwarmCount(item.opt("seeders"))
            val leechers = sanitizeSwarmCount(item.opt("leechers"))
            val createdUnix = item.optLong("created_unix", 0L)
            val age = if (createdUnix > 1_000_000_000L) Formatters.formatRelativeAgeFromMs(createdUnix * 1000L) else ""

            results.add(
                SearchResultItem(
                    id = infoHash,
                    title = title,
                    sizeBytes = sizeBytes,
                    sizeFormatted = Formatters.formatBytes(sizeBytes),
                    seeds = seeds,
                    leechers = leechers,
                    provider = "Torrents.csv",
                    infoHash = infoHash,
                    magnet = buildMagnetUri(infoHash, title),
                    category = "Video",
                    age = age
                )
            )
        }
        return results
    }

    fun searchTorrentsCsv(query: String): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val raw = fetchUrlWithDoHFallback("https://torrents-csv.com/service/search?q=$encoded", mapOf("Accept" to "application/json"))
        return parseTorrentsCsvJson(raw)
    }

    private suspend fun searchTorrentsCsvFast(query: String): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val raw = fetchUrlFast("https://torrents-csv.com/service/search?q=$encoded", mapOf("Accept" to "application/json"))
        return parseTorrentsCsvJson(raw)
    }

    // 4. Nyaa (Anime & Media RSS Feed)
    internal fun parseNyaaXml(xml: String, maxItems: Int = Int.MAX_VALUE): List<SearchResultItem> {
        val results = mutableListOf<SearchResultItem>()

        for (match in NYAA_ITEM_REGEX.findAll(xml)) {
            if (results.size >= maxItems) break
            val item = match.groupValues[1]

            val titleMatch = NYAA_TITLE_REGEX.find(item)
            val rawTitle = titleMatch?.groupValues?.get(1)?.replace(NYAA_CDATA_REGEX, "$1") ?: ""
            val title = decodeHtmlEntities(stripHtmlTags(rawTitle))
            if (title.isBlank()) continue

            val infoHash = NYAA_HASH_REGEX.find(item)?.groupValues?.get(1)?.lowercase() ?: ""
            if (infoHash.isEmpty()) continue

            val seeds = sanitizeSwarmCount(NYAA_SEED_REGEX.find(item)?.groupValues?.get(1))
            val leechers = sanitizeSwarmCount(NYAA_LEECH_REGEX.find(item)?.groupValues?.get(1))
            val sizeFormatted = NYAA_SIZE_REGEX.find(item)?.groupValues?.get(1)?.trim() ?: ""
            val sizeBytes = parseFormattedSize(sizeFormatted)

            results.add(
                SearchResultItem(
                    id = infoHash,
                    title = title,
                    sizeBytes = sizeBytes,
                    sizeFormatted = if (sizeFormatted.isNotEmpty()) sizeFormatted else Formatters.formatBytes(sizeBytes),
                    seeds = seeds,
                    leechers = leechers,
                    provider = "Nyaa",
                    infoHash = infoHash,
                    magnet = buildMagnetUri(infoHash, title),
                    category = "Video"
                )
            )
        }
        return results
    }

    fun searchNyaa(query: String): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val xml = fetchUrlWithDoHFallback("https://nyaa.si/?page=rss&q=$encoded", mapOf("Accept" to "application/rss+xml, text/xml"))
        return parseNyaaXml(xml)
    }

    private suspend fun searchNyaaFast(query: String): List<SearchResultItem> {
        val encoded = URLEncoder.encode(query.trim(), "UTF-8")
        val xml = fetchUrlFast("https://nyaa.si/?page=rss&q=$encoded", mapOf("Accept" to "application/rss+xml, text/xml"))
        return parseNyaaXml(xml)
    }

    // 5. Knaben (Aggregated Public Indexer JSON API)
    internal fun parseIsoDateMs(raw: String?): Long? {
        if (raw.isNullOrBlank()) return null
        val trimmed = raw.trim()
        val formats = arrayOf(
            "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
            "yyyy-MM-dd'T'HH:mm:ss'Z'",
            "yyyy-MM-dd'T'HH:mm:ssXXX",
            "yyyy-MM-dd HH:mm:ss"
        )
        for (pattern in formats) {
            try {
                val sdf = SimpleDateFormat(pattern, Locale.US).apply {
                    timeZone = TimeZone.getTimeZone("UTC")
                }
                val parsed = sdf.parse(trimmed)
                if (parsed != null) return parsed.time
            } catch (_: Throwable) {
            }
        }
        return null
    }

    internal fun parseKnabenHits(rawJson: String, categoryFilter: Regex? = null): List<SearchResultItem> {
        val root = JSONObject(rawJson)
        val hits = root.optJSONArray("hits") ?: return emptyList()
        val results = ArrayList<SearchResultItem>(hits.length())

        for (i in 0 until hits.length()) {
            val hit = hits.optJSONObject(i) ?: continue
            val title = decodeHtmlEntities(stripHtmlTags(hit.optString("title", ""))).trim()
            if (title.isEmpty()) continue
            val categoryStr = hit.optString("category", "")
            if (categoryFilter != null && !categoryFilter.containsMatchIn(categoryStr)) continue

            val trackerKey = hit.optString("trackerId", "").trim().lowercase(Locale.US)
            val provider = KNABEN_TRACKER_LABELS[trackerKey]
                ?: hit.optString("tracker", "Knaben").trim().ifEmpty { "Knaben" }

            val seeds = maxOf(
                sanitizeSwarmCount(hit.opt("liveSeeders")),
                sanitizeSwarmCount(hit.opt("seeders"))
            )
            val peers = maxOf(
                sanitizeSwarmCount(hit.opt("livePeers")),
                sanitizeSwarmCount(hit.opt("peers"))
            )
            val sizeBytes = hit.optLong("bytes", 0L).coerceAtLeast(0L)
            val rawHash = hit.optString("hash", "").trim().lowercase(Locale.US)
            val magnetCandidate = hit.optString("magnetUrl", hit.optString("link", "")).trim()
            val resolvedHash = extractInfoHash(rawHash).ifEmpty { extractInfoHash(magnetCandidate) }
            val magnet = when {
                magnetCandidate.startsWith("magnet:?xt=urn:btih:", ignoreCase = true) -> magnetCandidate
                resolvedHash.length == 40 -> buildMagnetUri(resolvedHash, title)
                else -> ""
            }
            if (magnet.isEmpty() && resolvedHash.isEmpty()) continue

            val parsedMs = parseIsoDateMs(hit.optString("date", ""))
            val age = if (parsedMs != null) Formatters.formatRelativeAgeFromMs(parsedMs) else ""
            val detailUrl = hit.optString("details", "").trim()
            val id = resolvedHash.ifEmpty { hit.optString("id", title) }

            results.add(
                SearchResultItem(
                    id = id,
                    title = title,
                    sizeBytes = sizeBytes,
                    sizeFormatted = Formatters.formatBytes(sizeBytes),
                    seeds = seeds,
                    leechers = peers,
                    provider = provider,
                    infoHash = resolvedHash,
                    magnet = magnet,
                    category = "Video",
                    age = age,
                    detailUrl = detailUrl
                )
            )
        }
        return results
    }

    internal suspend fun queryKnabenRaw(bodyJson: String): String {
        return postJsonFast("https://api.knaben.org/v1", bodyJson)
    }

    private suspend fun searchKnabenFast(query: String, size: Int = 100): List<SearchResultItem> {
        val body = JSONObject().apply {
            put("search_field", "title")
            put("query", query.trim())
            put("order_by", "seeders")
            put("order_direction", "desc")
            put("from", 0)
            put("size", size.coerceIn(1, 150))
            put("hide_unsafe", false)
            put("hide_xxx", false)
        }.toString()
        return parseKnabenHits(queryKnabenRaw(body))
    }

    suspend fun resolveMagnet(item: SearchResultItem): String {
        if (item.magnet.startsWith("magnet:?xt=urn:btih:", ignoreCase = true)) {
            return item.magnet
        }
        if (item.infoHash.length == 40) {
            return buildMagnetUri(item.infoHash, item.title)
        }
        val detail = item.detailUrl.trim()
        val exttoPathRegex = Regex("""^https://extto\.org(/post-detail/[a-zA-Z0-9_-]+(?:/[a-zA-Z0-9._-]+)?/?)$""")
        val match = exttoPathRegex.matchEntire(detail)
        if (match != null) {
            val safeUrl = "https://extto.org${match.groupValues[1]}"
            val html = fetchUrlFast(safeUrl, mapOf("Accept" to "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"))
            val magnetMatch = Regex("""href="(magnet:\?[^"]+)"""", RegexOption.IGNORE_CASE).find(html)
            if (magnetMatch != null) {
                return decodeHtmlEntities(magnetMatch.groupValues[1]).trim()
            }
            val hashMatch = Regex("""\b([a-fA-F0-9]{40})\b""").find(html)
            if (hashMatch != null) {
                return buildMagnetUri(hashMatch.groupValues[1].lowercase(Locale.US), item.title)
            }
        }
        return ""
    }

    private class CanonicalSearchEntry(
        var item: SearchResultItem,
        val providers: LinkedHashSet<String>,
        val aliasTitles: MutableList<String>
    )

    internal fun deduplicateAndRank(
        rawResults: List<SearchResultItem>,
        lowerQuery: String,
        queryTokens: List<String>,
        liveStatsMap: Map<String, LiveSwarmStats> = emptyMap(),
        dropDeadAndFake: Boolean = true
    ): List<SearchResultItem> {
        val seenByHash = HashMap<String, CanonicalSearchEntry>(rawResults.size)
        val seenByTitle = HashMap<String, CanonicalSearchEntry>(rawResults.size)
        val canonicalList = ArrayList<CanonicalSearchEntry>(rawResults.size)

        for (rawItem in rawResults) {
            val title = rawItem.title.trim()
            val lowerTitle = title.lowercase()

            // Filter out placeholders, broken scrapes, and non-matching fragments
            if (title.length < 3 || lowerTitle == "no results returned" || lowerTitle == "no results found") continue
            if (title.startsWith("(") && title.endsWith(")")) continue
            if (queryTokens.isNotEmpty() && !queryTokens.any { lowerTitle.contains(it) }) continue

            val infoHash = rawItem.infoHash.lowercase()
            val cleanedMagnet = if (rawItem.magnet.isNotBlank()) {
                sanitizeMagnetUri(rawItem.magnet, infoHash, title)
            } else if (infoHash.length == 40) {
                buildMagnetUri(infoHash, title)
            } else {
                ""
            }
            val item = rawItem.copy(title = title, infoHash = infoHash, magnet = cleanedMagnet)
            val normTitle = normalizeTitleForDedup(title)
            val sizeMb = item.sizeBytes / (1024L * 1024L)
            val titleKey = if (normTitle.isNotEmpty()) "$normTitle|$sizeMb" else ""

            val existing = (if (infoHash.isNotEmpty()) seenByHash[infoHash] else null)
                ?: (if (titleKey.isNotEmpty()) seenByTitle[titleKey] else null)

            if (existing != null) {
                if (item.provider.isNotBlank()) existing.providers.add(item.provider)
                if (!existing.aliasTitles.contains(title)) existing.aliasTitles.add(title)
                if (item.seeds > existing.item.seeds) {
                    existing.item = item.copy(
                        magnet = item.magnet.ifEmpty { existing.item.magnet },
                        infoHash = item.infoHash.ifEmpty { existing.item.infoHash },
                        age = item.age.ifEmpty { existing.item.age },
                        imdbId = item.imdbId.ifEmpty { existing.item.imdbId },
                        detailUrl = item.detailUrl.ifEmpty { existing.item.detailUrl }
                    )
                } else {
                    existing.item = existing.item.copy(
                        magnet = existing.item.magnet.ifEmpty { item.magnet },
                        infoHash = existing.item.infoHash.ifEmpty { item.infoHash },
                        age = existing.item.age.ifEmpty { item.age },
                        imdbId = existing.item.imdbId.ifEmpty { item.imdbId },
                        detailUrl = existing.item.detailUrl.ifEmpty { item.detailUrl }
                    )
                }
                if (infoHash.isNotEmpty()) seenByHash[infoHash] = existing
                if (titleKey.isNotEmpty()) seenByTitle[titleKey] = existing
                continue
            }

            val providers = LinkedHashSet<String>()
            if (item.provider.isNotBlank()) providers.add(item.provider)
            val entry = CanonicalSearchEntry(
                item = item,
                providers = providers,
                aliasTitles = mutableListOf(title)
            )
            canonicalList.add(entry)
            if (infoHash.isNotEmpty()) seenByHash[infoHash] = entry
            if (titleKey.isNotEmpty()) seenByTitle[titleKey] = entry
        }

        val classified = ArrayList<SearchResultItem>(canonicalList.size)
        for (entry in canonicalList) {
            val withProviders = entry.item.copy(providers = entry.providers.toList())
            val live = if (withProviders.infoHash.length == 40) liveStatsMap[withProviders.infoHash] else null
            val healthItem = classifySearchResultHealth(
                item = withProviders,
                liveStats = live,
                query = lowerQuery,
                aliasTitles = entry.aliasTitles
            )
            if (dropDeadAndFake && (healthItem.risk == "malware" || healthItem.health == "malware" || healthItem.health == "dead")) {
                continue
            }
            classified.add(healthItem)
        }

        // Precompute scores once in O(N) instead of recomputing inside O(N log N) comparator
        val scored = ArrayList<ScoredSearchItem>(classified.size)
        for (item in classified) {
            scored.add(ScoredSearchItem(item, scoreSearchResultTokens(item, lowerQuery, queryTokens)))
        }

        scored.sortWith { a, b ->
            val diff = b.score.compareTo(a.score)
            if (diff != 0) diff else b.item.seeds.compareTo(a.item.seeds)
        }

        return scored.map { it.item }
    }

    private fun saveToQueryCache(cacheKey: String, results: List<SearchResultItem>) {
        if (results.isEmpty()) return
        val now = System.currentTimeMillis()
        if (queryCache.size >= QUERY_CACHE_MAX_SIZE) {
            val expiredKeys = queryCache.entries
                .filter { now - it.value.timestampMs >= QUERY_CACHE_TTL_MS }
                .map { it.key }
            for (k in expiredKeys) {
                queryCache.remove(k)
            }
            if (queryCache.size >= QUERY_CACHE_MAX_SIZE) {
                val oldestKey = queryCache.entries.minByOrNull { it.value.timestampMs }?.key
                if (oldestKey != null) queryCache.remove(oldestKey)
            }
        }
        queryCache[cacheKey] = CachedQueryEntry(now, results)
    }

    suspend fun searchStreaming(
        query: String,
        onPartialResults: suspend (List<SearchResultItem>) -> Unit
    ): List<SearchResultItem> {
        val clean = query.trim()
        if (clean.isEmpty()) return emptyList()

        val lowerQuery = clean.lowercase()
        val cached = queryCache[lowerQuery]
        val now = System.currentTimeMillis()
        if (cached != null && (now - cached.timestampMs) < QUERY_CACHE_TTL_MS && cached.results.isNotEmpty()) {
            onPartialResults(cached.results)
            return cached.results
        }

        val callerContext = currentCoroutineContext()
        val queryTokens = lowerQuery.split(NON_ALNUM_REGEX).filter { it.length >= 2 }

        return withContext(Dispatchers.IO) {
            val rawResults = mutableListOf<SearchResultItem>()
            var rankedResults: List<SearchResultItem> = emptyList()
            val successfulProviders = AtomicInteger(0)

            val batchChannel = Channel<List<SearchResultItem>>(Channel.UNLIMITED)
            val remainingProviders = AtomicInteger(5)
            val providerJobs = ArrayList<Job>(5)

            fun markProviderFinished() {
                if (remainingProviders.decrementAndGet() == 0) {
                    batchChannel.close()
                }
            }

            // 1. ThePirateBay (fast JSON API; only issue wildcard fallback when exact < 10)
            providerJobs.add(networkRaceScope.launch {
                try {
                    val primary = runCatching {
                        val list = searchThePirateBayFast(clean)
                        successfulProviders.incrementAndGet()
                        list
                    }.getOrDefault(emptyList())

                    if (isActive && primary.isNotEmpty()) {
                        batchChannel.trySend(primary)
                    }
                    if (isActive && primary.size < 10) {
                        val variants = buildSearchQueries(clean)
                        if (variants.size > 1) {
                            val extra = runCatching { searchThePirateBayFast(variants[1]) }.getOrDefault(emptyList())
                            if (isActive && extra.isNotEmpty()) {
                                batchChannel.trySend(extra)
                            }
                        }
                    }
                } finally {
                    markProviderFinished()
                }
            })

            // 2. Torrents.csv (compact JSON API)
            providerJobs.add(networkRaceScope.launch {
                try {
                    val list = runCatching {
                        val res = searchTorrentsCsvFast(clean)
                        successfulProviders.incrementAndGet()
                        res
                    }.getOrDefault(emptyList())
                    if (isActive && list.isNotEmpty()) {
                        batchChannel.trySend(list)
                    }
                } finally {
                    markProviderFinished()
                }
            })

            // 3. Nyaa (lightweight RSS XML)
            providerJobs.add(networkRaceScope.launch {
                try {
                    val list = runCatching {
                        val res = searchNyaaFast(clean)
                        successfulProviders.incrementAndGet()
                        res
                    }.getOrDefault(emptyList())
                    if (isActive && list.isNotEmpty()) {
                        batchChannel.trySend(list)
                    }
                } finally {
                    markProviderFinished()
                }
            })

            // 4. BitSearch (Page 1 only to avoid downloading 350 KB HTML on cellular)
            providerJobs.add(networkRaceScope.launch {
                try {
                    val list = runCatching {
                        val res = searchBitSearchFast(clean, page = 1)
                        successfulProviders.incrementAndGet()
                        res
                    }.getOrDefault(emptyList())
                    if (isActive && list.isNotEmpty()) {
                        batchChannel.trySend(list)
                    }
                } finally {
                    markProviderFinished()
                }
            })

            // 5. Knaben (Aggregated public tracker JSON API)
            providerJobs.add(networkRaceScope.launch {
                try {
                    val list = runCatching {
                        val res = searchKnabenFast(clean)
                        successfulProviders.incrementAndGet()
                        res
                    }.getOrDefault(emptyList())
                    if (isActive && list.isNotEmpty()) {
                        batchChannel.trySend(list)
                    }
                } finally {
                    markProviderFinished()
                }
            })

            try {
                withTimeoutOrNull(3500L) {
                    for (firstBatch in batchChannel) {
                        rawResults.addAll(firstBatch)
                        while (true) {
                            val extraBatch = batchChannel.tryReceive().getOrNull() ?: break
                            rawResults.addAll(extraBatch)
                        }
                        rankedResults = deduplicateAndRank(rawResults, lowerQuery, queryTokens)
                        if (rankedResults.isNotEmpty()) {
                            withContext(callerContext) {
                                onPartialResults(rankedResults)
                            }
                        }
                    }
                }
            } finally {
                providerJobs.forEach { it.cancel() }
                batchChannel.close()
            }

            if (rankedResults.isEmpty() && successfulProviders.get() == 0) {
                throw IOException("Could not reach search indexers. Check your internet connection.")
            }

            // Live BEP-15 UDP tracker verification for top 50 candidates to drop dead swarms & update counts
            if (rankedResults.isNotEmpty()) {
                val candidateHashes = TrackerScrapeClient.normalizeHexHashes(
                    rankedResults.map { it.infoHash },
                    maxCount = 50
                )
                if (candidateHashes.isNotEmpty()) {
                    val liveMap = runCatching {
                        TrackerScrapeClient.scrapeInfoHashesBatch(candidateHashes, timeoutMs = 1100L)
                    }.getOrDefault(emptyMap())
                    if (liveMap.isNotEmpty()) {
                        rankedResults = deduplicateAndRank(
                            rawResults = rawResults,
                            lowerQuery = lowerQuery,
                            queryTokens = queryTokens,
                            liveStatsMap = liveMap,
                            dropDeadAndFake = true
                        )
                        withContext(callerContext) {
                            onPartialResults(rankedResults)
                        }
                    }
                }
            }

            saveToQueryCache(lowerQuery, rankedResults)
            rankedResults
        }
    }

    suspend fun search(query: String): List<SearchResultItem> = searchStreaming(query) {}
}
