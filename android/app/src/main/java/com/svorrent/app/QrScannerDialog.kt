package com.svorrent.app

import android.content.Context
import android.content.ContextWrapper
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Size as AndroidSize
import androidx.activity.compose.BackHandler
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

private tailrec fun Context.findLifecycleOwner(): LifecycleOwner? = when (this) {
    is LifecycleOwner -> this
    is ContextWrapper -> baseContext.findLifecycleOwner()
    else -> null
}

@Suppress("DEPRECATION")
private fun triggerQrScanFeedback(context: Context, playSound: Boolean, strong: Boolean) {
    runCatching {
        val vibrator: Vibrator? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val vm = context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
            vm?.defaultVibrator
        } else {
            context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
        if (vibrator != null && vibrator.hasVibrator()) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val effectId = if (strong) VibrationEffect.EFFECT_HEAVY_CLICK else VibrationEffect.EFFECT_CLICK
                vibrator.vibrate(VibrationEffect.createPredefined(effectId))
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createOneShot(if (strong) 48L else 28L, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                vibrator.vibrate(if (strong) 48L else 28L)
            }
        }
    }
    if (playSound) {
        runCatching {
            val tg = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 85)
            tg.startTone(ToneGenerator.TONE_PROP_ACK, 120)
            Handler(Looper.getMainLooper()).postDelayed({ runCatching { tg.release() } }, 240L)
        }
    }
}

@Composable
fun QrScannerDialog(
    isLinking: Boolean,
    linkedDeviceName: String? = null,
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
    var previewViewRef by remember { mutableStateOf<PreviewView?>(null) }
    var hasFlash by remember { mutableStateOf(false) }
    var torchOn by remember { mutableStateOf(false) }
    var captureLocked by remember { mutableStateOf(false) }
    var capturedDeviceName by remember { mutableStateOf<String?>(null) }
    var cameraBindNonce by remember { mutableIntStateOf(0) }
    var hintText by remember { mutableStateOf("Point camera at the QR code in Svorrent -> Devices -> Link device") }
    var cameraError by remember { mutableStateOf<String?>(null) }

    val isCapturedOrDone = captureLocked || isLinking || linkedDeviceName != null
    val isLinked = linkedDeviceName != null

    val lockProgress by animateFloatAsState(
        targetValue = if (isCapturedOrDone) 1f else 0f,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = Spring.StiffnessMediumLow),
        label = "qrLockProgress"
    )
    val rippleProgress by animateFloatAsState(
        targetValue = if (isCapturedOrDone) 1f else 0f,
        animationSpec = tween(durationMillis = 650, easing = FastOutSlowInEasing),
        label = "qrRippleProgress"
    )
    val badgeScale by animateFloatAsState(
        targetValue = if (isLinked) 1.08f else if (isCapturedOrDone) 1f else 0.5f,
        animationSpec = spring(dampingRatio = 0.62f, stiffness = Spring.StiffnessMedium),
        label = "qrBadgeScale"
    )
    val infinite = rememberInfiniteTransition(label = "qrScanEffects")
    val sweepFraction by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1750, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "qrSweep"
    )
    val spinnerAngle by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 950, easing = LinearEasing),
            repeatMode = RepeatMode.Restart
        ),
        label = "qrSpin"
    )

    fun bindCameraIfReady() {
        val pv = previewViewRef ?: return
        val owner = lifecycleOwner ?: return
        val future = ProcessCameraProvider.getInstance(context)
        future.addListener({
            try {
                val provider = future.get()
                cameraProviderRef = provider

                val preview = Preview.Builder().build().also { p ->
                    p.setSurfaceProvider(pv.surfaceProvider)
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
                                    ContextCompat.getMainExecutor(context).execute {
                                        // Instant Google Pay-style haptic + crisp scan sound + immediate camera stop
                                        triggerQrScanFeedback(context, playSound = true, strong = true)
                                        torchOn = false
                                        runCatching { cameraRef?.cameraControl?.enableTorch(false) }
                                        runCatching { cameraProviderRef?.unbindAll() }

                                        capturedDeviceName = runCatching {
                                            MeshProtocol.parsePairingInput(decoded).deviceName
                                        }.getOrNull()
                                        captureLocked = true
                                        hintText = "QR captured — you can lower your phone now"
                                        onQrScanned(decoded)
                                    }
                                }
                            } else {
                                ContextCompat.getMainExecutor(context).execute {
                                    hintText = "Not a Svorrent pairing QR — aim at the Devices QR code"
                                }
                            }
                        }
                    )
                }

                provider.unbindAll()
                val cam = provider.bindToLifecycle(
                    owner,
                    CameraSelector.DEFAULT_BACK_CAMERA,
                    preview,
                    analysis
                )
                cameraRef = cam
                hasFlash = cam.cameraInfo.hasFlashUnit()
            } catch (t: Throwable) {
                cameraError = t.message ?: "Could not start camera preview"
            }
        }, ContextCompat.getMainExecutor(context))
    }

    LaunchedEffect(linkedDeviceName) {
        if (linkedDeviceName != null) {
            triggerQrScanFeedback(context, playSound = false, strong = false)
        }
    }

    LaunchedEffect(errorMessage) {
        if (errorMessage != null) {
            captureLocked = false
            scanLock.set(true)
            runCatching { cameraProviderRef?.unbindAll() }
            triggerQrScanFeedback(context, playSound = false, strong = true)
        }
    }

    LaunchedEffect(cameraBindNonce) {
        if (cameraBindNonce > 0 && !isCapturedOrDone && errorMessage == null) {
            scanLock.set(false)
            bindCameraIfReady()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching { cameraRef?.cameraControl?.enableTorch(false) }
            runCatching { cameraProviderRef?.unbindAll() }
            runCatching { analysisExecutor.shutdown() }
        }
    }

    BackHandler(onBack = onDismiss)

    val statusText = when {
        linkedDeviceName != null -> "Linked $linkedDeviceName"
        isCapturedOrDone -> {
            val target = capturedDeviceName?.takeIf { it.isNotBlank() }
            if (target != null) "QR captured — linking $target… You can lower your phone"
            else "QR captured — linking device… You can lower your phone"
        }
        else -> hintText
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF121314))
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
                if (hasFlash && !isCapturedOrDone) {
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

        // Zone 2: Framed rounded camera viewfinder with Google Pay-style lock-on animation
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 14.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(Color(0xFF0A0B0D))
                .border(1.dp, Color(0xFF26282C), RoundedCornerShape(12.dp)),
            contentAlignment = Alignment.Center
        ) {
            if (cameraError == null && lifecycleOwner != null) {
                AndroidView(
                    modifier = Modifier
                        .fillMaxSize()
                        .alpha(1f - lockProgress * 0.78f),
                    factory = { ctx ->
                        PreviewView(ctx).apply {
                            scaleType = PreviewView.ScaleType.FILL_CENTER
                            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                            previewViewRef = this
                            bindCameraIfReady()
                        }
                    }
                )

                // Animated corner reticle, scan sweep beam, and expanding capture ripples
                Canvas(modifier = Modifier.fillMaxSize()) {
                    val baseSide = minOf(size.width, size.height) * 0.58f
                    val targetSide = 116.dp.toPx()
                    val frameSide = baseSide + (targetSide - baseSide) * lockProgress
                    val left = (size.width - frameSide) / 2f
                    val top = (size.height - frameSide) / 2f
                    val right = left + frameSide
                    val bottom = top + frameSide
                    val cx = size.width / 2f
                    val cy = size.height / 2f
                    val scrimAlpha = 0.45f + 0.28f * lockProgress
                    val scrim = Color.Black.copy(alpha = scrimAlpha)

                    drawRect(scrim, Offset(0f, 0f), Size(size.width, top))
                    drawRect(scrim, Offset(0f, bottom), Size(size.width, size.height - bottom))
                    drawRect(scrim, Offset(0f, top), Size(left, frameSide))
                    drawRect(scrim, Offset(right, top), Size(size.width - right, frameSide))

                    // Subtle scanning laser beam while looking for QR
                    if (!isCapturedOrDone && errorMessage == null) {
                        val pad = 16.dp.toPx()
                        val y = top + pad + (frameSide - pad * 2f) * sweepFraction
                        drawLine(
                            brush = Brush.horizontalGradient(
                                colors = listOf(Color.Transparent, Color(0xAAEDEDEB), Color.Transparent),
                                startX = left + pad,
                                endX = right - pad
                            ),
                            start = Offset(left + pad, y),
                            end = Offset(right - pad, y),
                            strokeWidth = 2.dp.toPx()
                        )
                    }

                    // Dual concentric ripple rings bursting outward on instant QR capture
                    if (isCapturedOrDone && rippleProgress < 0.99f) {
                        val r1 = (36.dp.toPx()) + (78.dp.toPx() * rippleProgress)
                        val r2 = (30.dp.toPx()) + (50.dp.toPx() * rippleProgress)
                        drawCircle(
                            color = Color(0xFFEDEDEB).copy(alpha = (1f - rippleProgress) * 0.45f),
                            radius = r1,
                            center = Offset(cx, cy),
                            style = Stroke(width = 2.dp.toPx())
                        )
                        drawCircle(
                            color = Color(0xFF5B8DEE).copy(alpha = (1f - rippleProgress) * 0.45f),
                            radius = r2,
                            center = Offset(cx, cy),
                            style = Stroke(width = 1.5.dp.toPx())
                        )
                    }

                    val corner = (22.dp.toPx()) - (4.dp.toPx() * lockProgress)
                    val stroke = 2.8.dp.toPx()
                    val bracket = if (isCapturedOrDone) Color(0xFF5B8DEE) else Color(0xFFEDEDEB)

                    drawLine(bracket, Offset(left, top), Offset(left + corner, top), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(left, top), Offset(left, top + corner), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(right, top), Offset(right - corner, top), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(right, top), Offset(right, top + corner), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(left, bottom), Offset(left + corner, bottom), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(left, bottom), Offset(left, bottom - corner), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(right, bottom), Offset(right - corner, bottom), stroke, StrokeCap.Round)
                    drawLine(bracket, Offset(right, bottom), Offset(right, bottom - corner), stroke, StrokeCap.Round)
                }

                // Centered captured / linking / linked confirmation emblem
                if (isCapturedOrDone) {
                    Box(
                        modifier = Modifier
                            .size(68.dp)
                            .scale(badgeScale),
                        contentAlignment = Alignment.Center
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .clip(CircleShape)
                                .background(Color(0xFF17181A))
                                .border(
                                    width = 2.dp,
                                    color = if (isLinked) Color(0xFFEDEDEB) else Color(0xFF34373D),
                                    shape = CircleShape
                                )
                        )
                        if (!isLinked) {
                            Canvas(modifier = Modifier.fillMaxSize()) {
                                drawArc(
                                    color = Color(0xFFEDEDEB),
                                    startAngle = spinnerAngle,
                                    sweepAngle = 110f,
                                    useCenter = false,
                                    style = Stroke(width = 2.5.dp.toPx(), cap = StrokeCap.Round)
                                )
                            }
                        }
                        Icon(
                            imageVector = Icons.Outlined.Check,
                            contentDescription = "Captured",
                            tint = Color(0xFFEDEDEB),
                            modifier = Modifier.size(28.dp)
                        )
                    }

                    // Caption positioned cleanly below the locked 116dp reticle box
                    Column(
                        modifier = Modifier
                            .align(Alignment.Center)
                            .padding(top = 186.dp, start = 20.dp, end = 20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(3.dp)
                    ) {
                        Text(
                            text = if (isLinked) "Device linked" else "QR captured",
                            color = Color(0xFFEDEDEB),
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center
                        )
                        val name = linkedDeviceName ?: capturedDeviceName
                        if (!name.isNullOrBlank()) {
                            Text(
                                text = if (isLinked) name else "Connecting to $name…",
                                color = Color(0xFFA3A4A8),
                                fontSize = 12.sp,
                                textAlign = TextAlign.Center
                            )
                        }
                        if (!isLinked) {
                            Text(
                                text = "You can lower your phone now",
                                color = Color(0xFF7D8088),
                                fontSize = 11.sp,
                                textAlign = TextAlign.Center
                            )
                        }
                    }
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

        // Zone 3: Solid dark bottom panel cleanly inside Scaffold's safe area (above Android 3-button nav bar)
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color(0xFF121314))
                .padding(start = 16.dp, end = 16.dp, top = 2.dp, bottom = 18.dp),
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
                                    captureLocked = false
                                    capturedDeviceName = null
                                    hintText = "Point camera at the QR code in Svorrent -> Devices -> Link device"
                                    onClearError()
                                    cameraBindNonce += 1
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
                        text = statusText,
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
