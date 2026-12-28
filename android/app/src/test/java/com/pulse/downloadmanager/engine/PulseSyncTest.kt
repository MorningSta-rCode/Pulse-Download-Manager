package com.pulse.downloadmanager.engine

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

class PulseSyncTest {
    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }

    private fun manifest(data: ByteArray): PulseSyncManifest {
        val ranges = listOf(
            PulseSyncRange(0, 30, sha256(data.copyOfRange(0, 30))),
            PulseSyncRange(60, 80, sha256(data.copyOfRange(60, 80)))
        )
        return PulseSyncManifest(
            createdAt = 1_735_689_600_000,
            sourcePlatform = "desktop",
            url = "https://example.com/movie.mkv",
            fileName = "movie.mkv",
            totalSize = data.size.toLong(),
            etag = "\"abc123\"",
            ranges = ranges
        )
    }

    @Test
    fun manifestValidationRejectsUnsafeBundles() {
        val data = ByteArray(100) { it.toByte() }
        val good = PulseSyncBundle.manifestJson(manifest(data))
        assertEquals(50L, PulseSyncBundle.parseManifest(good).downloadedBytes)

        val traversal = JSONObject(good.toString()).put("fileName", "../movie.mkv")
        try {
            PulseSyncBundle.parseManifest(traversal)
            fail("path traversal must be rejected")
        } catch (_: Exception) {
            // expected
        }

        val credentials = JSONObject(good.toString())
            .put("url", "https://user:pass@example.com/movie.mkv")
        try {
            PulseSyncBundle.parseManifest(credentials)
            fail("embedded credentials must be rejected")
        } catch (_: Exception) {
            // expected
        }
    }

    @Test
    fun bundleRoundTripVerifiesRangeHashes() {
        val data = ByteArray(100) { (it * 3 % 251).toByte() }
        val manifest = manifest(data)
        val dir = Files.createTempDirectory("pulse-sync-test").toFile()
        try {
            val part = File(dir, "part")
            part.writeBytes(data)
            val bundle = File(dir, "movie.mkv.pulse-sync")
            PulseSyncBundle.writeBundle(
                bundle,
                manifest,
                manifest.ranges.map {
                    PulseSyncBundle.RangeSource(part, it.start, it.length)
                }
            )
            val read = PulseSyncBundle.readBundle(bundle)
            assertEquals(manifest, read.manifest)

            val reconstructed = ByteArray(data.size)
            var currentRange: PulseSyncRange? = null
            var offsetInRange = 0L
            PulseSyncBundle.extractRanges(bundle, read) { range, bytes, count ->
                if (range != currentRange) {
                    currentRange = range
                    offsetInRange = 0L
                }
                bytes.copyInto(
                    reconstructed,
                    (range.start + offsetInRange).toInt(),
                    0,
                    count
                )
                offsetInRange += count
            }
            assertArrayEquals(data.copyOfRange(0, 30), reconstructed.copyOfRange(0, 30))
            assertArrayEquals(data.copyOfRange(60, 80), reconstructed.copyOfRange(60, 80))

            val corrupt = File(dir, "corrupt.pulse-sync")
            val bytes = bundle.readBytes()
            bytes[bytes.lastIndex] = (bytes[bytes.lastIndex] + 1).toByte()
            corrupt.writeBytes(bytes)
            try {
                PulseSyncBundle.extractRanges(corrupt, PulseSyncBundle.readBundle(corrupt)) { _, _, _ -> }
                fail("corrupt payload must be rejected")
            } catch (_: Exception) {
                // expected
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun segmentPlanCoversFileAndKeepsDownloadedBytes() {
        val data = ByteArray(100) { it.toByte() }
        val planned = PulseSyncBundle.planSegments(manifest(data), maxMissingSegments = 4)
        assertEquals(0L, planned.first().start)
        assertEquals(99L, planned.last().end)
        for (i in 1 until planned.size) {
            assertEquals(planned[i - 1].end + 1, planned[i].start)
        }
        assertEquals(50L, planned.sumOf { it.downloaded })
        assertTrue(planned.count { it.downloaded == 0L } <= 4)
    }

    @Test
    fun validatorComparisonOnlyFailsOnConclusiveMismatch() {
        assertTrue(PulseSyncBundle.validatorsMatch("\"a\"", null, "W/\"a\"", null))
        assertFalse(PulseSyncBundle.validatorsMatch("\"a\"", null, "\"b\"", null))
        assertTrue(PulseSyncBundle.validatorsMatch("\"a\"", null, null, null))
    }
}
