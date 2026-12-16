package com.svorrent.app

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material.icons.outlined.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File
import kotlin.math.max

// Svorrent Exact Palette
private val BgDark = Color(0xFF121314)
private val SurfaceDark = Color(0xFF17181A)
private val Surface2Dark = Color(0xFF1E2023)
private val BorderDark = Color(0xFF26282C)
private val BorderStrong = Color(0xFF34373D)
private val TextPrimary = Color(0xFFEDEDEB)
private val TextSecondary = Color(0xFFA3A4A8)
private val TextMuted = Color(0xFF6E7076)
private val AccentBlue = Color(0xFF5B8DEE)
private val OkGreen = Color(0xFF57AB72)
private val WarnAmber = Color(0xFFC9A24A)
private val DangerRed = Color(0xFFD9625A)

class MainActivity : ComponentActivity() {
    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        runCatching {
            window.statusBarColor = android.graphics.Color.parseColor("#121314")
            window.navigationBarColor = android.graphics.Color.parseColor("#121314")
            val controller = WindowCompat.getInsetsController(window, window.decorView)
            controller.isAppearanceLightStatusBars = false
            controller.isAppearanceLightNavigationBars = false
        }

        SvorrentEngine.init(applicationContext)
        MeshManager.init(applicationContext)
        SvorrentEngineService.ensureRunning(applicationContext)
        requestNecessaryPermissions()
        handleIncomingMagnetIntent(intent)

        setContent {
            MaterialTheme(
                colorScheme = darkColorScheme(
                    background = BgDark,
                    surface = SurfaceDark,
                    primary = AccentBlue,
                    onBackground = TextPrimary,
                    onSurface = TextPrimary
                )
            ) {
                SvorrentApp()
            }
        }
    }

    override fun onStart() {
        super.onStart()
        SvorrentEngineService.isAppInForeground = true
    }

    override fun onResume() {
        super.onResume()
        lifecycleScope.launch {
            AutoUpdater.checkForUpdatesIfStale()
        }
        lifecycleScope.launch {
            SearchRepository.prewarmIndexers()
        }
    }

    override fun onStop() {
        SvorrentEngineService.isAppInForeground = false
        SvorrentEngineService.stopIfIdle(applicationContext)
        super.onStop()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingMagnetIntent(intent)
    }

    private fun handleIncomingMagnetIntent(intent: Intent?) {
        val data = intent?.dataString ?: return
        if (data.startsWith("magnet:?", ignoreCase = true)) {
            SvorrentEngine.addMagnet(data).onSuccess {
                Toast.makeText(this, "Added magnet to Downloads", Toast.LENGTH_SHORT).show()
            }
        } else if (data.startsWith("svorrent://pair?", ignoreCase = true)) {
            lifecycleScope.launch {
                runCatching { MeshManager.pairWithCode(data) }
                    .onSuccess { peer ->
                        Toast.makeText(this@MainActivity, "Linked ${peer.deviceName}", Toast.LENGTH_LONG).show()
                    }
                    .onFailure { err ->
                        Toast.makeText(this@MainActivity, err.message ?: "Pairing failed", Toast.LENGTH_LONG).show()
                    }
            }
        }
    }

    private fun requestNecessaryPermissions() {
        val perms = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.Q) {
            perms.add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            perms.add(Manifest.permission.READ_EXTERNAL_STORAGE)
        }
        if (perms.isNotEmpty()) {
            runCatching { permissionLauncher.launch(perms.toTypedArray()) }
        }
    }
}

@Composable
fun SigmaBrandLogo(size: Dp = 20.dp) {
    Canvas(
        modifier = Modifier
            .size(size)
            .clip(RoundedCornerShape(4.5.dp))
    ) {
        drawRect(
            brush = Brush.linearGradient(
                colors = listOf(Color(0xFF38BDF8), Color(0xFF0284C7)),
                start = Offset.Zero,
                end = Offset(this.size.width, this.size.height)
            )
        )
        val w = this.size.width
        val h = this.size.height
        val path = Path().apply {
            moveTo(w * 0.734f, h * 0.265f)
            lineTo(w * 0.297f, h * 0.265f)
            lineTo(w * 0.562f, h * 0.500f)
            lineTo(w * 0.297f, h * 0.734f)
            lineTo(w * 0.734f, h * 0.734f)
        }
        drawPath(
            path = path,
            color = Color(0xFF0B1220),
            style = Stroke(
                width = w * 0.105f,
                cap = StrokeCap.Round,
                join = StrokeJoin.Round
            )
        )
    }
}

/**
 * Compact 28dp × 16dp visual toggle switch with sliding circular thumb.
 * Gives unmistakable interactive toggle affordance without overflowing mobile rows.
 */
@Composable
fun MiniToggleSwitch(
    checked: Boolean,
    activeColor: Color = OkGreen,
    enabled: Boolean = true
) {
    val trackColor = when {
        !enabled -> Surface2Dark
        checked -> activeColor
        else -> BorderStrong
    }
    val thumbColor = when {
        !enabled -> TextMuted
        checked -> BgDark
        else -> TextSecondary
    }

    Box(
        modifier = Modifier
            .width(28.dp)
            .height(16.dp)
            .clip(RoundedCornerShape(8.dp))
            .background(trackColor)
            .padding(2.dp),
        contentAlignment = if (checked) Alignment.CenterEnd else Alignment.CenterStart
    ) {
        Box(
            modifier = Modifier
                .size(12.dp)
                .clip(CircleShape)
                .background(thumbColor)
        )
    }
}

@Composable
fun MiniSparkline(
    data: List<Long>,
    color: Color,
    width: Dp = 64.dp,
    height: Dp = 18.dp,
    modifier: Modifier = Modifier.size(width, height)
) {
    Canvas(modifier = modifier) {
        if (data.size < 2 || size.width <= 0f || size.height <= 0f) return@Canvas
        val maxVal = (data.maxOrNull() ?: 1024L).coerceAtLeast(1024L).toFloat()
        val hasSignal = data.any { it > 0L }
        val path = Path()
        val w = size.width
        val h = size.height
        data.forEachIndexed { idx, value ->
            val x = (idx.toFloat() / (data.size - 1).toFloat()) * w
            val y = h - (value.coerceAtMost(maxVal.toLong()).toFloat() / maxVal) * (h - 6f) - 3f
            if (idx == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(
            path = path,
            color = color.copy(alpha = if (hasSignal) 1f else 0.45f),
            style = Stroke(width = 3.2f, cap = StrokeCap.Round, join = StrokeJoin.Round)
        )
    }
}

@Composable
fun SvorrentApp() {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val torrents by SvorrentEngine.torrents.collectAsState()
    val netSnapshot by SvorrentEngine.networkSnapshot.collectAsState()
    val autoStopSeeding by SvorrentEngine.autoStopSeeding.collectAsState()
    val updateState by AutoUpdater.state.collectAsState()
    val meshUiState by MeshManager.uiState.collectAsState()

    LaunchedEffect(Unit) {
        MeshManager.remotePlayEvents.collect { evt ->
            launchVideoStreamUrl(context, evt.streamUrl, evt.title, evt.subtitlePath, evt.startTimeSec)
        }
    }

    var currentTab by remember { mutableStateOf("search") }
    var externalSearchQuery by remember { mutableStateOf<String?>(null) }
    var externalSearchCard by remember { mutableStateOf<SpotlightCardItem?>(null) }
    var externalSearchNonce by remember { mutableStateOf(0) }
    var swarmTarget by remember { mutableStateOf<TorrentItem?>(null) }
    var detailsTarget by remember { mutableStateOf<TorrentItem?>(null) }
    var showUpdateModal by remember { mutableStateOf(false) }

    LaunchedEffect(Unit) {
        launch { SearchRepository.prewarmIndexers() }
        launch {
            delay(350L)
            DiscoverRepository.warmCacheInBackground()
        }
        launch {
            SvorrentEngine.reconcileMessages.collect { msg ->
                Toast.makeText(context, msg, Toast.LENGTH_LONG).show()
            }
        }
        val st = AutoUpdater.checkForUpdatesIfStale()
        if (st.status == "idle") {
            delay(6000L)
            AutoUpdater.checkForUpdatesIfStale()
        }
    }

    // Harmonize top-bar speeds with network snapshot so upload & download always match Networks tab
    val torrentDownSum = torrents.filter { !it.done && !it.paused }.sumOf { it.downloadSpeed }
    val torrentUpSum = torrents.filter { !it.paused }.sumOf { it.uploadSpeed }
    val totalDown = max(netSnapshot.totalDownSpeed, torrentDownSum)
    val totalUp = max(netSnapshot.totalUpSpeed, torrentUpSum)

    Scaffold(
        modifier = Modifier
            .fillMaxSize()
            .background(BgDark)
            .navigationBarsPadding(),
        containerColor = BgDark,
        topBar = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(BgDark)
                    .statusBarsPadding()
            ) {
                // Row 1: Brand + Live Speeds + Update Pill
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(46.dp)
                        .padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.clickable { currentTab = "homepage" }
                    ) {
                        SigmaBrandLogo(size = 20.dp)
                        Text(
                            text = "svorrent",
                            color = TextPrimary,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            letterSpacing = (-0.2).sp
                        )
                    }

                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            text = "↓ ${Formatters.formatSpeed(totalDown)}",
                            color = if (totalDown > 0) OkGreen else TextSecondary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            softWrap = false
                        )
                        Text(
                            text = "↑ ${Formatters.formatSpeed(totalUp)}",
                            color = if (totalUp > 0) AccentBlue else TextSecondary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            softWrap = false
                        )

                        val isUpdateAvailable = updateState.status in listOf("available", "downloading", "ready")
                        if (isUpdateAvailable) {
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(4.dp))
                                    .border(1.dp, AccentBlue, RoundedCornerShape(4.dp))
                                    .background(AccentBlue.copy(alpha = 0.15f))
                                    .clickable { showUpdateModal = true }
                                    .padding(horizontal = 7.dp, vertical = 3.dp)
                            ) {
                                Text(
                                    text = when (updateState.status) {
                                        "downloading" -> "Downloading… ${updateState.downloadProgress}%"
                                        "ready" -> "Ready to Install"
                                        else -> "↑ Update"
                                    },
                                    color = AccentBlue,
                                    fontSize = 10.5.sp,
                                    fontFamily = FontFamily.Monospace,
                                    maxLines = 1,
                                    softWrap = false
                                )
                            }
                        }
                    }
                }

                // Row 2: Navigation Tabs Row
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(38.dp)
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    TopNavTab(
                        label = "Homepage",
                        badgeCount = null,
                        selected = currentTab == "homepage",
                        onClick = { currentTab = "homepage" }
                    )
                    TopNavTab(
                        label = "Search",
                        badgeCount = null,
                        selected = currentTab == "search",
                        onClick = { currentTab = "search" }
                    )
                    TopNavTab(
                        label = "Downloads",
                        badgeCount = torrents.size.takeIf { it > 0 },
                        selected = currentTab == "downloads",
                        onClick = { currentTab = "downloads" }
                    )
                    TopNavTab(
                        label = "Devices",
                        badgeCount = meshUiState.peers.count { it.online }.takeIf { it > 0 },
                        selected = currentTab == "devices",
                        onClick = { currentTab = "devices" }
                    )
                    TopNavTab(
                        label = "Networks",
                        badgeCount = netSnapshot.bondedCount.takeIf { it > 1 },
                        selected = currentTab == "networks",
                        onClick = { currentTab = "networks" }
                    )
                }

                HorizontalDivider(color = BorderDark, thickness = 1.dp)
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .background(BgDark)
        ) {
            when (currentTab) {
                "homepage" -> HomepageScreen(
                    onNavigateToSearch = { searchQuery, card ->
                        externalSearchQuery = searchQuery
                        externalSearchCard = card
                        externalSearchNonce++
                        currentTab = "search"
                    },
                    onMagnetAdded = {
                        currentTab = "downloads"
                    }
                )
                "search" -> SearchScreen(
                    externalQuery = externalSearchQuery,
                    externalCard = externalSearchCard,
                    externalQueryNonce = externalSearchNonce,
                    onMagnetAdded = {
                        currentTab = "downloads"
                    }
                )
                "downloads" -> DownloadsScreen(
                    torrents = torrents,
                    autoStopSeeding = autoStopSeeding,
                    onToggleAutoStop = { SvorrentEngine.setAutoStopSeeding(it) },
                    onOpenSwarm = { swarmTarget = it },
                    onOpenDetails = { detailsTarget = it },
                    onSearchAlternatives = { altQuery ->
                        externalSearchQuery = altQuery
                        externalSearchCard = null
                        externalSearchNonce++
                        currentTab = "search"
                    },
                    onPlayVideo = { torrent ->
                        val path = torrent.primaryVideoFile
                        if (path != null) {
                            launchVideoPlayer(context, File(path))
                        } else {
                            Toast.makeText(context, torrent.playReason, Toast.LENGTH_SHORT).show()
                        }
                    }
                )
                "devices" -> DevicesScreen(
                    onOpenStreamUrl = { url, title, subPath, startSec ->
                        launchVideoStreamUrl(context, url, title, subPath, startSec)
                    }
                )
                "networks" -> NetworksScreen(
                    snapshot = netSnapshot,
                    updateState = updateState,
                    onOpenUpdateModal = { showUpdateModal = true }
                )
            }
        }
    }

    swarmTarget?.let { target ->
        val liveTorrent = torrents.find { it.infoHash == target.infoHash } ?: target
        SwarmInspectorDialog(
            torrent = liveTorrent,
            onDismiss = { swarmTarget = null }
        )
    }

    detailsTarget?.let { target ->
        val liveTorrent = torrents.find { it.infoHash == target.infoHash } ?: target
        TorrentDetailsDialog(
            torrent = liveTorrent,
            onDismiss = { detailsTarget = null }
        )
    }

    if (showUpdateModal) {
        UpdateDialog(
            updateState = updateState,
            onCheckNow = { scope.launch { AutoUpdater.checkForUpdates() } },
            onDownloadAndInstall = { url -> scope.launch { AutoUpdater.downloadAndInstallApk(context, url) } },
            onInstallDownloaded = { AutoUpdater.installDownloadedApk(context) },
            onOpenBrowserDownload = { AutoUpdater.openPrivateReleaseApkDownload(context) },
            onDownloadLatestApk = {
                scope.launch {
                    AutoUpdater.downloadAndInstallApk(
                        context,
                        updateState.apkDownloadUrl ?: AutoUpdater.PUBLIC_LATEST_APK_URL
                    )
                }
            },
            onDismiss = { showUpdateModal = false }
        )
    }
}

@Composable
private fun TopNavTab(
    label: String,
    badgeCount: Int?,
    selected: Boolean,
    onClick: () -> Unit
) {
    Column(
        modifier = Modifier
            .fillMaxHeight()
            .clickable(onClick = onClick)
            .padding(horizontal = 8.dp),
        verticalArrangement = Arrangement.SpaceBetween,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(modifier = Modifier.height(2.dp))
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            Text(
                text = label,
                color = if (selected) TextPrimary else TextSecondary,
                fontSize = 13.sp,
                fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
                maxLines = 1,
                softWrap = false
            )
            if (badgeCount != null) {
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .background(if (selected) AccentBlue.copy(alpha = 0.2f) else Surface2Dark)
                        .padding(horizontal = 5.dp, vertical = 1.dp)
                ) {
                    Text(
                        text = badgeCount.toString(),
                        color = if (selected) AccentBlue else TextSecondary,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .height(2.dp)
                .width(52.dp)
                .background(if (selected) TextPrimary else Color.Transparent)
        )
    }
}

@Composable
fun SearchScreen(
    externalQuery: String? = null,
    externalCard: SpotlightCardItem? = null,
    externalQueryNonce: Int = 0,
    onMagnetAdded: () -> Unit
) {
    val context = LocalContext.current
    val focusManager = LocalFocusManager.current
    val scope = rememberCoroutineScope()
    val completedHashes by DownloadHistoryManager.completedHashes.collectAsState()
    val liveTorrents by SvorrentEngine.torrents.collectAsState()
    val activeDownloadHashes = remember(liveTorrents) {
        liveTorrents.filter { it.done }.map { it.infoHash }.toSet()
    }

    var query by remember { mutableStateOf("") }
    var titles by remember { mutableStateOf<List<SpotlightCardItem>>(emptyList()) }
    var titlesTerm by remember { mutableStateOf("") }
    var selectedTitle by remember { mutableStateOf<SpotlightCardItem?>(null) }
    var titlesLoading by remember { mutableStateOf(false) }
    var searchedQuery by remember { mutableStateOf("") }
    var sortBy by remember { mutableStateOf("relevance") }
    var qualityFilter by remember { mutableStateOf("all") }
    var tagFilters by remember { mutableStateOf<Set<String>>(emptySet()) }
    var sourceFilter by remember { mutableStateOf("all") }
    var hideCam by remember { mutableStateOf(false) }
    var currentPage by remember { mutableStateOf(1) }
    val pageSize = 20
    var loading by remember { mutableStateOf(false) }
    var syncingMore by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var results by remember { mutableStateOf<List<SearchResultItem>>(emptyList()) }
    var searchJob by remember { mutableStateOf<Job?>(null) }
    var activeSearchGen by remember { mutableStateOf(0) }
    val hexHashRegex = remember { Regex("^[0-9a-fA-F]{40}$") }

    fun resetFilters() {
        qualityFilter = "all"
        tagFilters = emptySet()
        sourceFilter = "all"
        hideCam = false
        currentPage = 1
    }

    fun triggerTorrentSearch(overrideTerm: String, keepTitles: Boolean = false) {
        val term = overrideTerm.trim()
        if (term.isEmpty()) return

        searchJob?.cancel()
        val gen = activeSearchGen + 1
        activeSearchGen = gen

        focusManager.clearFocus()
        if (!keepTitles) {
            titles = emptyList()
            titlesTerm = ""
        }
        titlesLoading = false
        loading = true
        syncingMore = true
        error = null
        qualityFilter = "all"
        tagFilters = emptySet()
        sourceFilter = "all"
        hideCam = false
        currentPage = 1
        results = emptyList()
        searchedQuery = ""

        searchJob = scope.launch {
            try {
                val res = SearchRepository.searchStreaming(term) { partial ->
                    if (activeSearchGen == gen) {
                        results = partial
                        searchedQuery = term
                        if (partial.isNotEmpty()) loading = false
                    }
                }
                if (activeSearchGen == gen) {
                    results = res
                    searchedQuery = term
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (activeSearchGen == gen && results.isEmpty()) {
                    error = e.message ?: "Search failed"
                }
            } finally {
                if (activeSearchGen == gen) {
                    loading = false
                    syncingMore = false
                }
            }
        }
    }

    fun triggerSearch(overrideTerm: String? = null, forceDirect: Boolean = false) {
        val term = (overrideTerm ?: query).trim()
        if (term.isEmpty()) return
        if (term.startsWith("magnet:?", ignoreCase = true) || term.matches(hexHashRegex)) {
            SvorrentEngine.addMagnet(term).onSuccess {
                Toast.makeText(context, "Added to Downloads", Toast.LENGTH_SHORT).show()
                query = ""
                onMagnetAdded()
            }.onFailure { err ->
                Toast.makeText(context, err.message ?: "Invalid magnet", Toast.LENGTH_SHORT).show()
            }
            return
        }

        selectedTitle = null
        if (forceDirect || SearchFilterHelper.isDirectTorrentQuery(term)) {
            triggerTorrentSearch(term, keepTitles = false)
            return
        }

        searchJob?.cancel()
        val gen = activeSearchGen + 1
        activeSearchGen = gen

        focusManager.clearFocus()
        titlesLoading = true
        loading = false
        syncingMore = false
        error = null
        results = emptyList()
        searchedQuery = ""
        titles = emptyList()
        titlesTerm = ""

        searchJob = scope.launch {
            val cards = try {
                DiscoverRepository.searchTitles(term, limit = 12)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Throwable) {
                emptyList()
            }
            if (activeSearchGen != gen) return@launch
            titlesLoading = false
            if (cards.isNotEmpty()) {
                titles = cards
                titlesTerm = term
            } else {
                triggerTorrentSearch(term, keepTitles = false)
            }
        }
    }

    fun selectTitle(card: SpotlightCardItem) {
        selectedTitle = card
        triggerTorrentSearch(card.searchQuery.ifBlank { card.title }, keepTitles = true)
    }

    fun backToTitles() {
        searchJob?.cancel()
        activeSearchGen++
        selectedTitle = null
        results = emptyList()
        searchedQuery = ""
        loading = false
        syncingMore = false
        error = null
    }

    LaunchedEffect(externalQueryNonce) {
        if (externalQueryNonce > 0 && !externalQuery.isNullOrBlank()) {
            query = externalQuery
            selectedTitle = externalCard
            triggerTorrentSearch(externalQuery, keepTitles = false)
        }
    }

    val sources = remember(results) {
        val set = LinkedHashSet<String>()
        for (r in results) {
            if (r.provider.isNotBlank()) set.add(r.provider)
            for (p in r.providers) if (p.isNotBlank()) set.add(p)
        }
        set.toList()
    }
    val filterCounts = remember(results, sourceFilter, qualityFilter, tagFilters, hideCam) {
        SearchFilterHelper.getFilterCounts(
            results = results,
            source = sourceFilter,
            quality = qualityFilter,
            tags = tagFilters,
            hideCam = hideCam
        )
    }
    val filteredResults = remember(results, sourceFilter, qualityFilter, tagFilters, hideCam) {
        SearchFilterHelper.filterResults(
            results = results,
            source = sourceFilter,
            quality = qualityFilter,
            tags = tagFilters,
            hideCam = hideCam
        )
    }
    val showHideCamPill = filterCounts.camCount > 0 && (results.size > filterCounts.camCount || hideCam)
    val hasActiveFilters = qualityFilter != "all" || tagFilters.isNotEmpty() || sourceFilter != "all" || hideCam

    val sortedResults = remember(filteredResults, sortBy) {
        when (sortBy) {
            "size" -> filteredResults.sortedByDescending { it.sizeBytes }
            "seeds" -> filteredResults.sortedByDescending { it.seeds }
            else -> filteredResults
        }
    }

    val totalPages = maxOf(1, kotlin.math.ceil(sortedResults.size / pageSize.toDouble()).toInt())
    val pagedResults = remember(sortedResults, currentPage) {
        val start = (currentPage - 1) * pageSize
        sortedResults.drop(start).take(pageSize)
    }
    val showingTitles = selectedTitle == null && searchedQuery.isEmpty() && !loading && !titlesLoading && titles.isNotEmpty()
    val isBusy = loading || titlesLoading

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 14.dp, vertical = 12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .height(42.dp)
                    .border(1.dp, BorderStrong, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
                    .padding(horizontal = 11.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = Icons.Outlined.Search,
                    contentDescription = null,
                    tint = TextMuted,
                    modifier = Modifier.size(17.dp)
                )
                Spacer(modifier = Modifier.width(8.dp))
                Box(
                    modifier = Modifier.weight(1f),
                    contentAlignment = Alignment.CenterStart
                ) {
                    if (query.isEmpty()) {
                        Text(
                            text = "Search movies, shows, or torrents…",
                            color = TextMuted,
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                    BasicTextField(
                        value = query,
                        onValueChange = { query = it },
                        singleLine = true,
                        textStyle = TextStyle(
                            color = TextPrimary,
                            fontSize = 13.5.sp
                        ),
                        cursorBrush = SolidColor(AccentBlue),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(onSearch = { triggerSearch() }),
                        modifier = Modifier.fillMaxWidth()
                    )
                }
                if (query.isNotEmpty()) {
                    Icon(
                        imageVector = Icons.Default.Close,
                        contentDescription = "Clear",
                        tint = TextMuted,
                        modifier = Modifier
                            .size(18.dp)
                            .clickable {
                                searchJob?.cancel()
                                activeSearchGen++
                                query = ""
                                titles = emptyList()
                                titlesTerm = ""
                                selectedTitle = null
                                results = emptyList()
                                searchedQuery = ""
                                loading = false
                                titlesLoading = false
                                syncingMore = false
                                error = null
                            }
                    )
                }
            }

            Button(
                onClick = { triggerSearch() },
                enabled = !isBusy && query.isNotBlank(),
                shape = RoundedCornerShape(6.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = TextPrimary,
                    contentColor = BgDark,
                    disabledContainerColor = Surface2Dark,
                    disabledContentColor = TextMuted
                ),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                modifier = Modifier.height(42.dp)
            ) {
                Text(
                    text = if (isBusy) "…" else "Search",
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false
                )
            }
        }

        selectedTitle?.let { card ->
            Spacer(modifier = Modifier.height(10.dp))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (card.poster.isNotEmpty()) {
                    RemotePosterImage(
                        url = card.poster,
                        title = card.title,
                        modifier = Modifier
                            .width(34.dp)
                            .height(50.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .border(1.dp, BorderDark, RoundedCornerShape(4.dp))
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = card.title,
                        color = TextPrimary,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    val meta = listOfNotNull(
                        card.year.takeIf { it.isNotEmpty() },
                        card.kind.ifEmpty { card.genre }.takeIf { it.isNotEmpty() },
                        card.cast.takeIf { it.isNotEmpty() }
                    ).joinToString(" · ")
                    if (meta.isNotEmpty()) {
                        Text(
                            text = meta,
                            color = TextMuted,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                if (titles.isNotEmpty()) {
                    CompactActionBtn(
                        label = "All titles",
                        onClick = { backToTitles() }
                    )
                }
            }
        }

        if (showingTitles) {
            Spacer(modifier = Modifier.height(10.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = "${titles.size} title${if (titles.size == 1) "" else "s"} · Tap to view torrents",
                    color = TextSecondary,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 8.dp)
                )
                CompactActionBtn(
                    label = "All torrents",
                    onClick = { triggerTorrentSearch(titlesTerm, keepTitles = true) }
                )
            }
            Spacer(modifier = Modifier.height(10.dp))

            val chunked = remember(titles) { titles.chunked(3) }
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                contentPadding = PaddingValues(bottom = 14.dp)
            ) {
                itemsIndexed(chunked, key = { rowIdx, row -> "$rowIdx:${row.firstOrNull()?.id ?: ""}" }) { _, rowCards ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        for (col in 0 until 3) {
                            if (col < rowCards.size) {
                                val card = rowCards[col]
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(RoundedCornerShape(6.dp))
                                        .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                                        .background(SurfaceDark)
                                        .clickable { selectTitle(card) }
                                ) {
                                    RemotePosterImage(
                                        url = card.poster,
                                        title = card.title,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .aspectRatio(2f / 3f)
                                            .clip(RoundedCornerShape(topStart = 6.dp, topEnd = 6.dp))
                                    )
                                    Column(
                                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 6.dp),
                                        verticalArrangement = Arrangement.spacedBy(2.dp)
                                    ) {
                                        Text(
                                            text = card.title,
                                            color = TextPrimary,
                                            fontSize = 11.5.sp,
                                            fontWeight = FontWeight.Medium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                        val sub = listOfNotNull(
                                            card.year.takeIf { it.isNotEmpty() },
                                            card.kind.ifEmpty { card.genre }.takeIf { it.isNotEmpty() }
                                        ).joinToString(" · ")
                                        if (sub.isNotEmpty()) {
                                            Text(
                                                text = sub,
                                                color = TextMuted,
                                                fontSize = 10.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                    }
                                }
                            } else {
                                Spacer(modifier = Modifier.weight(1f))
                            }
                        }
                    }
                }
            }
        } else {
            if (searchedQuery.isNotEmpty() || results.isNotEmpty()) {
            Spacer(modifier = Modifier.height(10.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                val startIdx = if (sortedResults.isEmpty()) 0 else (currentPage - 1) * pageSize + 1
                val endIdx = minOf(currentPage * pageSize, sortedResults.size)
                Text(
                    text = if (syncingMore) {
                        "$startIdx–$endIdx of ${sortedResults.size} · Syncing…"
                    } else {
                        "Showing $startIdx–$endIdx of ${sortedResults.size}"
                    },
                    color = TextSecondary,
                    fontSize = 11.5.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f)
                        .padding(end = 6.dp)
                )

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    if (selectedTitle == null && titles.isNotEmpty()) {
                        CompactActionBtn(
                            label = "Titles",
                            onClick = { backToTitles() }
                        )
                    }
                    listOf("relevance" to "Top Match", "seeds" to "Seeds", "size" to "Size").forEach { (key, label) ->
                        val active = sortBy == key
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(5.dp))
                                .border(1.dp, if (active) BorderStrong else BorderDark, RoundedCornerShape(5.dp))
                                .background(if (active) Surface2Dark else SurfaceDark)
                                .clickable {
                                    sortBy = key
                                    currentPage = 1
                                }
                                .padding(horizontal = 9.dp, vertical = 5.dp)
                        ) {
                            Text(
                                text = label,
                                color = if (active) TextPrimary else TextSecondary,
                                fontSize = 11.sp,
                                fontWeight = if (active) FontWeight.Medium else FontWeight.Normal,
                                maxLines = 1,
                                softWrap = false
                            )
                        }
                    }
                }
            }

            if (results.isNotEmpty()) {
                Spacer(modifier = Modifier.height(7.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    SearchFilterHelper.QUALITY_FILTERS.forEach { qf ->
                        val count = filterCounts.qualityCounts[qf.id] ?: 0
                        val available = qf.id == "all" || (filterCounts.availableQualities[qf.id] == true)
                        if (available || qualityFilter == qf.id) {
                            val active = qualityFilter == qf.id
                            FilterPillChip(
                                label = if (qf.id == "all") qf.label else "${qf.label} $count",
                                active = active,
                                onClick = {
                                    qualityFilter = if (active && qf.id != "all") "all" else qf.id
                                    currentPage = 1
                                }
                            )
                        }
                    }
                }

                Spacer(modifier = Modifier.height(5.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (showHideCamPill) {
                        FilterPillChip(
                            label = "No CAM / TS ${filterCounts.camCount}",
                            active = hideCam,
                            accent = true,
                            onClick = {
                                hideCam = !hideCam
                                currentPage = 1
                            }
                        )
                    }

                    SearchFilterHelper.TAG_FILTERS.forEach { tf ->
                        val count = filterCounts.tagCounts[tf.id] ?: 0
                        val active = tagFilters.contains(tf.id)
                        if (count > 0 || active) {
                            FilterPillChip(
                                label = "${tf.label} $count",
                                active = active,
                                accent = true,
                                onClick = {
                                    tagFilters = if (active) tagFilters - tf.id else tagFilters + tf.id
                                    currentPage = 1
                                }
                            )
                        }
                    }

                    if (sources.size > 1) {
                        FilterPillChip(
                            label = "All sources",
                            active = sourceFilter == "all",
                            onClick = {
                                sourceFilter = "all"
                                currentPage = 1
                            }
                        )
                        sources.forEach { src ->
                            val active = sourceFilter == src
                            FilterPillChip(
                                label = src,
                                active = active,
                                onClick = {
                                    sourceFilter = if (active) "all" else src
                                    currentPage = 1
                                }
                            )
                        }
                    }

                    if (hasActiveFilters) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(4.dp))
                                .border(1.dp, AccentBlue.copy(alpha = 0.5f), RoundedCornerShape(4.dp))
                                .background(AccentBlue.copy(alpha = 0.12f))
                                .clickable { resetFilters() }
                                .padding(horizontal = 8.dp, vertical = 4.dp)
                        ) {
                            Text(
                                text = "Reset filters",
                                color = AccentBlue,
                                fontSize = 10.5.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                softWrap = false
                            )
                        }
                    }
                }
            }
        }

        Spacer(modifier = Modifier.height(10.dp))

        if (error != null) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .border(1.dp, DangerRed.copy(alpha = 0.4f), RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
                    .padding(12.dp)
            ) {
                Text(text = error!!, color = DangerRed, fontSize = 12.5.sp)
            }
            Spacer(modifier = Modifier.height(10.dp))
        }

        if (isBusy) {
            Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(color = AccentBlue, strokeWidth = 2.dp, modifier = Modifier.size(28.dp))
            }
        } else if (searchedQuery.isNotEmpty() && sortedResults.isEmpty() && !syncingMore) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 56.dp, start = 16.dp, end = 16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text(
                    text = if (results.isNotEmpty() && hasActiveFilters) {
                        "No results match your selected filters."
                    } else {
                        "No active torrents found for \"$searchedQuery\"."
                    },
                    color = TextSecondary,
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center
                )
                if (results.isNotEmpty() && hasActiveFilters) {
                    CompactActionBtn(
                        label = "Reset filters",
                        onClick = { resetFilters() }
                    )
                } else if (selectedTitle != null && titles.isNotEmpty()) {
                    CompactActionBtn(
                        label = "Back to all titles",
                        onClick = { backToTitles() }
                    )
                }
            }
        } else if (searchedQuery.isNotEmpty()) {
            Column(
                modifier = Modifier.fillMaxSize()
            ) {
                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                        .background(SurfaceDark, RoundedCornerShape(6.dp))
                ) {
                    itemsIndexed(pagedResults, key = { idx, it -> "$idx:${it.provider}:${it.id}:${it.sizeBytes}" }) { _, item ->
                        val isDownloaded = remember(item, completedHashes, activeDownloadHashes) {
                            (item.infoHash.isNotEmpty() && activeDownloadHashes.contains(item.infoHash.lowercase())) ||
                                DownloadHistoryManager.isItemDownloaded(item)
                        }
                        val specs = remember(item.title, item.isCam, item.health) {
                            val list = ArrayList<String>(5)
                            if (item.health == "inflated") list.add("Low live seeds")
                            else if (item.health == "low") list.add("Low seeds")
                            list.addAll(SearchFilterHelper.extractReleaseSpecs(item.title, item.isCam))
                            list
                        }
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 10.dp)
                        ) {
                            Text(
                                text = item.title,
                                color = TextPrimary,
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                            if (specs.isNotEmpty()) {
                                Spacer(modifier = Modifier.height(5.dp))
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    specs.forEach { spec ->
                                        Box(
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(3.dp))
                                                .border(1.dp, BorderDark, RoundedCornerShape(3.dp))
                                                .background(Surface2Dark)
                                                .padding(horizontal = 5.dp, vertical = 1.dp)
                                        ) {
                                            Text(
                                                text = spec,
                                                color = TextSecondary,
                                                fontSize = 9.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                                maxLines = 1,
                                                softWrap = false
                                            )
                                        }
                                    }
                                }
                            }
                            Spacer(modifier = Modifier.height(6.dp))

                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(4.dp))
                                        .background(Surface2Dark)
                                        .padding(horizontal = 6.dp, vertical = 2.dp)
                                ) {
                                    Text(
                                        text = item.provider,
                                        color = TextSecondary,
                                        fontSize = 10.sp,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                                if (item.age.isNotEmpty()) {
                                    Text(
                                        text = item.age,
                                        color = TextMuted,
                                        fontSize = 10.5.sp,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                                if (isDownloaded) {
                                    Row(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(4.dp))
                                            .border(1.dp, OkGreen.copy(alpha = 0.45f), RoundedCornerShape(4.dp))
                                            .background(OkGreen.copy(alpha = 0.14f))
                                            .padding(horizontal = 6.dp, vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(3.dp)
                                    ) {
                                        Icon(
                                            imageVector = Icons.Default.Check,
                                            contentDescription = null,
                                            tint = OkGreen,
                                            modifier = Modifier.size(11.dp)
                                        )
                                        Text(
                                            text = "Downloaded",
                                            color = OkGreen,
                                            fontSize = 10.sp,
                                            fontWeight = FontWeight.Medium,
                                            maxLines = 1,
                                            softWrap = false
                                        )
                                    }
                                }
                            }
                            Spacer(modifier = Modifier.height(7.dp))

                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Row(
                                    modifier = Modifier
                                        .weight(1f)
                                        .padding(end = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                                ) {
                                    Text(
                                        text = item.sizeFormatted,
                                        color = TextSecondary,
                                        fontSize = 11.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                    Text(
                                        text = "▲ ${item.seeds}",
                                        color = when {
                                            item.seeds >= 50 -> OkGreen
                                            item.seeds >= 5 -> TextPrimary
                                            else -> TextMuted
                                        },
                                        fontSize = 11.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                    Text(
                                        text = "▼ ${item.leechers}",
                                        color = Color(0xFFE57373),
                                        fontSize = 11.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }

                                Box(
                                    modifier = Modifier
                                        .height(28.dp)
                                        .clip(RoundedCornerShape(5.dp))
                                        .border(1.dp, BorderStrong, RoundedCornerShape(5.dp))
                                        .background(Surface2Dark)
                                        .clickable {
                                            SvorrentEngine.addMagnet(item.magnet, preferredTitle = item.title).onSuccess {
                                                Toast.makeText(context, "Added to Downloads", Toast.LENGTH_SHORT).show()
                                                onMagnetAdded()
                                            }.onFailure { err ->
                                                Toast.makeText(context, err.message ?: "Failed to add magnet", Toast.LENGTH_SHORT).show()
                                            }
                                        }
                                        .padding(horizontal = 12.dp),
                                    contentAlignment = Alignment.Center
                                ) {
                                    Text(
                                        text = if (isDownloaded) "Download again" else "↓ Download",
                                        color = TextPrimary,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        softWrap = false
                                    )
                                }
                            }
                        }
                        HorizontalDivider(color = BorderDark, thickness = 1.dp)
                    }
                }

                if (totalPages > 1) {
                    Spacer(modifier = Modifier.height(8.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        CompactActionBtn(
                            label = "‹ Prev",
                            enabled = currentPage > 1,
                            onClick = { if (currentPage > 1) currentPage-- }
                        )
                        Text(
                            text = "Page $currentPage of $totalPages",
                            color = TextSecondary,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace
                        )
                        CompactActionBtn(
                            label = "Next ›",
                            enabled = currentPage < totalPages,
                            onClick = { if (currentPage < totalPages) currentPage++ }
                        )
                    }
                }
            }
        } else {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 56.dp, start = 16.dp, end = 16.dp),
                contentAlignment = Alignment.Center
            ) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(
                        text = "Search movies, shows, or torrents",
                        color = TextSecondary,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium
                    )
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = "Enter a title to browse posters, or paste a magnet link to start downloading over Wi-Fi + Mobile Data.",
                        color = TextMuted,
                        fontSize = 12.sp,
                        textAlign = TextAlign.Center
                    )
                }
            }
        }
        }
    }
}

@Composable
fun DownloadsScreen(
    torrents: List<TorrentItem>,
    autoStopSeeding: Boolean,
    onToggleAutoStop: (Boolean) -> Unit,
    onOpenSwarm: (TorrentItem) -> Unit,
    onOpenDetails: (TorrentItem) -> Unit,
    onSearchAlternatives: (String) -> Unit = {},
    onPlayVideo: (TorrentItem) -> Unit
) {
    val context = LocalContext.current
    var filter by remember { mutableStateOf("active") }
    var showMagnetDialog by remember { mutableStateOf(false) }
    var magnetInput by remember { mutableStateOf("") }
    var deleteTarget by remember { mutableStateOf<TorrentItem?>(null) }
    var deleteFilesFromDisk by remember { mutableStateOf(false) }

    val activeList = torrents.filter { !it.done }
    val completedList = torrents.filter { it.done }
    val visible = if (filter == "completed") completedList else activeList

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 14.dp, vertical = 12.dp)
    ) {
        // Header Row
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(end = 8.dp)
            ) {
                Text(
                    text = "Downloads",
                    color = TextPrimary,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    text = "Saved to ${SvorrentEngine.displayDownloadPath}",
                    color = TextMuted,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            Box(
                modifier = Modifier
                    .height(32.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .border(1.dp, BorderStrong, RoundedCornerShape(6.dp))
                    .background(SurfaceDark)
                    .clickable { showMagnetDialog = true }
                    .padding(horizontal = 12.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = "+ Magnet / Hash",
                    color = TextPrimary,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    softWrap = false
                )
            }
        }

        Spacer(modifier = Modifier.height(10.dp))

        // Filter & Visual Mini-Toggle Switch for "Stop seeding when done"
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Row(
                modifier = Modifier
                    .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
                    .padding(2.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp)
            ) {
                FilterSegment(
                    label = "Active ${activeList.size}",
                    selected = filter == "active",
                    onClick = { filter = "active" }
                )
                FilterSegment(
                    label = "Completed ${completedList.size}",
                    selected = filter == "completed",
                    onClick = { filter = "completed" }
                )
            }

            // Interactive Toggle Switch Pill for "Stop seeding when done"
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .border(
                        1.dp,
                        if (autoStopSeeding) OkGreen.copy(alpha = 0.6f) else BorderDark,
                        RoundedCornerShape(6.dp)
                    )
                    .background(SurfaceDark)
                    .clickable { onToggleAutoStop(!autoStopSeeding) }
                    .padding(horizontal = 8.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp)
            ) {
                Text(
                    text = "Stop seeding",
                    color = if (autoStopSeeding) TextPrimary else TextSecondary,
                    fontSize = 11.sp,
                    maxLines = 1,
                    softWrap = false
                )
                MiniToggleSwitch(
                    checked = autoStopSeeding,
                    activeColor = OkGreen
                )
            }
        }

        Spacer(modifier = Modifier.height(12.dp))

        if (visible.isEmpty()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
                    .padding(32.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = if (filter == "completed") "No completed downloads yet." else "No active downloads.",
                    color = TextMuted,
                    fontSize = 13.sp
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
            ) {
                items(visible, key = { it.infoHash }) { t ->
                    val pct = (t.progress * 100f).coerceIn(0f, 100f)
                    val statusLabel = when {
                        t.done && t.paused -> "Completed · Stopped"
                        t.done -> "Completed · Seeding"
                        t.paused -> "Paused"
                        !t.ready -> "Fetching metadata…"
                        t.numPeers == 0 -> "Connecting to peers…"
                        else -> "Downloading"
                    }

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(12.dp)
                    ) {
                        Text(
                            text = t.name,
                            color = TextPrimary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable { onOpenDetails(t) }
                        )

                        Spacer(modifier = Modifier.height(6.dp))

                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(4.dp)
                                .clip(RoundedCornerShape(2.dp))
                                .background(Surface2Dark)
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxHeight()
                                    .fillMaxWidth(t.progress.coerceIn(0f, 1f))
                                    .background(if (t.done) OkGreen else AccentBlue)
                            )
                        }

                        Spacer(modifier = Modifier.height(6.dp))

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            val leftText = when {
                                t.likelyDead && !t.paused && !t.done -> "No reachable peers (${t.waitingSeconds}s)"
                                !t.ready && t.waitingSeconds >= 4 -> "Fetching metadata · searching (${t.waitingSeconds}s)"
                                !t.ready -> "Fetching metadata…"
                                t.paused -> "${String.format(java.util.Locale.US, "%.1f", pct)}% · Paused"
                                t.done -> "100% · ${if (t.paused) "Stopped" else "Seeding"}"
                                else -> "${String.format(java.util.Locale.US, "%.1f", pct)}% · ${Formatters.formatBytes(t.downloaded)} / ${Formatters.formatBytes(t.length)}"
                            }
                            val rightText = when {
                                !t.ready -> "${t.numPeers}p"
                                t.paused -> "${Formatters.formatBytes(t.downloaded)} / ${Formatters.formatBytes(t.length)}"
                                t.done -> "${Formatters.formatBytes(t.length)} · ↑ ${Formatters.formatSpeed(t.uploadSpeed)}"
                                else -> "↓ ${Formatters.formatSpeed(t.downloadSpeed)} · ${t.numPeers}p · ${Formatters.formatEta(t.timeRemainingSec)}"
                            }

                            Text(
                                text = leftText,
                                color = TextSecondary,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(end = 6.dp)
                            )

                            Text(
                                text = rightText,
                                color = TextPrimary,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                softWrap = false
                            )
                        }

                        Spacer(modifier = Modifier.height(8.dp))

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            CompactActionBtn(
                                label = if (t.paused) "▶ Resume" else "❚❚ Pause",
                                onClick = { SvorrentEngine.togglePause(t.infoHash) }
                            )

                            if (t.primaryVideoFile != null) {
                                CompactActionBtn(
                                    label = "▶ Play",
                                    enabled = t.canPlay,
                                    onClick = { onPlayVideo(t) }
                                )
                            } else if (t.likelyDead && !t.paused && !t.done) {
                                CompactActionBtn(
                                    label = "Find alternatives",
                                    onClick = {
                                        onSearchAlternatives(SearchFilterHelper.cleanReleaseSearchQuery(t.name))
                                    }
                                )
                            }

                            CompactActionBtn(
                                label = "Swarm (${t.numPeers})",
                                onClick = { onOpenSwarm(t) }
                            )

                            CompactActionBtn(
                                label = "Details",
                                textColor = TextSecondary,
                                onClick = { onOpenDetails(t) }
                            )

                            Spacer(modifier = Modifier.weight(1f))

                            IconButton(
                                onClick = {
                                    deleteTarget = t
                                    deleteFilesFromDisk = false
                                },
                                modifier = Modifier.size(28.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.Delete,
                                    contentDescription = "Remove",
                                    tint = DangerRed,
                                    modifier = Modifier.size(16.dp)
                                )
                            }
                        }
                    }
                    HorizontalDivider(color = BorderDark, thickness = 1.dp)
                }
            }
        }
    }

    if (showMagnetDialog) {
        AlertDialog(
            onDismissRequest = { showMagnetDialog = false },
            containerColor = SurfaceDark,
            title = { Text("Add Magnet or InfoHash", color = TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                Column {
                    OutlinedTextField(
                        value = magnetInput,
                        onValueChange = { magnetInput = it },
                        placeholder = { Text("magnet:?xt=urn:btih:…", color = TextMuted, fontSize = 12.sp) },
                        modifier = Modifier.fillMaxWidth(),
                        singleLine = true,
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = BorderStrong,
                            unfocusedBorderColor = BorderDark,
                            focusedTextColor = TextPrimary,
                            unfocusedTextColor = TextPrimary
                        )
                    )
                    Spacer(modifier = Modifier.height(8.dp))
                    CompactActionBtn(
                        label = "Paste from clipboard",
                        onClick = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            val text = cm.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString() ?: ""
                            if (text.isNotBlank()) magnetInput = text.trim()
                        }
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        SvorrentEngine.addMagnet(magnetInput).onSuccess {
                            magnetInput = ""
                            showMagnetDialog = false
                            Toast.makeText(context, "Added download", Toast.LENGTH_SHORT).show()
                        }.onFailure { err ->
                            Toast.makeText(context, err.message ?: "Invalid magnet", Toast.LENGTH_SHORT).show()
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = TextPrimary, contentColor = BgDark)
                ) {
                    Text("Start Download", fontSize = 12.5.sp)
                }
            },
            dismissButton = {
                TextButton(onClick = { showMagnetDialog = false }) {
                    Text("Cancel", color = TextSecondary)
                }
            }
        )
    }

    deleteTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            containerColor = SurfaceDark,
            title = { Text("Remove download?", color = TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                Column {
                    Text(target.name, color = TextSecondary, fontSize = 12.5.sp)
                    Spacer(modifier = Modifier.height(10.dp))
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.clickable { deleteFilesFromDisk = !deleteFilesFromDisk }
                    ) {
                        Checkbox(
                            checked = deleteFilesFromDisk,
                            onCheckedChange = { deleteFilesFromDisk = it }
                        )
                        Text("Also delete downloaded files from phone storage", color = TextPrimary, fontSize = 12.5.sp)
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        SvorrentEngine.removeTorrent(target.infoHash, deleteFilesFromDisk)
                        deleteTarget = null
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = DangerRed, contentColor = TextPrimary)
                ) {
                    Text("Remove", fontSize = 12.5.sp)
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) {
                    Text("Cancel", color = TextSecondary)
                }
            }
        )
    }
}

@Composable
private fun CompactActionBtn(
    label: String,
    enabled: Boolean = true,
    textColor: Color = TextPrimary,
    onClick: () -> Unit
) {
    Box(
        modifier = Modifier
            .height(28.dp)
            .clip(RoundedCornerShape(5.dp))
            .border(1.dp, if (enabled) BorderStrong else BorderDark, RoundedCornerShape(5.dp))
            .background(Surface2Dark)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 9.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = label,
            color = if (enabled) textColor else TextMuted,
            fontSize = 11.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            softWrap = false
        )
    }
}

@Composable
private fun FilterSegment(
    label: String,
    selected: Boolean,
    onClick: () -> Unit
) {
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(4.dp))
            .background(if (selected) Surface2Dark else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 5.dp)
    ) {
        Text(
            text = label,
            color = if (selected) TextPrimary else TextSecondary,
            fontSize = 11.5.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
            softWrap = false
        )
    }
}

@Composable
fun NetworksScreen(
    snapshot: NetworkSnapshot,
    updateState: UpdateState,
    onOpenUpdateModal: () -> Unit
) {
    val context = LocalContext.current
    val totalPeers = snapshot.interfaces.sumOf { it.peers }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 14.dp, vertical = 12.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(end = 8.dp)
            ) {
                Text(
                    text = "Networks",
                    color = TextPrimary,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    text = "Route peer connections across Wi-Fi and Mobile Data simultaneously.",
                    color = TextSecondary,
                    fontSize = 11.5.sp
                )
            }

            CompactActionBtn(
                label = "↻ Refresh",
                onClick = {
                    SvorrentEngine.refreshAdapters()
                    Toast.makeText(context, "Refreshed network interfaces", Toast.LENGTH_SHORT).show()
                }
            )
        }

        Spacer(modifier = Modifier.height(12.dp))

        // 4-Stat KPI Strip (2x2 grid on mobile screen)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                .background(SurfaceDark, RoundedCornerShape(6.dp))
        ) {
            Row(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(12.dp)
                ) {
                    Text("Download", color = TextMuted, fontSize = 11.5.sp)
                    Spacer(modifier = Modifier.height(3.dp))
                    Text(
                        text = if (snapshot.totalDownSpeed > 0) Formatters.formatSpeed(snapshot.totalDownSpeed) else "—",
                        color = TextPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    MiniSparkline(
                        data = snapshot.aggregateHistory,
                        color = AccentBlue,
                        modifier = Modifier.fillMaxWidth().height(14.dp)
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = "Peak ${Formatters.formatSpeed(snapshot.peakSpeed)}",
                        color = TextMuted,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }

                Box(modifier = Modifier.width(1.dp).height(88.dp).background(BorderDark))

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(12.dp)
                ) {
                    Text("Upload", color = TextMuted, fontSize = 11.5.sp)
                    Spacer(modifier = Modifier.height(3.dp))
                    Text(
                        text = if (snapshot.totalUpSpeed > 0) Formatters.formatSpeed(snapshot.totalUpSpeed) else "—",
                        color = TextPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    MiniSparkline(
                        data = snapshot.aggregateUpHistory,
                        color = OkGreen,
                        modifier = Modifier.fillMaxWidth().height(14.dp)
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = "$totalPeers active peers",
                        color = TextMuted,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }

            HorizontalDivider(color = BorderDark, thickness = 1.dp)

            Row(modifier = Modifier.fillMaxWidth()) {
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(12.dp)
                ) {
                    Text("Routing", color = TextMuted, fontSize = 11.5.sp)
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = "${snapshot.bondedCount} of ${snapshot.connectedCount} active",
                        color = TextPrimary,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace
                    )
                    Spacer(modifier = Modifier.height(2.dp))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                        Box(
                            modifier = Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(if (snapshot.bondedCount > 1) OkGreen else AccentBlue)
                        )
                        Text(
                            text = if (snapshot.bondedCount > 1) "Multi-interface bonding" else "Single interface",
                            color = TextSecondary,
                            fontSize = 10.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }

                Box(modifier = Modifier.width(1.dp).height(76.dp).background(BorderDark))

                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(12.dp)
                ) {
                    Text("Session transferred", color = TextMuted, fontSize = 11.5.sp)
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = Formatters.formatBytes(snapshot.totalDownloaded),
                        color = TextPrimary,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace
                    )
                    Spacer(modifier = Modifier.height(2.dp))
                    Text(
                        text = "${Formatters.formatBytes(snapshot.totalUploaded)} uploaded",
                        color = TextMuted,
                        fontSize = 10.5.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
            }
        }

        Spacer(modifier = Modifier.height(16.dp))

        Text(
            text = "Interfaces",
            color = TextPrimary,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.SemiBold
        )

        Spacer(modifier = Modifier.height(8.dp))

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                .background(SurfaceDark, RoundedCornerShape(6.dp))
        ) {
            snapshot.interfaces.forEachIndexed { idx, iface ->
                val dotColor = when {
                    !iface.connected -> TextMuted
                    iface.type == "cellular" -> OkGreen
                    else -> AccentBlue
                }

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(12.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .padding(end = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .clip(CircleShape)
                                    .background(dotColor)
                            )
                            Text(
                                text = iface.name,
                                color = TextPrimary,
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1
                            )
                        }

                        // Interactive Toggle Switch Pill for Routing
                        val isOn = iface.enabled && iface.connected
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .border(
                                    1.dp,
                                    if (isOn) dotColor.copy(alpha = 0.6f) else BorderDark,
                                    RoundedCornerShape(6.dp)
                                )
                                .background(Surface2Dark)
                                .clickable(enabled = iface.connected) {
                                    SvorrentEngine.setAdapterRouting(iface.id, !iface.enabled)
                                }
                                .padding(horizontal = 9.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp)
                        ) {
                            Text(
                                text = when {
                                    !iface.connected -> "Offline"
                                    isOn -> "Routing"
                                    else -> "Muted"
                                },
                                color = if (isOn) TextPrimary else TextMuted,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace
                            )
                            MiniToggleSwitch(
                                checked = isOn,
                                activeColor = dotColor,
                                enabled = iface.connected
                            )
                        }
                    }

                    Spacer(modifier = Modifier.height(6.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "IPv4: ${iface.ip}",
                            color = TextSecondary,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace
                        )
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Text(
                                text = if (iface.downSpeed > 0) "↓ ${Formatters.formatSpeed(iface.downSpeed)}" else "↓ —",
                                color = TextPrimary,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace
                            )
                            MiniSparkline(data = iface.history, color = dotColor, width = 52.dp, height = 14.dp)
                        }
                    }

                    Spacer(modifier = Modifier.height(4.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = "↑ ${if (iface.upSpeed > 0) Formatters.formatSpeed(iface.upSpeed) else "—"}",
                            color = TextMuted,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace
                        )
                        Text(
                            text = "Share: ${if (iface.sharePercent > 0) "${iface.sharePercent}%" else "—"} · ${Formatters.formatBytes(iface.downloaded)} · ${iface.peers}p",
                            color = TextSecondary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                }

                if (idx < snapshot.interfaces.lastIndex) {
                    HorizontalDivider(color = BorderDark, thickness = 1.dp)
                }
            }
        }

        Spacer(modifier = Modifier.height(16.dp))

        Text(
            text = "Application & Updates",
            color = TextSecondary,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium
        )

        Spacer(modifier = Modifier.height(8.dp))

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                .background(SurfaceDark, RoundedCornerShape(6.dp))
                .padding(12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically
        ) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(end = 8.dp)
            ) {
                Text(
                    text = "Svorrent v${updateState.currentVersion} (${updateState.currentSha})",
                    color = TextPrimary,
                    fontSize = 12.5.sp,
                    fontFamily = FontFamily.Monospace
                )
                Text(
                    text = updateState.latestMessage,
                    color = TextSecondary,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            CompactActionBtn(
                label = "Updates",
                onClick = onOpenUpdateModal
            )
        }
    }
}

@Composable
fun UpdateDialog(
    updateState: UpdateState,
    onCheckNow: () -> Unit,
    onDownloadAndInstall: (String) -> Unit,
    onInstallDownloaded: () -> Unit,
    onOpenBrowserDownload: () -> Unit,
    onDownloadLatestApk: () -> Unit,
    onDismiss: () -> Unit
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = SurfaceDark,
        title = {
            Text(
                text = "Svorrent Android Updates",
                color = TextPrimary,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "Installed: v${updateState.currentVersion} (commit ${updateState.currentSha})",
                    color = TextPrimary,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace
                )
                Text(
                    text = updateState.latestMessage,
                    color = TextSecondary,
                    fontSize = 12.sp
                )
                Text(
                    text = when (updateState.status) {
                        "ready" -> "The update APK has been downloaded. Tap “Install Update” to proceed with system installation."
                        "downloading" -> "Downloading Svorrent.apk update from GitHub Releases…"
                        "available" -> "A newer version of Svorrent is available. Tap “Download & Install” to update."
                        "idle", "checking" -> "Checking repository for newer Android builds…"
                        "error" -> "Update check encountered an error. Tap “Check” to retry or download manually below."
                        else -> "Your app is running the latest build. Tap “Download Latest APK” below to manually re-download if needed."
                    },
                    color = TextMuted,
                    fontSize = 11.5.sp
                )
                if (updateState.status == "downloading") {
                    LinearProgressIndicator(
                        progress = { updateState.downloadProgress / 100f },
                        modifier = Modifier.fillMaxWidth(),
                        color = AccentBlue,
                        trackColor = Surface2Dark
                    )
                }
            }
        },
        confirmButton = {
            when {
                updateState.status == "ready" -> {
                    Button(
                        onClick = onInstallDownloaded,
                        colors = ButtonDefaults.buttonColors(containerColor = AccentBlue, contentColor = TextPrimary)
                    ) {
                        Text("Install Update", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
                updateState.status == "downloading" -> {
                    Button(
                        onClick = {},
                        enabled = false,
                        colors = ButtonDefaults.buttonColors(containerColor = AccentBlue.copy(alpha = 0.5f), contentColor = TextPrimary)
                    ) {
                        Text("Downloading… ${updateState.downloadProgress}%", fontSize = 12.sp)
                    }
                }
                updateState.status == "available" && updateState.apkDownloadUrl != null -> {
                    Button(
                        onClick = { onDownloadAndInstall(updateState.apkDownloadUrl) },
                        colors = ButtonDefaults.buttonColors(containerColor = AccentBlue, contentColor = TextPrimary)
                    ) {
                        Text("Download & Install", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
                else -> {
                    Button(
                        onClick = onDownloadLatestApk,
                        colors = ButtonDefaults.buttonColors(containerColor = TextPrimary, contentColor = BgDark)
                    ) {
                        Text("Download Latest APK", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        },
        dismissButton = {
            Row(
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                TextButton(onClick = onOpenBrowserDownload) {
                    Text("Browser", color = AccentBlue)
                }
                TextButton(
                    onClick = onCheckNow,
                    enabled = updateState.status != "checking" && updateState.status != "downloading"
                ) {
                    Text(if (updateState.status == "checking") "Checking…" else "Check", color = AccentBlue)
                }
                TextButton(onClick = onDismiss) {
                    Text("Close", color = TextSecondary)
                }
            }
        }
    )
}

@Composable
fun SwarmInspectorDialog(
    torrent: TorrentItem,
    onDismiss: () -> Unit
) {
    DisposableEffect(torrent.infoHash) {
        SvorrentEngine.inspectedSwarmHash = torrent.infoHash
        onDispose {
            SvorrentEngine.inspectedSwarmHash = null
        }
    }

    val swarm = SvorrentEngine.getSwarmSnapshot(torrent.infoHash)
    val telemetry = swarm?.pieceTelemetry
    val peers = swarm?.peers ?: emptyList()

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth(0.95f)
                .fillMaxHeight(0.84f)
                .border(1.dp, BorderStrong, RoundedCornerShape(8.dp))
                .background(BgDark, RoundedCornerShape(8.dp))
                .padding(14.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = torrent.name,
                        color = TextPrimary,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = "${Formatters.formatBytes(torrent.length)} · ${String.format("%.1f", torrent.progress * 100f)}% · ↓ ${Formatters.formatSpeed(torrent.downloadSpeed)} · ${peers.size} peers",
                        color = TextSecondary,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace
                    )
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Default.Close, contentDescription = "Close", tint = TextSecondary)
                }
            }

            HorizontalDivider(color = BorderDark, modifier = Modifier.padding(vertical = 8.dp))

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
                    .padding(10.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Text("Piece map", color = TextPrimary, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    if (telemetry != null) {
                        Text(
                            text = "${telemetry.verifiedPieces} / ${telemetry.totalPieces} verified · ${telemetry.progressPercent}%",
                            color = TextMuted,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                }

                Spacer(modifier = Modifier.height(8.dp))

                Canvas(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(26.dp)
                        .clip(RoundedCornerShape(3.dp))
                        .background(BgDark)
                ) {
                    if (size.width <= 0f || size.height <= 0f) return@Canvas
                    val grid = telemetry?.piecesGrid?.takeIf { it.isNotEmpty() } ?: List(120) { 0 }
                    val n = grid.size.coerceAtLeast(1)
                    val barW = size.width / n.toFloat()
                    grid.forEachIndexed { idx, state ->
                        val color = when (state) {
                            2 -> OkGreen
                            1 -> AccentBlue
                            else -> Surface2Dark
                        }
                        drawRect(
                            color = color,
                            topLeft = Offset(idx * barW, 2f),
                            size = androidx.compose.ui.geometry.Size(
                                (barW - 1.2f).coerceAtLeast(1f),
                                (size.height - 4f).coerceAtLeast(1f)
                            )
                        )
                    }
                }

                Spacer(modifier = Modifier.height(6.dp))

                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("■ Verified (Green)", color = OkGreen, fontSize = 10.5.sp)
                    Text("■ Active (Blue)", color = AccentBlue, fontSize = 10.5.sp)
                    Text("■ Missing", color = TextMuted, fontSize = 10.5.sp)
                }
            }

            Spacer(modifier = Modifier.height(10.dp))

            Text(
                text = "Connected Peers (${peers.size})",
                color = TextPrimary,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium
            )

            Spacer(modifier = Modifier.height(6.dp))

            if (peers.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                        .background(SurfaceDark, RoundedCornerShape(6.dp)),
                    contentAlignment = Alignment.Center
                ) {
                    Text("Connecting to swarm peers…", color = TextMuted, fontSize = 12.5.sp)
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                        .background(SurfaceDark, RoundedCornerShape(6.dp))
                ) {
                    itemsIndexed(peers, key = { idx, p -> "${p.ip}:${p.port}:$idx" }) { _, p ->
                        val ifaceColor = if (p.networkType == "cellular") OkGreen else AccentBlue
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(end = 8.dp)
                            ) {
                                Text(
                                    text = "${p.ip}:${p.port}",
                                    color = TextPrimary,
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace
                                )
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp)
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(6.dp)
                                            .clip(CircleShape)
                                            .background(ifaceColor)
                                    )
                                    Text(
                                        text = "${p.networkInterface} · ${p.client}",
                                        color = TextMuted,
                                        fontSize = 11.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                            }
                            Column(horizontalAlignment = Alignment.End) {
                                Text(
                                    text = "↓ ${Formatters.formatSpeed(p.downloadSpeed)}",
                                    color = if (p.downloadSpeed > 0) OkGreen else TextSecondary,
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace
                                )
                                Text(
                                    text = "↑ ${Formatters.formatSpeed(p.uploadSpeed)} · ${p.progressPercent}%",
                                    color = TextMuted,
                                    fontSize = 10.5.sp,
                                    fontFamily = FontFamily.Monospace
                                )
                            }
                        }
                        HorizontalDivider(color = BorderDark, thickness = 1.dp)
                    }
                }
            }
        }
    }
}

@Composable
fun TorrentDetailsDialog(
    torrent: TorrentItem,
    onDismiss: () -> Unit
) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth(0.94f)
                .fillMaxHeight(0.80f)
                .border(1.dp, BorderStrong, RoundedCornerShape(8.dp))
                .background(BgDark, RoundedCornerShape(8.dp))
                .padding(14.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "Torrent Details",
                    color = TextPrimary,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold
                )
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Default.Close, contentDescription = "Close", tint = TextSecondary)
                }
            }

            Text(
                text = "InfoHash: ${torrent.infoHash}",
                color = TextMuted,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace
            )
            Text(
                text = "Path: ${torrent.savePath}",
                color = TextMuted,
                fontSize = 11.sp,
                fontFamily = FontFamily.Monospace
            )

            Spacer(modifier = Modifier.height(8.dp))

            CompactActionBtn(
                label = "↻ Force Recheck Pieces",
                onClick = { SvorrentEngine.forceRecheck(torrent.infoHash) }
            )

            Spacer(modifier = Modifier.height(10.dp))

            Text("Files (${torrent.files.size})", color = TextPrimary, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
            Spacer(modifier = Modifier.height(6.dp))

            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .border(1.dp, BorderDark, RoundedCornerShape(6.dp))
                    .background(SurfaceDark, RoundedCornerShape(6.dp))
            ) {
                items(torrent.files) { f ->
                    Column(modifier = Modifier.padding(10.dp)) {
                        Text(f.name, color = TextPrimary, fontSize = 12.5.sp)
                        Spacer(modifier = Modifier.height(4.dp))
                        Text(
                            text = "${Formatters.formatBytes(f.downloaded)} / ${Formatters.formatBytes(f.length)} (${(f.progress * 100f).toInt()}%)",
                            color = TextSecondary,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                    HorizontalDivider(color = BorderDark, thickness = 1.dp)
                }
            }
        }
    }
}

private fun launchVideoPlayer(context: Context, file: File) {
    if (!file.exists()) {
        Toast.makeText(context, "Video file is still being created on disk…", Toast.LENGTH_SHORT).show()
        return
    }
    try {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "video/*")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(Intent.createChooser(intent, "Play video with"))
    } catch (e: Exception) {
        Toast.makeText(context, "No video player found (install VLC for Android)", Toast.LENGTH_LONG).show()
    }
}

private fun launchVideoStreamUrl(
    context: Context,
    streamUrl: String,
    title: String,
    subtitlePath: String?,
    startTimeSec: Int
) {
    // Keep Svorrent foreground service active while VLC/player reads from our localhost proxy
    SvorrentEngineService.ensureRunning(context)
    try {
        val uri = android.net.Uri.parse(streamUrl)
        val mime = if (streamUrl.endsWith(".m3u8")) "application/x-mpegURL" else "video/*"
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            putExtra("title", title)
            if (startTimeSec > 5) {
                putExtra("from_start", false)
                putExtra("position", startTimeSec.toLong() * 1000L)
            }
            if (!subtitlePath.isNullOrBlank()) {
                val subFile = File(subtitlePath)
                if (subFile.exists()) {
                    val subUri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", subFile)
                    putExtra("subtitles_location", subUri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
            }
        }
        context.startActivity(Intent.createChooser(intent, "Stream with"))
    } catch (_: Exception) {
        Toast.makeText(context, "No video player found (install VLC for Android)", Toast.LENGTH_LONG).show()
    }
}
