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
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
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
    var statusText by remember { mutableStateOf("Point camera at the QR code on Svorrent desktop") }
    var cameraError by remember { mutableStateOf<String?>(null) }

    // Allow re-scanning if pairing failed and dialog stayed open
    LaunchedEffect(isLinking) {
        if (!isLinking) {
            scanLock.set(false)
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
            dismissOnBackPress = true,
            dismissOnClickOutside = false
        )
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color(0xFF0B0C0E))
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
                                                        statusText = "QR detected — linking device…"
                                                        onQrScanned(decoded)
                                                    }
                                                }
                                            } else {
                                                ContextCompat.getMainExecutor(ctx).execute {
                                                    statusText = "Not a Svorrent pairing QR — aim at the Devices QR code"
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
            } else {
                Box(
                    modifier = Modifier.fillMaxSize().padding(28.dp),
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

            // Crisp monochrome corner-bracket viewfinder reticle
            Canvas(modifier = Modifier.fillMaxSize()) {
                val frameSide = minOf(size.width, size.height) * 0.68f
                val left = (size.width - frameSide) / 2f
                val top = (size.height - frameSide) / 2f
                val right = left + frameSide
                val bottom = top + frameSide
                val scrim = Color(0x99000000)

                // Dark scrim outside the reticle
                drawRect(scrim, Offset(0f, 0f), androidx.compose.ui.geometry.Size(size.width, top))
                drawRect(scrim, Offset(0f, bottom), androidx.compose.ui.geometry.Size(size.width, size.height - bottom))
                drawRect(scrim, Offset(0f, top), androidx.compose.ui.geometry.Size(left, frameSide))
                drawRect(scrim, Offset(right, top), androidx.compose.ui.geometry.Size(size.width - right, frameSide))

                val corner = 26.dp.toPx()
                val stroke = 3.dp.toPx()
                val bracket = Color(0xFFEDEDEB)

                // Top-left
                drawLine(bracket, Offset(left, top), Offset(left + corner, top), stroke, StrokeCap.Round)
                drawLine(bracket, Offset(left, top), Offset(left, top + corner), stroke, StrokeCap.Round)
                // Top-right
                drawLine(bracket, Offset(right, top), Offset(right - corner, top), stroke, StrokeCap.Round)
                drawLine(bracket, Offset(right, top), Offset(right, top + corner), stroke, StrokeCap.Round)
                // Bottom-left
                drawLine(bracket, Offset(left, bottom), Offset(left + corner, bottom), stroke, StrokeCap.Round)
                drawLine(bracket, Offset(left, bottom), Offset(left, bottom - corner), stroke, StrokeCap.Round)
                // Bottom-right
                drawLine(bracket, Offset(right, bottom), Offset(right - corner, bottom), stroke, StrokeCap.Round)
                drawLine(bracket, Offset(right, bottom), Offset(right, bottom - corner), stroke, StrokeCap.Round)
            }

            // Top bar: Title + Flash toggle + Close
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .align(Alignment.TopCenter)
                    .statusBarsPadding()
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
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (hasFlash) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(Color(0xCC17181A))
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
                            .background(Color(0xCC17181A))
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

            // Bottom bar: Guidance + manual entry fallback
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp, vertical = 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Text(
                    text = if (isLinking) "Linking device…" else statusText,
                    color = Color(0xFFEDEDEB),
                    fontSize = 13.sp,
                    textAlign = TextAlign.Center
                )
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .background(Color(0xDD17181A))
                        .border(1.dp, Color(0xFF34373D), RoundedCornerShape(6.dp))
                        .clickable(onClick = onSwitchToManual)
                        .padding(horizontal = 14.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp)
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Keyboard,
                        contentDescription = null,
                        tint = Color(0xFFEDEDEB),
                        modifier = Modifier.size(15.dp)
                    )
                    Text(
                        text = "Enter code manually",
                        color = Color(0xFFEDEDEB),
                        fontSize = 12.5.sp,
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
