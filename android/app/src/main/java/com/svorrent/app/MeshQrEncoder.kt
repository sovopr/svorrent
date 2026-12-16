package com.svorrent.app

import kotlin.math.abs
import kotlin.math.max

/**
 * Pure-Kotlin ISO/IEC 18004 QR Code encoder (Byte mode, ECC Level L, Versions 1-14).
 * Zero external dependencies; matches backend/lib/mesh-qr.js identically.
 */
data class QrMatrix(
    val version: Int,
    val size: Int,
    val mask: Int,
    val modules: Array<BooleanArray>
)

object MeshQrEncoder {
    private val gfExp = IntArray(512)
    private val gfLog = IntArray(256)

    init {
        var x = 1
        for (i in 0 until 255) {
            gfExp[i] = x
            gfLog[x] = i
            x = x shl 1
            if ((x and 0x100) != 0) x = x xor 0x11d
        }
        for (i in 255 until 512) {
            gfExp[i] = gfExp[i - 255]
        }
    }

    private fun gfMul(a: Int, b: Int): Int {
        if (a == 0 || b == 0) return 0
        return gfExp[gfLog[a] + gfLog[b]]
    }

    private fun rsGeneratorPoly(degree: Int): IntArray {
        var poly = intArrayOf(1)
        for (i in 0 until degree) {
            val next = IntArray(poly.size + 1)
            val factor = gfExp[i]
            for (j in poly.indices) {
                next[j] = next[j] xor poly[j]
                next[j + 1] = next[j + 1] xor gfMul(poly[j], factor)
            }
            poly = next
        }
        return poly
    }

    fun rsComputeRemainder(data: ByteArray, ecCount: Int): ByteArray {
        val gen = rsGeneratorPoly(ecCount)
        val rem = IntArray(ecCount)
        for (b in data) {
            val factor = (b.toInt() and 0xFF) xor rem[0]
            for (k in 0 until ecCount - 1) rem[k] = rem[k + 1]
            rem[ecCount - 1] = 0
            if (factor != 0) {
                for (j in 0 until ecCount) {
                    rem[j] = rem[j] xor gfMul(gen[j + 1], factor)
                }
            }
        }
        return ByteArray(ecCount) { rem[it].toByte() }
    }

    private data class VersionSpec(
        val ec: Int,
        val groups: List<Pair<Int, Int>>,
        val align: IntArray
    )

    private val versionSpecs = arrayOf<VersionSpec?>(
        null,
        VersionSpec(7, listOf(1 to 19), intArrayOf()),
        VersionSpec(10, listOf(1 to 34), intArrayOf(6, 18)),
        VersionSpec(15, listOf(1 to 55), intArrayOf(6, 22)),
        VersionSpec(20, listOf(1 to 80), intArrayOf(6, 26)),
        VersionSpec(26, listOf(1 to 108), intArrayOf(6, 30)),
        VersionSpec(18, listOf(2 to 68), intArrayOf(6, 34)),
        VersionSpec(20, listOf(2 to 78), intArrayOf(6, 22, 38)),
        VersionSpec(24, listOf(2 to 97), intArrayOf(6, 24, 42)),
        VersionSpec(30, listOf(2 to 116), intArrayOf(6, 26, 46)),
        VersionSpec(18, listOf(2 to 68, 2 to 69), intArrayOf(6, 28, 50)),
        VersionSpec(20, listOf(4 to 81), intArrayOf(6, 30, 54)),
        VersionSpec(24, listOf(2 to 92, 2 to 93), intArrayOf(6, 32, 58)),
        VersionSpec(26, listOf(4 to 107), intArrayOf(6, 34, 62)),
        VersionSpec(30, listOf(3 to 115, 1 to 116), intArrayOf(6, 26, 46, 66))
    )

    private fun totalDataCodewords(spec: VersionSpec): Int {
        var sum = 0
        for ((count, dc) in spec.groups) sum += count * dc
        return sum
    }

    private fun chooseVersion(byteLen: Int): Int {
        for (v in 1 until versionSpecs.size) {
            val spec = versionSpecs[v] ?: continue
            val headerBits = 4 + if (v <= 9) 8 else 16
            val capacity = (totalDataCodewords(spec) * 8 - headerBits) / 8
            if (byteLen <= capacity) return v
        }
        throw IllegalArgumentException("QR payload too large ($byteLen bytes, max 458)")
    }

    private fun buildCodewords(bytes: ByteArray, version: Int): ByteArray {
        val spec = versionSpecs[version]!!
        val maxData = totalDataCodewords(spec)
        val bits = ArrayList<Int>(maxData * 8)

        fun pushBits(value: Int, len: Int) {
            for (i in len - 1 downTo 0) bits.add((value ushr i) and 1)
        }

        pushBits(0b0100, 4) // Byte mode
        pushBits(bytes.size, if (version <= 9) 8 else 16)
        for (b in bytes) pushBits(b.toInt() and 0xFF, 8)

        val maxBits = maxData * 8
        val termLen = minOf(4, maxBits - bits.size)
        pushBits(0, termLen)
        while (bits.size % 8 != 0) bits.add(0)

        val dataBytes = ByteArray(maxData)
        var idx = 0
        var i = 0
        while (i < bits.size) {
            var b = 0
            for (j in 0 until 8) b = (b shl 1) or bits[i + j]
            dataBytes[idx++] = b.toByte()
            i += 8
        }
        val pad = byteArrayOf(0xEC.toByte(), 0x11.toByte())
        var padIdx = 0
        while (idx < maxData) {
            dataBytes[idx++] = pad[padIdx]
            padIdx = padIdx xor 1
        }

        val dataBlocks = ArrayList<ByteArray>()
        val ecBlocks = ArrayList<ByteArray>()
        var offset = 0
        for ((count, dc) in spec.groups) {
            for (k in 0 until count) {
                val block = dataBytes.copyOfRange(offset, offset + dc)
                offset += dc
                dataBlocks.add(block)
                ecBlocks.add(rsComputeRemainder(block, spec.ec))
            }
        }

        val out = ArrayList<Byte>()
        val maxBlockLen = dataBlocks.maxOf { it.size }
        for (pos in 0 until maxBlockLen) {
            for (block in dataBlocks) {
                if (pos < block.size) out.add(block[pos])
            }
        }
        for (pos in 0 until spec.ec) {
            for (ec in ecBlocks) out.add(ec[pos])
        }
        return out.toByteArray()
    }

    private class Grid(val size: Int) {
        val modules = Array(size) { BooleanArray(size) }
        val isFunc = Array(size) { BooleanArray(size) }

        fun setFunc(r: Int, c: Int, dark: Boolean) {
            if (r < 0 || c < 0 || r >= size || c >= size) return
            modules[r][c] = dark
            isFunc[r][c] = true
        }
    }

    private fun placeFinder(g: Grid, top: Int, left: Int) {
        for (dr in -1..7) {
            for (dc in -1..7) {
                val r = top + dr
                val c = left + dc
                if (r < 0 || c < 0 || r >= g.size || c >= g.size) continue
                val inOuter = dr in 0..6 && dc in 0..6
                val dark = inOuter && (
                    dr == 0 || dr == 6 || dc == 0 || dc == 6 ||
                        (dr in 2..4 && dc in 2..4)
                    )
                g.setFunc(r, c, dark)
            }
        }
    }

    private fun placeAlignment(g: Grid, centerR: Int, centerC: Int) {
        for (dr in -2..2) {
            for (dc in -2..2) {
                val dark = max(abs(dr), abs(dc)) != 1
                g.setFunc(centerR + dr, centerC + dc, dark)
            }
        }
    }

    private fun computeFormatBits(mask: Int): Int {
        val data = (0b01 shl 3) or (mask and 7)
        var rem = data shl 10
        for (i in 4 downTo 0) {
            if ((rem and (1 shl (i + 10))) != 0) rem = rem xor (0x537 shl i)
        }
        return ((data shl 10) or rem) xor 0x5412
    }

    private fun computeVersionBits(version: Int): Int {
        var rem = version shl 12
        for (i in 5 downTo 0) {
            if ((rem and (1 shl (i + 12))) != 0) rem = rem xor (0x1f25 shl i)
        }
        return (version shl 12) or rem
    }

    private fun drawFormatBits(g: Grid, mask: Int) {
        val bits = computeFormatBits(mask)
        val s = g.size
        for (i in 0..5) g.setFunc(8, i, ((bits ushr (14 - i)) and 1) == 1)
        g.setFunc(8, 7, ((bits ushr 8) and 1) == 1)
        g.setFunc(8, 8, ((bits ushr 7) and 1) == 1)
        g.setFunc(7, 8, ((bits ushr 6) and 1) == 1)
        for (i in 0..5) g.setFunc(5 - i, 8, ((bits ushr (5 - i)) and 1) == 1)

        for (i in 0..7) g.setFunc(8, s - 1 - i, ((bits ushr i) and 1) == 1)
        for (i in 0..6) g.setFunc(s - 1 - i, 8, ((bits ushr (14 - i)) and 1) == 1)
        g.setFunc(s - 8, 8, true)
    }

    private fun drawVersionBits(g: Grid, version: Int) {
        if (version < 7) return
        val bits = computeVersionBits(version)
        val s = g.size
        for (i in 0 until 18) {
            val dark = ((bits ushr i) and 1) == 1
            val a = i / 3
            val b = s - 11 + (i % 3)
            g.setFunc(a, b, dark)
            g.setFunc(b, a, dark)
        }
    }

    private fun maskCondition(mask: Int, r: Int, c: Int): Boolean = when (mask) {
        0 -> (r + c) % 2 == 0
        1 -> r % 2 == 0
        2 -> c % 3 == 0
        3 -> (r + c) % 3 == 0
        4 -> ((r / 2) + (c / 3)) % 2 == 0
        5 -> ((r * c) % 2) + ((r * c) % 3) == 0
        6 -> (((r * c) % 2) + ((r * c) % 3)) % 2 == 0
        7 -> (((r + c) % 2) + ((r * c) % 3)) % 2 == 0
        else -> false
    }

    private fun applyMask(g: Grid, mask: Int) {
        for (r in 0 until g.size) {
            for (c in 0 until g.size) {
                if (!g.isFunc[r][c] && maskCondition(mask, r, c)) {
                    g.modules[r][c] = !g.modules[r][c]
                }
            }
        }
    }

    private fun penaltyScore(g: Grid): Int {
        val s = g.size
        var penalty = 0
        for (r in 0 until s) {
            var runColor = g.modules[r][0]
            var runLen = 1
            for (c in 1 until s) {
                if (g.modules[r][c] == runColor) runLen++
                else {
                    if (runLen >= 5) penalty += 3 + (runLen - 5)
                    runColor = g.modules[r][c]
                    runLen = 1
                }
            }
            if (runLen >= 5) penalty += 3 + (runLen - 5)
        }
        for (c in 0 until s) {
            var runColor = g.modules[0][c]
            var runLen = 1
            for (r in 1 until s) {
                if (g.modules[r][c] == runColor) runLen++
                else {
                    if (runLen >= 5) penalty += 3 + (runLen - 5)
                    runColor = g.modules[r][c]
                    runLen = 1
                }
            }
            if (runLen >= 5) penalty += 3 + (runLen - 5)
        }
        for (r in 0 until s - 1) {
            for (c in 0 until s - 1) {
                val v = g.modules[r][c]
                if (v == g.modules[r][c + 1] && v == g.modules[r + 1][c] && v == g.modules[r + 1][c + 1]) {
                    penalty += 3
                }
            }
        }
        var darkCount = 0
        for (r in 0 until s) for (c in 0 until s) if (g.modules[r][c]) darkCount++
        val ratioDiff = abs((darkCount * 100) / (s * s) - 50)
        penalty += (ratioDiff / 5) * 10
        return penalty
    }

    fun encode(text: String): QrMatrix {
        val bytes = text.toByteArray(Charsets.UTF_8)
        val version = chooseVersion(bytes.size)
        val size = 17 + version * 4
        val codewords = buildCodewords(bytes, version)
        val g = Grid(size)

        placeFinder(g, 0, 0)
        placeFinder(g, 0, size - 7)
        placeFinder(g, size - 7, 0)

        for (i in 8 until size - 8) {
            g.setFunc(6, i, i % 2 == 0)
            g.setFunc(i, 6, i % 2 == 0)
        }

        val alignCoords = versionSpecs[version]!!.align
        for (r in alignCoords) {
            for (c in alignCoords) {
                val nearFinder = (r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9)
                if (!nearFinder) placeAlignment(g, r, c)
            }
        }

        drawFormatBits(g, 0)
        drawVersionBits(g, version)

        // Place data bits in zig-zag columns
        var bitIdx = 0
        val totalBits = codewords.size * 8
        var upward = true
        var right = size - 1
        while (right >= 1) {
            if (right == 6) right = 5
            for (vert in 0 until size) {
                val r = if (upward) size - 1 - vert else vert
                for (j in 0..1) {
                    val c = right - j
                    if (g.isFunc[r][c]) continue
                    val dark = if (bitIdx < totalBits) {
                        val b = ((codewords[bitIdx ushr 3].toInt() ushr (7 - (bitIdx and 7))) and 1) == 1
                        bitIdx++
                        b
                    } else false
                    g.modules[r][c] = dark
                }
            }
            upward = !upward
            right -= 2
        }

        var bestMask = 0
        var bestPenalty = Int.MAX_VALUE
        for (mask in 0..7) {
            applyMask(g, mask)
            drawFormatBits(g, mask)
            val p = penaltyScore(g)
            if (p < bestPenalty) {
                bestPenalty = p
                bestMask = mask
            }
            applyMask(g, mask)
        }
        applyMask(g, bestMask)
        drawFormatBits(g, bestMask)

        return QrMatrix(version = version, size = size, mask = bestMask, modules = g.modules)
    }
}
