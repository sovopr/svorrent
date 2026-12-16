package com.svorrent.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class SvorrentFeaturesTest {

    @Test
    fun testSearchFilterHelperQualityTagsSourceAndCounts() {
        val sample = listOf(
            SearchResultItem(
                id = "1",
                title = "Dune Part Two 2024 2160p BluRay Remux HEVC DV HDR10",
                sizeBytes = 60L * 1024L * 1024L * 1024L,
                sizeFormatted = "60.0 GB",
                seeds = 120,
                leechers = 15,
                provider = "extto.org",
                infoHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                magnet = "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
            ),
            SearchResultItem(
                id = "2",
                title = "Dune Part Two 2024 1080p WEB-DL x265 HEVC",
                sizeBytes = 4L * 1024L * 1024L * 1024L,
                sizeFormatted = "4.0 GB",
                seeds = 350,
                leechers = 40,
                provider = "ThePirateBay",
                infoHash = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                magnet = "magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
            ),
            SearchResultItem(
                id = "3",
                title = "Dune Part Two 2024 720p WEBRip x264",
                sizeBytes = 1500L * 1024L * 1024L,
                sizeFormatted = "1.5 GB",
                seeds = 80,
                leechers = 10,
                provider = "1337x",
                infoHash = "cccccccccccccccccccccccccccccccccccccccc",
                magnet = "magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc"
            )
        )

        val counts = SearchFilterHelper.getFilterCounts(sample)
        assertEquals(3, counts.qualityCounts["all"])
        assertEquals(1, counts.qualityCounts["4k"])
        assertEquals(1, counts.qualityCounts["1080p"])
        assertEquals(1, counts.qualityCounts["720p"])
        assertTrue(counts.availableQualities["4k"] == true)
        assertTrue(counts.availableQualities["1080p"] == true)
        assertFalse(counts.availableQualities["sd"] == true)
        assertEquals(2, counts.tagCounts["hevc"])
        assertEquals(1, counts.tagCounts["remux"])

        val filtered = SearchFilterHelper.filterResults(
            results = sample,
            source = "all",
            quality = "4k",
            tags = setOf("remux", "hdr", "dv", "hevc")
        )
        assertEquals(1, filtered.size)
        assertEquals("1", filtered[0].id)

        val sourceOnly = SearchFilterHelper.filterResults(sample, source = "ThePirateBay")
        assertEquals(1, sourceOnly.size)
        assertEquals("2", sourceOnly[0].id)

        assertEquals(
            "Dune Part Two 2024",
            SearchFilterHelper.cleanReleaseSearchQuery("[Group] Dune.Part.Two.2024.2160p.WEB-DL.x265-GRP")
        )
    }

    @Test
    fun testDownloadHistoryStorePersistenceAndMatching() {
        val tmpDir = Files.createTempDirectory("svorrent_hist_test").toFile()
        try {
            val historyFile = File(tmpDir, "download-history.json")
            val store = DownloadHistoryStore(historyFile)
            val hash = "0123456789abcdef0123456789abcdef01234567"
            val title = "Interstellar.2014.1080p.BluRay.x264"
            val sizeBytes = 2_000L * 1024L * 1024L

            assertTrue(store.record(hash, title, "magnet:?xt=urn:btih:$hash", sizeBytes, nowMs = 1700000000000L))
            assertTrue(historyFile.exists())
            assertTrue(store.has(infoHash = hash.uppercase()))
            assertTrue(store.has(title = "Interstellar 2014 1080p BluRay x264", sizeBytes = sizeBytes))
            assertFalse(store.has(title = "Interstellar 2014 1080p BluRay x264", sizeBytes = 900L * 1024L * 1024L))

            // Reload from persisted JSON file into a fresh store instance
            val reloaded = DownloadHistoryStore(historyFile)
            assertTrue(reloaded.has(infoHash = hash))
            val entry = reloaded.get(hash)
            assertNotNull(entry)
            assertEquals(title, entry?.name)
            assertEquals(1, reloaded.getAll().size)

            assertTrue(reloaded.delete(hash))
            assertFalse(reloaded.has(infoHash = hash))
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun testDiscoverParsersAndPosterAllowlist() {
        assertTrue(DiscoverRepository.isAllowedPosterUrl("https://is1-ssl.mzstatic.com/image/thumb/a/240x360bb.webp"))
        assertTrue(DiscoverRepository.isAllowedPosterUrl("https://s4.anilist.co/file/anilistcdn/media/anime/cover/medium/1.jpg"))
        assertTrue(DiscoverRepository.isAllowedPosterUrl("https://m.media-amazon.com/images/M/test._V1_UX240_.jpg"))
        assertFalse(DiscoverRepository.isAllowedPosterUrl("http://m.media-amazon.com/images/M/insecure.jpg"))
        assertFalse(DiscoverRepository.isAllowedPosterUrl("https://user:pass@mzstatic.com/a.webp"))
        assertFalse(DiscoverRepository.isAllowedPosterUrl("https://169.254.169.254/latest/meta-data/"))

        val exttoHtml = """
            <table><tbody>
              <tr>
                <td><a href="/post-detail/abc123/Dune-2024/">Dune.Part.Two.2024.1080p.WEB-DL</a> <a href="/imdb-detail/tt15239678/">IMDb</a></td>
                <td><span class="add-block">Size</span><span>4.2 GB</span></td>
                <td class="nowrap-td hide-on-mob"><div class="add-block-wrapper"><span>5 hours ago</span></div></td>
                <td><span class="text-success">1,250</span><span class="text-danger">310</span></td>
              </tr>
              <tr>
                <td><a href="/post-detail/bad/${'$'}{template}/">${'$'}{title}</a></td>
              </tr>
            </tbody></table>
        """.trimIndent()
        val exttoRows = DiscoverRepository.parseExttoTrendingHtml(exttoHtml)
        assertEquals(1, exttoRows.size)
        assertEquals("Dune.Part.Two.2024.1080p.WEB-DL", exttoRows[0].title)
        assertEquals("5 hours ago", exttoRows[0].age)
        assertEquals(1250, exttoRows[0].seeds)
        assertEquals(310, exttoRows[0].leechers)
        assertEquals("tt15239678", exttoRows[0].imdbId)

        val appleJson = """
            {
              "feed": {
                "entry": [
                  {
                    "id": { "attributes": { "im:id": "999" } },
                    "im:name": { "label": "Arrival (2016)" },
                    "im:releaseDate": { "label": "2016-11-11T00:00:00-08:00" },
                    "category": { "attributes": { "label": "Sci-Fi" } },
                    "summary": { "label": "First contact linguistics thriller." },
                    "im:image": [{ "label": "https://is1-ssl.mzstatic.com/image/thumb/100x100bb.png" }]
                  }
                ]
              }
            }
        """.trimIndent()
        val appleCards = DiscoverRepository.parseAppleSpotlightFeed(appleJson, "movies")
        assertEquals(1, appleCards.size)
        assertEquals("Arrival 2016", appleCards[0].searchQuery)
        assertTrue(appleCards[0].poster.endsWith("/240x360bb.webp"))

        val aniJson = """
            {
              "data": {
                "Page": {
                  "media": [
                    { "id": 1, "isAdult": true, "title": { "english": "Skipped Adult" }, "coverImage": { "large": "https://s4.anilist.co/a.jpg" } },
                    { "id": 2, "isAdult": false, "seasonYear": 2025, "genres": ["Action", "Fantasy"], "title": { "english": "Solo Leveling: Season 2" }, "coverImage": { "large": "https://s4.anilist.co/b.jpg" } }
                  ]
                }
              }
            }
        """.trimIndent()
        val aniCards = DiscoverRepository.parseAniListSpotlight(aniJson)
        assertEquals(1, aniCards.size)
        assertEquals("Solo Leveling", aniCards[0].searchQuery)
    }

    @Test
    fun testMultiSourceRankingAndKnabenParsing() {
        val hashA = "1111111111111111111111111111111111111111"
        val knabenJson = """
            {
              "hits": [
                {
                  "id": "k1",
                  "trackerId": "1337x",
                  "category": "Movies HD",
                  "title": "Sinners.2025.1080p.WEB-DL.DDP5.1.H264",
                  "bytes": 3221225472,
                  "liveSeeders": 920,
                  "livePeers": 140,
                  "hash": "$hashA",
                  "date": "2025-05-01T12:00:00Z"
                }
              ]
            }
        """.trimIndent()
        val knabenItems = SearchRepository.parseKnabenHits(knabenJson)
        assertEquals(1, knabenItems.size)
        assertEquals("1337x", knabenItems[0].provider)
        assertEquals(hashA, knabenItems[0].infoHash)
        assertEquals(920, knabenItems[0].seeds)
        assertTrue(knabenItems[0].age.isNotEmpty())

        val nsfwItem = knabenItems[0].copy(id = "nsfw", title = "Bad NSFW Playboy XXX Release 1080p", infoHash = "2222222222222222222222222222222222222222")
        val camItem = knabenItems[0].copy(id = "cam", title = "Sinners 2025 1080p HDCAM Line Audio", infoHash = "3333333333333333333333333333333333333333", seeds = 950)
        val ranked = DiscoverRepository.rankMultiSourceTrending(
            batches = listOf(
                "extto" to listOf(knabenItems[0].copy(magnet = "", infoHash = "", provider = "extto.org")),
                "knaben" to listOf(knabenItems[0], nsfwItem, camItem)
            ),
            catKey = "movies",
            winKey = "7D"
        )
        assertFalse(ranked.any { it.id == "nsfw" })
        // Verified WEB-DL merges magnet from Knaben with extto editorial boost and outranks HDCAM
        assertEquals(hashA, ranked.first().infoHash)
        assertTrue(ranked.first().magnet.startsWith("magnet:?xt=urn:btih:"))
    }

    @Test
    fun testReconcileHelperManualDeletionAndGuards() {
        val baseDir = Files.createTempDirectory("svorrent_reconcile_test").toFile()
        try {
            val movieDir = File(baseDir, "Oppenheimer.2023.1080p")
            movieDir.mkdirs()
            val movieFile = File(movieDir, "Oppenheimer.mkv")
            movieFile.writeText("video-bytes")

            val presentRecord = TrackedDiskRecord(
                infoHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                name = "Oppenheimer.2023.1080p",
                savePath = baseDir.absolutePath,
                relativePaths = listOf("Oppenheimer.2023.1080p/Oppenheimer.mkv"),
                hadFilesOnDisk = true,
                done = true
            )
            assertFalse(ReconcileHelper.shouldRemoveTorrentForMissingFiles(presentRecord, baseDir))

            // Manually delete the video file from disk -> should trigger removal cleanly
            assertTrue(movieFile.delete())
            assertTrue(ReconcileHelper.shouldRemoveTorrentForMissingFiles(presentRecord, baseDir))

            // Unstarted magnet (never had files on disk and not done) -> never falsely remove
            val unstartedRecord = presentRecord.copy(hadFilesOnDisk = false, done = false)
            assertFalse(ReconcileHelper.shouldRemoveTorrentForMissingFiles(unstartedRecord, baseDir))

            // Unmounted base folder -> protect external storage downloads
            val unmountedDir = File(baseDir, "nonexistent_sd_mount")
            val unmountedRecord = presentRecord.copy(savePath = unmountedDir.absolutePath)
            assertFalse(ReconcileHelper.shouldRemoveTorrentForMissingFiles(unmountedRecord, baseDir))

            // Path traversal blocked
            assertNull(ReconcileHelper.resolveWithinBase(baseDir, "../../etc/passwd"))

            // Leftover empty directory cleanup keeps baseDir intact
            ReconcileHelper.deleteLeftoverPaths(presentRecord, baseDir)
            assertFalse(movieDir.exists())
            assertTrue(baseDir.exists())
        } finally {
            baseDir.deleteRecursively()
        }
    }

    @Test
    fun testBitSearchFixSafetyClassificationSpecsAndTitleSearch() {
        val hash = "cd327245a48bfdad3cd8f568456361c169a27b56"
        val bitSearchHtml = """
            <div class="torrent-result-card">
              <h3><a href="/torrent/123">Godzilla.Minus.Zero.2026.TS.1080p.mkv</a></h3>
              <div class="torrent-result-meta">
                <span><i class="fas fa-download"></i><span>4.59 GB</span></span>
                <span><i class="fas fa-calendar"></i><span>11/18/2026</span></span>
              </div>
              <div class="torrent-result-meta">
                <span class="text-green-600"><i class="fas fa-arrow-up"></i><span class="font-medium"><span data-swarm-id="123" data-swarm-field="seeders">4</span></span><span>seeders</span></span>
                <span class="text-red-600"><i class="fas fa-arrow-down"></i><span class="font-medium"><span data-swarm-id="123" data-swarm-field="leechers">18</span></span><span>leechers</span></span>
                <span class="text-blue-600"><i class="fas fa-download"></i><span class="font-medium">3037</span><span>downloads</span></span>
              </div>
              <a href="magnet:?xt=urn:btih:${hash.uppercase()}&amp;xt=urn:btih:$hash&amp;dn=Godzilla&amp;tr=DHT&amp;tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce">Magnet</a>
            </div>
        """.trimIndent()

        val nowMs = java.text.SimpleDateFormat("MM/dd/yyyy", java.util.Locale.US).apply {
            timeZone = java.util.TimeZone.getTimeZone("UTC")
        }.parse("11/25/2026")!!.time
        val parsed = SearchRepository.parseBitSearchHtml(bitSearchHtml, nowMs)
        assertEquals(1, parsed.size)
        assertEquals(4, parsed[0].seeds)
        assertEquals(18, parsed[0].leechers)
        assertEquals("7 days ago", parsed[0].age)
        assertFalse(parsed[0].magnet.contains("tr=DHT"))

        // Malware & cross-provider alias filtering + dead swarm removal
        val sharedMalwareHash = "2eff0f5e5b000000000000000000000000000001"
        val healthyHash = "1111111111111111111111111111111111111111"
        val deadHash = "2222222222222222222222222222222222222222"
        val raw = listOf(
            SearchResultItem(
                id = sharedMalwareHash,
                title = "Godzilla Minus Zero 2026 1080p HD h264- ETHEL",
                sizeBytes = 1_800_000_000L,
                sizeFormatted = "1.8 GB",
                seeds = 69,
                leechers = 700,
                provider = "extto.org",
                infoHash = sharedMalwareHash,
                magnet = "magnet:?xt=urn:btih:$sharedMalwareHash"
            ),
            SearchResultItem(
                id = sharedMalwareHash,
                title = "Godzilla Minus Zero 2026 1080p HD h264- ETHEL.exe",
                sizeBytes = 1_800_000_000L,
                sizeFormatted = "1.8 GB",
                seeds = 61,
                leechers = 600,
                provider = "Torrents.csv",
                infoHash = sharedMalwareHash,
                magnet = "magnet:?xt=urn:btih:$sharedMalwareHash"
            ),
            SearchResultItem(
                id = deadHash,
                title = "Godzilla Minus Zero 2026 1080p BluRay x264",
                sizeBytes = 4_000_000_000L,
                sizeFormatted = "4.0 GB",
                seeds = 2905,
                leechers = 2905,
                provider = "BitSearch",
                infoHash = deadHash,
                magnet = "magnet:?xt=urn:btih:$deadHash"
            ),
            SearchResultItem(
                id = healthyHash,
                title = "Godzilla Minus Zero 2026 1080p WEB-DL HEVC",
                sizeBytes = 3_500_000_000L,
                sizeFormatted = "3.5 GB",
                seeds = 315,
                leechers = 120,
                provider = "extto.org",
                infoHash = healthyHash,
                magnet = "magnet:?xt=urn:btih:$healthyHash"
            )
        )
        val liveMap = mapOf(
            sharedMalwareHash to LiveSwarmStats(liveSeeds = 65, livePeers = 737, trackersResponded = 4),
            deadHash to LiveSwarmStats(liveSeeds = 0, livePeers = 0, trackersResponded = 4),
            healthyHash to LiveSwarmStats(liveSeeds = 275, livePeers = 110, trackersResponded = 4)
        )
        val ranked = SearchRepository.deduplicateAndRank(
            rawResults = raw,
            lowerQuery = "godzilla minus zero",
            queryTokens = listOf("godzilla", "minus", "zero"),
            liveStatsMap = liveMap,
            dropDeadAndFake = true
        )
        assertEquals(1, ranked.size)
        assertEquals(healthyHash, ranked[0].infoHash)
        assertEquals(275, ranked[0].seeds)
        assertTrue(ranked[0].liveVerified)

        // Release specs, CAM detection, and direct torrent query detection
        assertEquals(listOf("CAM / TS", "1080p", "HEVC"), SearchFilterHelper.extractReleaseSpecs("Godzilla.2026.TS.1080p.HEVC.mkv"))
        assertFalse(SearchFilterHelper.isDirectTorrentQuery("godzilla"))
        assertTrue(SearchFilterHelper.isDirectTorrentQuery("godzilla 1080p web-dl"))
        assertTrue(SearchFilterHelper.isDirectTorrentQuery("ubuntu 24.04"))

        // IMDb title poster search parsing
        val imdbJson = """
            {
              "d": [
                { "id": "tt32561550", "l": "Godzilla x Kong: Supernova", "y": 2027, "q": "feature", "s": "Sam Neill", "i": { "imageUrl": "https://m.media-amazon.com/images/M/a._V1_.jpg" } },
                { "id": "tt23289160", "l": "Godzilla Minus One", "y": 2023, "q": "feature", "s": "Minami Hamabe", "i": { "imageUrl": "https://m.media-amazon.com/images/M/b._V1_.jpg" } },
                { "id": "tt9999999", "l": "Godzilla Game", "y": 2015, "qid": "videoGame", "i": { "imageUrl": "https://m.media-amazon.com/images/M/c._V1_.jpg" } }
              ]
            }
        """.trimIndent()
        val cards = DiscoverRepository.parseImdbTitleSearch(imdbJson, "godzilla", limit = 12, currentYear = 2026)
        assertEquals(2, cards.size)
        assertEquals("Godzilla Minus One", cards[0].title)
        assertEquals("Godzilla Minus One 2023", cards[0].searchQuery)
        assertEquals("Godzilla x Kong: Supernova", cards[1].title)
    }

    @Test
    fun testTrackerScrapeClientBep15LoopbackUdp() {
        val h1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        val h2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        val server = java.net.DatagramSocket(0, java.net.InetAddress.getByName("127.0.0.1"))
        val port = server.localPort
        val worker = Thread {
            val buf = ByteArray(1500)
            while (!server.isClosed) {
                try {
                    val pkt = java.net.DatagramPacket(buf, buf.size)
                    server.receive(pkt)
                    if (pkt.length < 16) continue
                    val bb = java.nio.ByteBuffer.wrap(pkt.data, 0, pkt.length).order(java.nio.ByteOrder.BIG_ENDIAN)
                    bb.long // protocolId or connId
                    val action = bb.int
                    val txId = bb.int
                    if (action == 0) {
                        val res = java.nio.ByteBuffer.allocate(16).order(java.nio.ByteOrder.BIG_ENDIAN)
                        res.putInt(0)
                        res.putInt(txId)
                        res.putLong(0x0102030405060708L)
                        val arr = res.array()
                        server.send(java.net.DatagramPacket(arr, arr.size, pkt.address, pkt.port))
                    } else if (action == 2) {
                        val count = (pkt.length - 16) / 20
                        val res = java.nio.ByteBuffer.allocate(8 + count * 12).order(java.nio.ByteOrder.BIG_ENDIAN)
                        res.putInt(2)
                        res.putInt(txId)
                        for (i in 0 until count) {
                            val seeds = if (i == 0) 88 else 0
                            val peers = if (i == 0) 14 else 0
                            res.putInt(seeds)
                            res.putInt(200)
                            res.putInt(peers)
                        }
                        val arr = res.array()
                        server.send(java.net.DatagramPacket(arr, arr.size, pkt.address, pkt.port))
                    }
                } catch (_: Throwable) {
                    break
                }
            }
        }.apply { isDaemon = true; start() }

        try {
            val res = TrackerScrapeClient.scrapeSingleTrackerBlocking(
                UdpScrapeTracker("udp://127.0.0.1:$port/announce", "127.0.0.1", port),
                listOf(h1, h2),
                timeoutMs = 1500
            )
            assertNotNull(res)
            assertEquals(88, res!![h1]?.seeds)
            assertEquals(14, res[h1]?.peers)
            assertEquals(0, res[h2]?.seeds)
        } finally {
            server.close()
            worker.join(300)
        }
    }
}
