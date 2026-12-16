package com.svorrent.app

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cast
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.QrCode2
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Smartphone
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val MeshBgDark = Color(0xFF121314)
private val MeshSurface = Color(0xFF17181A)
private val MeshSurface2 = Color(0xFF1E2023)
private val MeshBorder = Color(0xFF26282C)
private val MeshBorderStrong = Color(0xFF34373D)
private val MeshTextPrimary = Color(0xFFEDEDEB)
private val MeshTextSecondary = Color(0xFFA3A4A8)
private val MeshTextMuted = Color(0xFF7D8088)
private val MeshAccent = Color(0xFF5B8DEE)

private fun formatMeshPlatform(platform: String): String = when (platform.lowercase()) {
    "macos" -> "macOS"
    "windows" -> "Windows"
    "android" -> "Android"
    "ios" -> "iOS"
    "linux" -> "Linux"
    else -> "Device"
}

private fun formatMeshTransport(transport: String, online: Boolean): String {
    if (!online || transport == "offline") return "Offline"
    return when (transport) {
        "awdl" -> "Nearby · AirDrop P2P"
        "lan" -> "Nearby · Wi-Fi"
        "hotspot" -> "Nearby · Hotspot"
        "usb" -> "Nearby · USB"
        "p2p" -> "Online · Direct P2P"
        "cloud" -> "Online · Cloud E2EE"
        "wan" -> "Online · Direct"
        "relay" -> "Online · Relay"
        else -> "Online"
    }
}

private fun formatResumeDuration(sec: Int): String {
    val s = sec.coerceAtLeast(0)
    if (s < 60) return "${s}s"
    val h = s / 3600
    val m = (s % 3600) / 60
    return if (h > 0) "${h}h ${m}m" else "${m}m"
}

@Composable
fun DevicesScreen(
    onOpenStreamUrl: (url: String, title: String, subtitlePath: String?, startTimeSec: Int) -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val state by MeshManager.uiState.collectAsState()

    var selectedDeviceId by remember { mutableStateOf("all") }
    var selectedQuality by remember { mutableStateOf("auto") }
    var forceLocalServer by remember { mutableStateOf(false) }
    var busyKey by remember { mutableStateOf<String?>(null) }

    var showLinkDialog by remember { mutableStateOf(false) }
    var showQrScanner by remember { mutableStateOf(false) }
    var linkTab by remember { mutableStateOf("show") }
    var pairSession by remember { mutableStateOf<PairingSessionUi?>(null) }
    var pairCodeInput by remember { mutableStateOf("") }
    var pairingBusy by remember { mutableStateOf(false) }
    var scannerError by remember { mutableStateOf<String?>(null) }
    var scannerLinkedName by remember { mutableStateOf<String?>(null) }

    val cameraPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            scannerError = null
            scannerLinkedName = null
            showLinkDialog = false
            showQrScanner = true
        } else {
            Toast.makeText(
                context,
                "Camera permission denied — you can still paste the pairing code manually",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    fun openCameraQrScanner() {
        val granted = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.CAMERA
        ) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            scannerError = null
            scannerLinkedName = null
            showLinkDialog = false
            showQrScanner = true
        } else {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    var showSettingsDialog by remember { mutableStateOf(false) }
    var castTargetItem by remember { mutableStateOf<Pair<String, MeshMediaItem>?>(null) }

    LaunchedEffect(Unit) {
        MeshManager.syncAllPeers(silent = true)
    }

    val peers = state.peers
    val onlinePeers = peers.filter { it.online }
    val mediaRows = remember(peers, selectedDeviceId) {
        val targets = if (selectedDeviceId == "all") peers else peers.filter { it.deviceId == selectedDeviceId }
        targets.flatMap { peer -> peer.items.map { item -> peer to item } }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(MeshBgDark)
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .background(MeshBgDark),
            contentPadding = PaddingValues(14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
        // Header & Actions
        item {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "Devices",
                    color = MeshTextPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    text = "Stream in VLC or save media across your paired Mac, Windows, and Android devices.",
                    color = MeshTextSecondary,
                    fontSize = 12.sp
                )
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    MeshActionButton(
                        label = "Scan QR",
                        primary = true,
                        icon = { Icon(Icons.Outlined.PhotoCamera, null, tint = Color.White, modifier = Modifier.size(14.dp)) },
                        onClick = { openCameraQrScanner() }
                    )
                    MeshActionButton(
                        label = "My QR / Code",
                        primary = false,
                        icon = { Icon(Icons.Outlined.QrCode2, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                        onClick = {
                            pairSession = runCatching { MeshManager.createPairingSession() }.getOrNull()
                            linkTab = "show"
                            pairCodeInput = ""
                            showLinkDialog = true
                        }
                    )
                    MeshActionButton(
                        label = "Remote",
                        primary = false,
                        icon = { Icon(Icons.Outlined.Settings, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                        onClick = { showSettingsDialog = true }
                    )
                    MeshActionButton(
                        label = if (state.isSyncing) "Syncing…" else "Sync",
                        primary = false,
                        icon = { Icon(Icons.Outlined.Refresh, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                        onClick = {
                            scope.launch {
                                MeshManager.syncAllPeers(silent = false)
                                Toast.makeText(context, "Devices synced", Toast.LENGTH_SHORT).show()
                            }
                        }
                    )
                }
            }
        }

        // Local device strip
        item {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(6.dp))
                    .background(MeshSurface)
                    .border(1.dp, MeshBorder, RoundedCornerShape(6.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(Icons.Outlined.Smartphone, null, tint = MeshTextSecondary, modifier = Modifier.size(15.dp))
                    Text(
                        text = state.local.deviceName,
                        color = MeshTextPrimary,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    MeshChip("${state.local.localItems.size} local")
                }
                Row(
                    modifier = Modifier.horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    if (state.local.lanAddresses.isNotEmpty()) {
                        MeshChip(state.local.lanAddresses.first())
                    } else {
                        MeshChip("Mobile data")
                    }
                    if (state.local.cloudRelayConnected) {
                        MeshChip("Cloud E2EE ready")
                    } else if (state.local.publicUdpAddress.isNotBlank()) {
                        MeshChip("P2P ready")
                    }
                    if (state.local.relayUrl.isNotBlank()) {
                        MeshChip(if (state.local.relayConnected) "Relay connected" else "Relay configured")
                    }
                }
            }
        }

        // Saved devices
        item {
            Text(
                text = "Saved devices (${peers.size})",
                color = MeshTextPrimary,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold
            )
        }

        if (peers.isEmpty()) {
            item {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .background(MeshSurface)
                        .border(1.dp, MeshBorder, RoundedCornerShape(6.dp))
                        .padding(20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Icon(Icons.Outlined.PhotoCamera, null, tint = MeshTextMuted, modifier = Modifier.size(26.dp))
                    Text("No paired devices yet", color = MeshTextPrimary, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    Text(
                        text = "Tap Scan QR to point your camera at Svorrent on your Mac or Windows PC, or enter a pairing code manually.",
                        color = MeshTextSecondary,
                        fontSize = 12.sp,
                        textAlign = TextAlign.Center
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        MeshActionButton(
                            label = "Scan QR code",
                            primary = true,
                            icon = { Icon(Icons.Outlined.PhotoCamera, null, tint = Color.White, modifier = Modifier.size(14.dp)) },
                            onClick = { openCameraQrScanner() }
                        )
                        MeshActionButton(
                            label = "Enter code",
                            primary = false,
                            icon = { Icon(Icons.Outlined.QrCode2, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                            onClick = {
                                pairSession = runCatching { MeshManager.createPairingSession() }.getOrNull()
                                linkTab = "enter"
                                pairCodeInput = ""
                                showLinkDialog = true
                            }
                        )
                    }
                }
            }
        } else {
            items(peers, key = { it.deviceId }) { peer ->
                val isSelected = selectedDeviceId == peer.deviceId
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .background(if (isSelected) MeshSurface2 else MeshSurface)
                        .border(1.dp, if (isSelected) MeshBorderStrong else MeshBorder, RoundedCornerShape(6.dp))
                        .clickable {
                            selectedDeviceId = if (isSelected) "all" else peer.deviceId
                        }
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                            modifier = Modifier.weight(1f)
                        ) {
                            Icon(
                                imageVector = if (peer.platform == "android") Icons.Outlined.Smartphone else Icons.Outlined.Computer,
                                contentDescription = null,
                                tint = MeshTextSecondary,
                                modifier = Modifier.size(15.dp)
                            )
                            Text(
                                text = peer.deviceName,
                                color = MeshTextPrimary,
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        MeshChip(formatMeshTransport(peer.transport, peer.online))
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = buildString {
                                append(formatMeshPlatform(peer.platform))
                                append(" · ")
                                append("${peer.items.size} items")
                                if (peer.online && peer.rttMs != null) append(" · ${peer.rttMs} ms")
                            },
                            color = MeshTextMuted,
                            fontSize = 11.5.sp
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text(
                                text = "Sync",
                                color = MeshTextSecondary,
                                fontSize = 11.5.sp,
                                modifier = Modifier.clickable {
                                    scope.launch { MeshManager.syncPeer(peer.deviceId) }
                                }
                            )
                            Text(
                                text = "Unlink",
                                color = MeshTextMuted,
                                fontSize = 11.5.sp,
                                modifier = Modifier.clickable {
                                    MeshManager.unpairDevice(peer.deviceId)
                                    if (selectedDeviceId == peer.deviceId) selectedDeviceId = "all"
                                }
                            )
                        }
                    }
                }
            }
        }

        // Active Streams
        if (state.activeStreams.isNotEmpty()) {
            item {
                Text(
                    text = "Active streams (${state.activeStreams.size})",
                    color = MeshTextPrimary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
            items(state.activeStreams, key = { it.sessionId }) { s ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .background(MeshSurface)
                        .border(1.dp, MeshBorder, RoundedCornerShape(6.dp))
                        .padding(12.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(s.title, color = MeshTextPrimary, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        val streamMetric = if (s.mode == "direct-lan" && s.bufferAheadBytes == 0L) {
                            "Direct zero-copy"
                        } else {
                            "${Formatters.formatBytes(s.bufferAheadBytes)} buffered"
                        }
                        Text(
                            text = "${s.deviceName} · ${s.transport.uppercase()} · ${s.preset} · $streamMetric",
                            color = MeshTextMuted,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace
                        )
                    }
                    Text(
                        text = "Stop",
                        color = MeshTextSecondary,
                        fontSize = 12.sp,
                        modifier = Modifier
                            .clickable { MeshManager.stopStream(s.sessionId) }
                            .padding(start = 10.dp)
                    )
                }
            }
        }

        // Active Transfers
        if (state.transfers.isNotEmpty()) {
            item {
                Text(
                    text = "Device transfers (${state.transfers.size})",
                    color = MeshTextPrimary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
            items(state.transfers, key = { it.transferId }) { tx ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .background(MeshSurface)
                        .border(1.dp, MeshBorder, RoundedCornerShape(6.dp))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(tx.title, color = MeshTextPrimary, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        if (tx.status == "downloading") {
                            Text(
                                text = "Cancel",
                                color = MeshTextSecondary,
                                fontSize = 11.5.sp,
                                modifier = Modifier.clickable { MeshManager.cancelCopy(tx.transferId) }
                            )
                        }
                    }
                    Text(
                        text = if (tx.status == "downloading") {
                            "${(tx.progress * 100).toInt()}% · ${Formatters.formatSpeed(tx.speedBytesPerSec)} · ${tx.transport.uppercase()}"
                        } else {
                            "${tx.status}${tx.error?.let { " · $it" } ?: ""}"
                        },
                        color = MeshTextMuted,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace
                    )
                    if (tx.status == "downloading") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(3.dp)
                                .background(MeshSurface2)
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth(tx.progress.toFloat().coerceIn(0f, 1f))
                                    .fillMaxHeight()
                                    .background(MeshTextSecondary)
                            )
                        }
                    }
                }
            }
        }

        // Available Media on Linked Devices
        if (peers.isNotEmpty()) {
            item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            text = "Available media (${mediaRows.size})",
                            color = MeshTextPrimary,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(4.dp))
                                .background(if (forceLocalServer) MeshSurface2 else MeshSurface)
                                .border(1.dp, if (forceLocalServer) MeshBorderStrong else MeshBorder, RoundedCornerShape(4.dp))
                                .clickable {
                                    forceLocalServer = !forceLocalServer
                                    Toast.makeText(
                                        context,
                                        if (forceLocalServer) "Force local ON · Local Wi-Fi / Hotspot only" else "Force local OFF · Automatic nearby or remote",
                                        Toast.LENGTH_SHORT
                                    ).show()
                                }
                                .padding(horizontal = 9.dp, vertical = 4.dp)
                        ) {
                            Text(
                                if (forceLocalServer) "Force local: On" else "Force local",
                                color = if (forceLocalServer) MeshTextPrimary else MeshTextSecondary,
                                fontSize = 11.5.sp
                            )
                        }
                    }
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        for ((id, label) in listOf("auto" to "Auto (Native nearby)", "original" to "Original (Native)", "1080p" to "1080p", "720p" to "720p", "480p" to "480p")) {
                            val active = selectedQuality == id
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(4.dp))
                                    .background(if (active) MeshSurface2 else MeshSurface)
                                    .border(1.dp, if (active) MeshBorderStrong else MeshBorder, RoundedCornerShape(4.dp))
                                    .clickable { selectedQuality = id }
                                    .padding(horizontal = 9.dp, vertical = 4.dp)
                            ) {
                                Text(label, color = if (active) MeshTextPrimary else MeshTextSecondary, fontSize = 11.5.sp)
                            }
                        }
                    }
                }
            }

            if (mediaRows.isEmpty()) {
                item {
                    Text(
                        text = "No playable media found yet. Download a movie on a paired device and tap Scan.",
                        color = MeshTextMuted,
                        fontSize = 12.sp
                    )
                }
            } else {
                items(mediaRows, key = { (p, it) -> "${p.deviceId}:${it.itemId}" }) { (peer, item) ->
                    val streamKey = "s:${peer.deviceId}:${item.itemId}"
                    val isBuffering = busyKey == streamKey
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(6.dp))
                            .background(MeshSurface)
                            .border(1.dp, MeshBorder, RoundedCornerShape(6.dp))
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            text = item.title,
                            color = MeshTextPrimary,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            MeshChip(peer.deviceName)
                            Text(
                                text = Formatters.formatBytes(item.size),
                                color = MeshTextMuted,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace
                            )
                            for (tag in item.tags) MeshChip(tag)
                            if (item.resumePositionSec > 10) {
                                MeshChip("Resume ${formatResumeDuration(item.resumePositionSec)}")
                            }
                        }
                        if (item.resumeProgress > 0.02 && item.resumeProgress < 0.93) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(3.dp)
                                    .background(MeshSurface2)
                            ) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth(item.resumeProgress.toFloat().coerceIn(0f, 1f))
                                        .fillMaxHeight()
                                        .background(MeshTextSecondary)
                                )
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            MeshActionButton(
                                label = if (isBuffering) (if (forceLocalServer) "Connecting…" else "Buffering…") else (if (forceLocalServer) "Stream local" else "Stream"),
                                primary = true,
                                enabled = (peer.online || forceLocalServer) && !isBuffering,
                                icon = { Icon(Icons.Outlined.PlayArrow, null, tint = Color.White, modifier = Modifier.size(14.dp)) },
                                onClick = {
                                    busyKey = streamKey
                                    scope.launch {
                                        try {
                                            val stream = MeshManager.prepareStream(
                                                targetDeviceId = peer.deviceId,
                                                itemId = item.itemId,
                                                quality = selectedQuality,
                                                startTimeSec = item.resumePositionSec,
                                                forceLocal = forceLocalServer
                                            )
                                            val trLabel = formatMeshTransport(stream.transport, online = true)
                                            val qLabel = if (stream.preset == "original") "Original (Native)" else stream.preset
                                            Toast.makeText(context, "$trLabel · $qLabel", Toast.LENGTH_SHORT).show()
                                            onOpenStreamUrl(stream.localUrl, stream.title, stream.subtitlePath, item.resumePositionSec)
                                        } catch (t: Throwable) {
                                            Toast.makeText(context, t.message ?: "Stream failed", Toast.LENGTH_LONG).show()
                                        } finally {
                                            busyKey = null
                                        }
                                    }
                                }
                            )
                            MeshActionButton(
                                label = "Save",
                                primary = false,
                                enabled = peer.online,
                                icon = { Icon(Icons.Outlined.Download, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                                onClick = {
                                    runCatching { MeshManager.startCopy(peer.deviceId, item.itemId) }
                                        .onSuccess { Toast.makeText(context, "Saving to Download/Svorrent", Toast.LENGTH_SHORT).show() }
                                        .onFailure { Toast.makeText(context, it.message ?: "Copy failed", Toast.LENGTH_LONG).show() }
                                }
                            )
                            if (onlinePeers.isNotEmpty()) {
                                MeshActionButton(
                                    label = "Cast",
                                    primary = false,
                                    enabled = peer.online,
                                    icon = { Icon(Icons.Outlined.Cast, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                                    onClick = { castTargetItem = peer.deviceId to item }
                                )
                            }
                        }
                    }
                }
            }
        }
    }

        if (showQrScanner) {
            QrScannerDialog(
                isLinking = pairingBusy,
                linkedDeviceName = scannerLinkedName,
                errorMessage = scannerError,
                onClearError = { scannerError = null },
                onQrScanned = { rawQr ->
                    if (!pairingBusy) {
                        scannerError = null
                        scannerLinkedName = null
                        pairingBusy = true
                        scope.launch {
                            try {
                                val paired = MeshManager.pairWithCode(rawQr)
                                scannerLinkedName = paired.deviceName
                                Toast.makeText(context, "Linked ${paired.deviceName}", Toast.LENGTH_SHORT).show()
                                delay(650L)
                                showQrScanner = false
                                scannerLinkedName = null
                            } catch (t: Throwable) {
                                scannerLinkedName = null
                                scannerError = t.message ?: "Pairing failed"
                            } finally {
                                pairingBusy = false
                            }
                        }
                    }
                },
                onSwitchToManual = {
                    scannerError = null
                    scannerLinkedName = null
                    showQrScanner = false
                    pairSession = runCatching { MeshManager.createPairingSession() }.getOrNull()
                    linkTab = "enter"
                    pairCodeInput = ""
                    showLinkDialog = true
                },
                onDismiss = {
                    scannerError = null
                    scannerLinkedName = null
                    showQrScanner = false
                }
            )
        }
    }

    if (showLinkDialog) {
        LinkDeviceDialog(
            linkTab = linkTab,
            onTabChange = { linkTab = it },
            pairSession = pairSession,
            pairCodeInput = pairCodeInput,
            onCodeChange = { pairCodeInput = it },
            pairingBusy = pairingBusy,
            onOpenCamera = { openCameraQrScanner() },
            onCopyCode = { code ->
                copyToClipboard(context, "Pairing code", code)
            },
            onConnect = {
                if (pairCodeInput.isNotBlank() && !pairingBusy) {
                    pairingBusy = true
                    scope.launch {
                        try {
                            val paired = MeshManager.pairWithCode(pairCodeInput)
                            Toast.makeText(context, "Linked ${paired.deviceName}", Toast.LENGTH_SHORT).show()
                            showLinkDialog = false
                        } catch (t: Throwable) {
                            Toast.makeText(context, t.message ?: "Pairing failed", Toast.LENGTH_LONG).show()
                        } finally {
                            pairingBusy = false
                        }
                    }
                }
            },
            onDismiss = { showLinkDialog = false }
        )
    }

    if (showSettingsDialog) {
        MeshSettingsDialog(
            local = state.local,
            onCopyRecovery = { key -> copyToClipboard(context, "Recovery key", key) },
            onSave = { name, relay, ep ->
                runCatching { MeshManager.updateSettings(name, relay, ep) }
                    .onSuccess {
                        Toast.makeText(context, "Device settings saved", Toast.LENGTH_SHORT).show()
                        showSettingsDialog = false
                    }
                    .onFailure { Toast.makeText(context, it.message ?: "Invalid setting", Toast.LENGTH_LONG).show() }
            },
            onImportRecovery = { key ->
                runCatching { MeshManager.importRecoveryKey(key) }
                    .onSuccess { Toast.makeText(context, "Mesh key imported", Toast.LENGTH_SHORT).show() }
                    .onFailure { Toast.makeText(context, it.message ?: "Invalid key", Toast.LENGTH_LONG).show() }
            },
            onDismiss = { showSettingsDialog = false }
        )
    }

    castTargetItem?.let { (sourceId, item) ->
        Dialog(onDismissRequest = { castTargetItem = null }) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(MeshSurface)
                    .border(1.dp, MeshBorderStrong, RoundedCornerShape(8.dp))
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Text("Play on device", color = MeshTextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Text(item.title, color = MeshTextSecondary, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                for (target in onlinePeers) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(6.dp))
                            .background(MeshBgDark)
                            .border(1.dp, MeshBorder, RoundedCornerShape(6.dp))
                            .clickable {
                                castTargetItem = null
                                scope.launch {
                                    runCatching { MeshManager.castToDevice(target.deviceId, sourceId, item.itemId, selectedQuality) }
                                        .onSuccess { Toast.makeText(context, "Sent to ${target.deviceName}", Toast.LENGTH_SHORT).show() }
                                        .onFailure { Toast.makeText(context, it.message ?: "Cast failed", Toast.LENGTH_LONG).show() }
                                }
                            }
                            .padding(10.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(target.deviceName, color = MeshTextPrimary, fontSize = 13.sp)
                        MeshChip(formatMeshTransport(target.transport, target.online))
                    }
                }
            }
        }
    }
}

@Composable
private fun MeshChip(text: String) {
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(4.dp))
            .background(MeshSurface2)
            .border(1.dp, MeshBorder, RoundedCornerShape(4.dp))
            .padding(horizontal = 6.dp, vertical = 2.dp)
    ) {
        Text(text = text, color = MeshTextSecondary, fontSize = 10.5.sp, maxLines = 1)
    }
}

@Composable
private fun MeshActionButton(
    label: String,
    primary: Boolean,
    enabled: Boolean = true,
    icon: (@Composable () -> Unit)? = null,
    onClick: () -> Unit
) {
    val bg = when {
        !enabled -> MeshSurface2
        primary -> MeshAccent
        else -> MeshSurface
    }
    val border = if (primary && enabled) MeshAccent else MeshBorderStrong
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(5.dp))
            .background(bg)
            .border(1.dp, border, RoundedCornerShape(5.dp))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        icon?.invoke()
        Text(
            text = label,
            color = if (!enabled) MeshTextMuted else if (primary) Color.White else MeshTextPrimary,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            softWrap = false
        )
    }
}

@Composable
private fun LinkDeviceDialog(
    linkTab: String,
    onTabChange: (String) -> Unit,
    pairSession: PairingSessionUi?,
    pairCodeInput: String,
    onCodeChange: (String) -> Unit,
    pairingBusy: Boolean,
    onOpenCamera: () -> Unit,
    onCopyCode: (String) -> Unit,
    onConnect: () -> Unit,
    onDismiss: () -> Unit
) {
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .clip(RoundedCornerShape(8.dp))
                .background(MeshSurface)
                .border(1.dp, MeshBorderStrong, RoundedCornerShape(8.dp))
                .padding(16.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Link a device", color = MeshTextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Icon(
                    Icons.Outlined.Close,
                    contentDescription = "Close",
                    tint = MeshTextSecondary,
                    modifier = Modifier.size(18.dp).clickable(onClick = onDismiss)
                )
            }

            Row(
                modifier = Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                MeshActionButton(
                    label = "Scan QR",
                    primary = false,
                    icon = { Icon(Icons.Outlined.PhotoCamera, null, tint = MeshTextPrimary, modifier = Modifier.size(14.dp)) },
                    onClick = onOpenCamera
                )
                MeshActionButton("Show QR & code", primary = linkTab == "show", onClick = { onTabChange("show") })
                MeshActionButton("Enter code", primary = linkTab == "enter", onClick = { onTabChange("enter") })
            }

            if (linkTab == "show" && pairSession != null) {
                Text(
                    text = "Scan this QR code or copy the SV1 pairing code into Svorrent on your Mac, Windows PC, or another phone.",
                    color = MeshTextSecondary,
                    fontSize = 12.sp
                )
                Box(
                    modifier = Modifier
                        .align(Alignment.CenterHorizontally)
                        .clip(RoundedCornerShape(6.dp))
                        .background(Color(0xFFF4F4F6))
                        .padding(10.dp)
                ) {
                    QrMatrixCanvas(matrix = pairSession.qrMatrix, modifier = Modifier.size(190.dp))
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(5.dp))
                        .background(MeshBgDark)
                        .border(1.dp, MeshBorder, RoundedCornerShape(5.dp))
                        .padding(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = pairSession.code,
                        color = MeshTextSecondary,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                    Icon(
                        Icons.Outlined.ContentCopy,
                        contentDescription = "Copy",
                        tint = MeshTextPrimary,
                        modifier = Modifier.size(16.dp).clickable { onCopyCode(pairSession.code) }
                    )
                }
            } else {
                Text(
                    text = "Paste an SV1-... pairing code or svorrent://pair link from your other device.",
                    color = MeshTextSecondary,
                    fontSize = 12.sp
                )
                BasicTextField(
                    value = pairCodeInput,
                    onValueChange = onCodeChange,
                    textStyle = TextStyle(color = MeshTextPrimary, fontSize = 12.sp, fontFamily = FontFamily.Monospace),
                    cursorBrush = SolidColor(MeshAccent),
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(92.dp)
                        .clip(RoundedCornerShape(5.dp))
                        .background(MeshBgDark)
                        .border(1.dp, MeshBorder, RoundedCornerShape(5.dp))
                        .padding(10.dp)
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End
                ) {
                    MeshActionButton(
                        label = if (pairingBusy) "Linking…" else "Link device",
                        primary = true,
                        enabled = pairCodeInput.isNotBlank() && !pairingBusy,
                        onClick = onConnect
                    )
                }
            }
        }
    }
}

@Composable
private fun QrMatrixCanvas(matrix: QrMatrix, modifier: Modifier = Modifier) {
    Canvas(modifier = modifier) {
        val quiet = 4
        val total = matrix.size + quiet * 2
        val cell = size.width / total.toFloat()
        drawRect(Color(0xFFF4F4F6), Offset.Zero, size)
        for (r in 0 until matrix.size) {
            for (c in 0 until matrix.size) {
                if (matrix.modules[r][c]) {
                    drawRect(
                        color = Color(0xFF121314),
                        topLeft = Offset((c + quiet) * cell, (r + quiet) * cell),
                        size = Size(cell + 0.35f, cell + 0.35f)
                    )
                }
            }
        }
    }
}

@Composable
private fun MeshSettingsDialog(
    local: MeshLocalDeviceState,
    onCopyRecovery: (String) -> Unit,
    onSave: (name: String, relayUrl: String, remoteEndpoint: String) -> Unit,
    onImportRecovery: (String) -> Unit,
    onDismiss: () -> Unit
) {
    var name by remember { mutableStateOf(local.deviceName) }
    var relay by remember { mutableStateOf(local.relayUrl) }
    var endpoint by remember { mutableStateOf(local.remoteEndpoint) }
    var importKey by remember { mutableStateOf("") }
    val recoveryKey = remember { runCatching { MeshManager.exportRecoveryKey() }.getOrDefault("") }

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            modifier = Modifier
                .fillMaxWidth(0.92f)
                .clip(RoundedCornerShape(8.dp))
                .background(MeshSurface)
                .border(1.dp, MeshBorderStrong, RoundedCornerShape(8.dp))
                .padding(16.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Remote streaming & key", color = MeshTextPrimary, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Icon(Icons.Outlined.Close, "Close", tint = MeshTextSecondary, modifier = Modifier.size(18.dp).clickable(onClick = onDismiss))
            }

            MeshLabeledInput("Device name", name, { name = it }, "My Android")
            MeshLabeledInput("Encrypted Relay URL", relay, { relay = it }, "https://relay.example.com:51595")
            MeshLabeledInput("Direct WAN / Tailscale endpoint", endpoint, { endpoint = it }, "100.x.y.z:51590")

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                MeshActionButton("Save", primary = true, onClick = { onSave(name, relay, endpoint) })
            }

            HorizontalDivider(color = MeshBorder)

            Text("Personal Mesh Recovery Key", color = MeshTextSecondary, fontSize = 12.sp)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(5.dp))
                    .background(MeshBgDark)
                    .border(1.dp, MeshBorder, RoundedCornerShape(5.dp))
                    .padding(8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text(recoveryKey, color = MeshTextMuted, fontSize = 11.sp, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                Icon(Icons.Outlined.ContentCopy, "Copy", tint = MeshTextPrimary, modifier = Modifier.size(16.dp).clickable { onCopyRecovery(recoveryKey) })
            }

            MeshLabeledInput("Restore existing mesh key", importKey, { importKey = it }, "SVKEY-...")
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                MeshActionButton("Restore", primary = false, enabled = importKey.isNotBlank(), onClick = { onImportRecovery(importKey) })
            }
        }
    }
}

@Composable
private fun MeshLabeledInput(
    label: String,
    value: String,
    onChange: (String) -> Unit,
    placeholder: String
) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label, color = MeshTextSecondary, fontSize = 11.5.sp)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(5.dp))
                .background(MeshBgDark)
                .border(1.dp, MeshBorder, RoundedCornerShape(5.dp))
                .padding(horizontal = 10.dp, vertical = 8.dp)
        ) {
            if (value.isEmpty()) {
                Text(placeholder, color = MeshTextMuted, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
            }
            BasicTextField(
                value = value,
                onValueChange = onChange,
                singleLine = true,
                textStyle = TextStyle(color = MeshTextPrimary, fontSize = 12.sp, fontFamily = FontFamily.Monospace),
                cursorBrush = SolidColor(MeshAccent),
                modifier = Modifier.fillMaxWidth()
            )
        }
    }
}

private fun copyToClipboard(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
    cm?.setPrimaryClip(ClipData.newPlainText(label, text))
    Toast.makeText(context, "$label copied", Toast.LENGTH_SHORT).show()
}
