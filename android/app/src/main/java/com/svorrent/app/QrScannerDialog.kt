package com.svorrent.app

import android.content.Context
import android.content.ContextWrapper
import android.util.Size as AndroidSize
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.FlashOff
import androidx.compose.material.icons.outlined.FlashOn
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.Refresh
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
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

private tailrec fun Context.findLifecycleOwner(): LifecycleOwner? = when (this) {
    is LifecycleOwner -> this
    is ContextWrapper -> baseContext.findLifecycleOwner()
    else -> null
}

@Composable
fun QrScannerDialog(
    isLinking: Boolean,
    errorMessage: String?,
    onClearError: () -> Unit,
    onQrScanned: (String) -> Unit,
    onSwitchToManual: () -> Unit,
    onDismiss: () -> Unit
) {
    val context = LocalContext.current
    val lifecycleOwner = remember(context) { context.findLifecycleOwner() }
    val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
    val scanLock = remember { AtomicBoolean(false) }

    var cameraRef by remember { mutableStateOf<Camera?>(null) }
    var cameraProviderRef by remember { mutableStateOf<ProcessCameraProvider?>(null) }
    var hasFlash by remember { mutableStateOf(false) }
    var torchOn by remember { mutableStateOf(false) }
    var hintText by remember { mutableStateOf("Point camera at the QR code in Svorrent -> Devices -> Link device") }
    var cameraError by remember { mutableStateOf<String?>(null) }

    // Pause scanning while linking or displaying an error so it doesn't rapidly re-trigger
    LaunchedEffect(isLinking, errorMessage) {
        if (!isLinking && errorMessage == null) {
            scanLock.set(false)
        } else {
            scanLock.set(true)
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { cameraRef?.cameraControl?.enableTorch(false) }
            runCatching { cameraProviderRef?.unbindAll() }
            runCatching { analysisExecutor.shutdown() }
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
            dismissOnBackPress = true,
            dismissOnClickOutside = false
        )
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(Color(0xFF121314))
                .statusBarsPadding()
                .navigationBarsPadding()
        ) {
            // Zone 1: Clean top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = "Scan pairing QR",
                    color = Color(0xFFEDEDEB),
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    if (hasFlash) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(Color(0xFF17181A))
                                .border(1.dp, Color(0xFF34373D), RoundedCornerShape(6.dp))
                                .clickable {
                                    torchOn = !torchOn
                                    runCatching { cameraRef?.cameraControl?.enableTorch(torchOn) }
                                }
                                .padding(8.dp)
                        ) {
                            Icon(
                                imageVector = if (torchOn) Icons.Outlined.FlashOn else Icons.Outlined.FlashOff,
                                contentDescription = "Toggle flash",
                                tint = Color(0xFFEDEDEB),
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(Color(0xFF17181A))
                            .border(1.dp, Color(0xFF34373D), RoundedCornerShape(6.dp))
                            .clickable(onClick = onDismiss)
                            .padding(8.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "Close scanner",
                            tint = Color(0xFFEDEDEB),
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }
            }

            HorizontalDivider(color = Color(0xFF26282C), thickness = 1.dp)

            // Zone 2: Framed rounded camera viewfinder (zero overlapping text/buttons)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 14.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(Color(0xFF0A0B0D))
                    .border(1.dp, Color(0xFF26282C), RoundedCornerShape(12.dp))
            ) {
                if (cameraError == null && lifecycleOwner != null) {
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        factory = { ctx ->
                            val previewView = PreviewView(ctx).apply {
                                scaleType = PreviewView.ScaleType.FILL_CENTER
                                implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                            }
                            val future = ProcessCameraProvider.getInstance(ctx)
                            future.addListener({
                                try {
                                    val provider = future.get()
                                    cameraProviderRef = provider

                                    val preview = Preview.Builder().build().also { p ->
                                        p.setSurfaceProvider(previewView.surfaceProvider)
                                    }

                                    val resSelector = ResolutionSelector.Builder()
                                        .setResolutionStrategy(
                                            ResolutionStrategy(
                                                AndroidSize(1280, 720),
                                                ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER
                                            )
                                        )
                                        .build()

                                    val analysis = ImageAnalysis.Builder()
                                        .setResolutionSelector(resSelector)
                                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                        .build()

                                    analysis.setAnalyzer(analysisExecutor) { imageProxy ->
                                        analyzeQrImage(
                                            imageProxy = imageProxy,
                                            scanLock = scanLock,
                                            onDecoded = { decoded ->
                                                if (QrFrameDecoder.isSvorrentPairingText(decoded)) {
                                                    if (scanLock.compareAndSet(false, true)) {
                                                        ContextCompat.getMainExecutor(ctx).execute {
                                                            hintText = "QR detected — linking device…"
                                                            onQrScanned(decoded)
                                                        }
                                                    }
                                                } else {
                                                    ContextCompat.getMainExecutor(ctx).execute {
                                                        hintText = "Not a Svorrent pairing QR — aim at the Devices QR code"
                                                    }
                                                }
                                            }
                                        )
                                    }

                                    provider.unbindAll()
                                    val cam = provider.bindToLifecycle(
                                        lifecycleOwner,
                                        CameraSelector.DEFAULT_BACK_CAMERA,
                                        preview,
                                        analysis
                                    )
                                    cameraRef = cam
                                    hasFlash = cam.cameraInfo.hasFlashUnit()
                                } catch (t: Throwable) {
                                    cameraError = t.message ?: "Could not start camera preview"
                                }
                            }, ContextCompat.getMainExecutor(ctx))

                            previewView
                        }
                    )

                    // Subtle centered corner reticle inside viewport
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        val frameSide = minOf(size.width, size.height) * 0.58f
                        val left = (size.width - frameSide) / 2f
                        val top = (size.height - frameSide) / 2f
                        val right = left + frameSide
                        val bottom = top + frameSide
                        val scrim = Color(0x73000000)

                        drawRect(scrim, Offset(0f, 0f), Size(size.width, top))
                        drawRect(scrim, Offset(0f, bottom), Size(size.width, size.height - bottom))
                        drawRect(scrim, Offset(0f, top), Size(left, frameSide))
                        drawRect(scrim, Offset(right, top), Size(size.width - right, frameSide))

                        val corner = 22.dp.toPx()
                        val stroke = 2.5.dp.toPx()
                        val bracket = Color(0xFFEDEDEB)

                        drawLine(bracket, Offset(left, top), Offset(left + corner, top), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(left, top), Offset(left, top + corner), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(right, top), Offset(right - corner, top), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(right, top), Offset(right, top + corner), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(left, bottom), Offset(left + corner, bottom), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(left, bottom), Offset(left, bottom - corner), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(right, bottom), Offset(right - corner, bottom), stroke, StrokeCap.Round)
                        drawLine(bracket, Offset(right, bottom), Offset(right, bottom - corner), stroke, StrokeCap.Round)
                    }
                } else {
                    Box(
                        modifier = Modifier.fillMaxSize().padding(24.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = cameraError ?: "Camera unavailable on this device",
                            color = Color(0xFFA3A4A8),
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center
                        )
                    }
                }
            }

            // Zone 3: Solid dark bottom panel with guaranteed clearance above Android nav bar
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0xFF121314))
                    .padding(start = 16.dp, end = 16.dp, top = 2.dp, bottom = 36.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                if (errorMessage != null) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(Color(0xFF17181A))
                            .border(1.dp, Color(0xFF34373D), RoundedCornerShape(8.dp))
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text(
                            text = "Could not pair",
                            color = Color(0xFFEDEDEB),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            text = errorMessage,
                            color = Color(0xFFA3A4A8),
                            fontSize = 12.sp,
                            lineHeight = 17.sp
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.End
                        ) {
                            Row(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(5.dp))
                                    .background(Color(0xFF1E2023))
                                    .border(1.dp, Color(0xFF34373D), RoundedCornerShape(5.dp))
                                    .clickable {
                                        hintText = "Point camera at the QR code in Svorrent -> Devices -> Link device"
                                        onClearError()
                                    }
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Icon(Icons.Outlined.Refresh, null, tint = Color(0xFFEDEDEB), modifier = Modifier.size(14.dp))
                                Text("Retry scan", color = Color(0xFFEDEDEB), fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            }
                        }
                    }
                } else {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(Color(0xFF17181A))
                            .border(1.dp, Color(0xFF26282C), RoundedCornerShape(8.dp))
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            text = if (isLinking) "QR detected — connecting via Wi-Fi or Direct P2P…" else hintText,
                            color = Color(0xFFA3A4A8),
                            fontSize = 12.sp,
                            textAlign = TextAlign.Center
                        )
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .background(Color(0xFF17181A))
                        .border(1.dp, Color(0xFF34373D), RoundedCornerShape(6.dp))
                        .clickable(onClick = onSwitchToManual)
                        .padding(vertical = 11.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Keyboard,
                        contentDescription = null,
                        tint = Color(0xFFEDEDEB),
                        modifier = Modifier.size(15.dp)
                    )
                    Spacer(modifier = Modifier.width(8.dp))
                    Text(
                        text = "Enter code manually",
                        color = Color(0xFFEDEDEB),
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
        }
    }
}

private fun analyzeQrImage(
    imageProxy: ImageProxy,
    scanLock: AtomicBoolean,
    onDecoded: (String) -> Unit
) {
    try {
        if (scanLock.get()) return
        val yPlane = imageProxy.planes.firstOrNull() ?: return
        val buffer = yPlane.buffer
        val raw = ByteArray(buffer.remaining())
        buffer.get(raw)
        val tight = QrFrameDecoder.extractTightLuminance(
            planeBytes = raw,
            width = imageProxy.width,
            height = imageProxy.height,
            rowStride = yPlane.rowStride,
            pixelStride = yPlane.pixelStride
        )
        val text = QrFrameDecoder.decodeLuminance(tight, imageProxy.width, imageProxy.height)
        if (!text.isNullOrBlank()) {
            onDecoded(text)
        }
    } catch (_: Throwable) {
    } finally {
        imageProxy.close()
    }
}
