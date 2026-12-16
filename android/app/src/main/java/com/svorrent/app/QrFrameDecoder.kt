package com.svorrent.app

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader

/**
 * Pure-JVM QR frame luminance extractor and ZXing QR decoder.
 * Handles padded camera row strides (common on Samsung/Pixel sensors) and
 * tries both HybridBinarizer and GlobalHistogramBinarizer for backlit laptop screens.
 */
object QrFrameDecoder {
    private val decodeHints: Map<DecodeHintType, Any> = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to true,
        DecodeHintType.CHARACTER_SET to "UTF-8"
    )

    fun extractTightLuminance(
        planeBytes: ByteArray,
        width: Int,
        height: Int,
        rowStride: Int,
        pixelStride: Int = 1
    ): ByteArray {
        if (width <= 0 || height <= 0) return ByteArray(0)
        if (rowStride == width && pixelStride == 1 && planeBytes.size >= width * height) {
            return if (planeBytes.size == width * height) planeBytes else planeBytes.copyOf(width * height)
        }
        val out = ByteArray(width * height)
        var dstPos = 0
        for (row in 0 until height) {
            val rowStart = row * rowStride
            if (pixelStride == 1) {
                val copyLen = minOf(width, (planeBytes.size - rowStart).coerceAtLeast(0))
                if (copyLen > 0) {
                    System.arraycopy(planeBytes, rowStart, out, dstPos, copyLen)
                }
                dstPos += width
            } else {
                for (col in 0 until width) {
                    val srcIdx = rowStart + col * pixelStride
                    out[dstPos++] = if (srcIdx in planeBytes.indices) planeBytes[srcIdx] else 0
                }
            }
        }
        return out
    }

    fun decodeLuminance(yBytes: ByteArray, width: Int, height: Int): String? {
        if (width <= 0 || height <= 0 || yBytes.size < width * height) return null
        val source = PlanarYUVLuminanceSource(
            yBytes,
            width,
            height,
            0,
            0,
            width,
            height,
            false
        )
        val reader = QRCodeReader()

        // Pass 1: HybridBinarizer (best for uneven lighting & camera shadows)
        try {
            val res = reader.decode(BinaryBitmap(HybridBinarizer(source)), decodeHints)
            if (!res.text.isNullOrBlank()) return res.text
        } catch (_: Exception) {
        } finally {
            reader.reset()
        }

        // Pass 2: GlobalHistogramBinarizer (catches glossy/backlit laptop displays)
        try {
            val res = reader.decode(BinaryBitmap(GlobalHistogramBinarizer(source)), decodeHints)
            if (!res.text.isNullOrBlank()) return res.text
        } catch (_: Exception) {
        } finally {
            reader.reset()
        }

        return null
    }

    fun isSvorrentPairingText(raw: String?): Boolean {
        val text = raw?.trim() ?: return false
        if (!text.startsWith("svorrent://pair?") && !text.startsWith("SV1-")) return false
        return try {
            MeshProtocol.parsePairingInput(text)
            true
        } catch (_: Exception) {
            false
        }
    }
}
