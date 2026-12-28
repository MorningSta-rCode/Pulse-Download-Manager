package com.pulse.downloadmanager.engine

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.URL
import java.security.MessageDigest

/**
 * Pulse Sync bundle format v1, shared with desktop:
 *
 *   [8 bytes magic "PULSYNC1"][uint32 BE manifest length][manifest JSON]
 *   [range payloads concatenated in manifest order]
 *
 * The bundle is a single ordinary file so it travels through the existing
 * Pulse Share (LocalSend v2) approval/transfer flow. Only bytes already
 * downloaded are included; the receiver rebuilds its partial-download state
 * and requests only the missing ranges from the origin. Cookies and request
 * headers are deliberately not part of the format.
 */
data class PulseSyncRange(
    val start: Long,
    /** Exclusive end offset. */
    val end: Long,
    val sha256: String
) {
    val length: Long get() = end - start
}

data class PulseSyncManifest(
    val createdAt: Long,
    val sourcePlatform: String,
    val url: String,
    val fileName: String,
    val totalSize: Long,
    val etag: String? = null,
    val lastModified: String? = null,
    val ranges: List<PulseSyncRange> = emptyList()
) {
    val downloadedBytes: Long get() = ranges.sumOf { it.length }
}

data class PulseSyncPlannedSegment(
    val start: Long,
    /** Inclusive end offset, matching the Android Segment model. */
    val end: Long,
    val downloaded: Long,
    /** Manifest range backing this segment, when it is fully downloaded. */
    val range: PulseSyncRange? = null
)

object PulseSyncBundle {
    const val EXTENSION = ".pulse-sync"
    private const val MAGIC = "PULSYNC1"
    private const val MAX_MANIFEST_BYTES = 256 * 1024
    private const val MAX_RANGES = 1024
    private const val CHUNK = 64 * 1024

    fun isBundleFileName(name: String): Boolean = name.lowercase().endsWith(EXTENSION)

    fun bundleFileName(fileName: String): String = validateFileName(fileName) + EXTENSION

    private fun fail(message: String): Nothing =
        throw IOException("Invalid Pulse Sync bundle: $message")

    fun validateFileName(value: String): String {
        val name = value.trim()
        if (
            name.isBlank() || name == "." || name == ".." || name.length > 255 ||
            name.any { it in "\\/:*?\"<>|" || it.code < 0x20 || it.code == 0x7f } ||
            name.endsWith(".") || name.endsWith(" ")
        ) {
            fail("fileName is not a safe file name")
        }
        val stem = name.substringBefore('.').uppercase()
        if (stem.matches(Regex("CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]"))) {
            fail("fileName is a reserved device name")
        }
        return name
    }

    fun validateUrl(value: String): String {
        if (value.length > 8192) fail("url is too long")
        val parsed = try {
            URL(value)
        } catch (_: Exception) {
            fail("url is not a valid URL")
        }
        if (parsed.protocol != "http" && parsed.protocol != "https") {
            fail("only HTTP(S) downloads can be synced")
        }
        if (!parsed.userInfo.isNullOrBlank()) {
            fail("URLs with embedded credentials are not transferred")
        }
        return parsed.toString()
    }

    private fun longField(obj: JSONObject, field: String): Long {
        val raw = obj.opt(field) ?: fail("$field is missing")
        if (raw !is Number) fail("$field must be a number")
        val text = raw.toString()
        if (text.contains('.') || text.contains('e', ignoreCase = true)) {
            fail("$field must be an integer")
        }
        return try {
            text.toLong()
        } catch (_: Exception) {
            fail("$field is out of range")
        }
    }

    private fun optionalString(obj: JSONObject, field: String, maxLength: Int): String? {
        if (!obj.has(field) || obj.isNull(field)) return null
        val raw = obj.opt(field)
        if (raw !is String) fail("$field must be a string")
        val clean = raw.trim()
        if (clean.isBlank()) return null
        if (clean.length > maxLength || clean.any { it.code < 0x20 || it.code == 0x7f }) {
            fail("$field is too long or contains control characters")
        }
        return clean
    }

    fun parseManifest(obj: JSONObject): PulseSyncManifest {
        if (obj.optString("format") != "pulse-sync") fail("unknown format")
        if (longField(obj, "version") != 1L) fail("unsupported version")
        val sourcePlatform = obj.optString("sourcePlatform")
        if (sourcePlatform != "desktop" && sourcePlatform != "android") {
            fail("unknown source platform")
        }
        val createdAt = longField(obj, "createdAt")
        if (createdAt <= 0) fail("createdAt is invalid")
        val totalSize = longField(obj, "totalSize")
        if (totalSize <= 0) fail("totalSize must be positive")
        val rangesArray = obj.optJSONArray("ranges") ?: fail("ranges must be an array")
        if (rangesArray.length() > MAX_RANGES) fail("too many ranges")

        val ranges = mutableListOf<PulseSyncRange>()
        var previousEnd = 0L
        var downloaded = 0L
        for (i in 0 until rangesArray.length()) {
            val item = rangesArray.optJSONObject(i) ?: fail("range must be an object")
            val start = longField(item, "start")
            val end = longField(item, "end")
            val sha = item.optString("sha256")
            if (start < 0 || end <= start || end > totalSize) {
                fail("range bounds are outside the file")
            }
            if (start < previousEnd) fail("ranges overlap or are out of order")
            if (!sha.matches(Regex("[a-f0-9]{64}"))) fail("range sha256 is invalid")
            ranges.add(PulseSyncRange(start, end, sha))
            downloaded += end - start
            previousEnd = end
        }
        if (longField(obj, "downloadedBytes") != downloaded) {
            fail("downloadedBytes does not match the ranges")
        }
        return PulseSyncManifest(
            createdAt = createdAt,
            sourcePlatform = sourcePlatform,
            url = validateUrl(obj.optString("url")),
            fileName = validateFileName(obj.optString("fileName")),
            totalSize = totalSize,
            etag = optionalString(obj, "etag", 1024),
            lastModified = optionalString(obj, "lastModified", 128),
            ranges = ranges
        )
    }

    fun manifestJson(manifest: PulseSyncManifest): JSONObject {
        val ranges = JSONArray()
        manifest.ranges.forEach { range ->
            ranges.put(
                JSONObject()
                    .put("start", range.start)
                    .put("end", range.end)
                    .put("sha256", range.sha256)
            )
        }
        return JSONObject()
            .put("format", "pulse-sync")
            .put("version", 1)
            .put("createdAt", manifest.createdAt)
            .put("sourcePlatform", manifest.sourcePlatform)
            .put("url", validateUrl(manifest.url))
            .put("fileName", validateFileName(manifest.fileName))
            .put("totalSize", manifest.totalSize)
            .put("etag", manifest.etag ?: JSONObject.NULL)
            .put("lastModified", manifest.lastModified ?: JSONObject.NULL)
            .put("ranges", ranges)
            .put("downloadedBytes", manifest.downloadedBytes)
    }

    fun sha256Hex(digest: MessageDigest): String =
        digest.digest().joinToString("") { "%02x".format(it) }

    /** Hash exactly [length] bytes from [file] starting at [offset]. */
    fun hashFileSlice(file: File, offset: Long, length: Long): String {
        val digest = MessageDigest.getInstance("SHA-256")
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(offset)
            val buffer = ByteArray(CHUNK)
            var remaining = length
            while (remaining > 0) {
                val n = raf.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                if (n < 0) throw IOException("Partial download file ended early")
                digest.update(buffer, 0, n)
                remaining -= n
            }
        }
        return sha256Hex(digest)
    }

    data class RangeSource(val file: File, val offset: Long, val length: Long)

    /** Write header + range payloads. [sources] must align with manifest ranges. */
    fun writeBundle(outFile: File, manifest: PulseSyncManifest, sources: List<RangeSource>) {
        require(sources.size == manifest.ranges.size) { "Range sources do not match manifest" }
        val json = manifestJson(manifest).toString().toByteArray(Charsets.UTF_8)
        if (json.size > MAX_MANIFEST_BYTES) fail("manifest is too large")
        outFile.parentFile?.mkdirs()
        try {
            DataOutputStream(BufferedOutputStream(outFile.outputStream())).use { out ->
                out.write(MAGIC.toByteArray(Charsets.US_ASCII))
                out.writeInt(json.size)
                out.write(json)
                sources.forEach { source ->
                    RandomAccessFile(source.file, "r").use { raf ->
                        raf.seek(source.offset)
                        val buffer = ByteArray(CHUNK)
                        var remaining = source.length
                        while (remaining > 0) {
                            val n = raf.read(
                                buffer,
                                0,
                                minOf(buffer.size.toLong(), remaining).toInt()
                            )
                            if (n < 0) throw IOException("Partial download file ended early")
                            out.write(buffer, 0, n)
                            remaining -= n
                        }
                    }
                }
            }
        } catch (e: Exception) {
            outFile.delete()
            throw e
        }
    }

    data class ReadBundle(val manifest: PulseSyncManifest, val payloadOffset: Long)

    fun readBundle(file: File): ReadBundle {
        if (!file.isFile || file.length() < 12) fail("bundle is truncated")
        RandomAccessFile(file, "r").use { raf ->
            val magicBytes = ByteArray(8)
            raf.readFully(magicBytes)
            if (String(magicBytes, Charsets.US_ASCII) != MAGIC) fail("bundle magic does not match")
            val manifestLength = raf.readInt()
            if (manifestLength <= 0 || manifestLength > MAX_MANIFEST_BYTES) {
                fail("manifest length is invalid")
            }
            val jsonBytes = ByteArray(manifestLength)
            raf.readFully(jsonBytes)
            val manifest = try {
                parseManifest(JSONObject(String(jsonBytes, Charsets.UTF_8)))
            } catch (e: IOException) {
                throw e
            } catch (_: Exception) {
                fail("manifest is not valid JSON")
            }
            val payloadOffset = 12L + manifestLength
            val expectedSize = payloadOffset + manifest.downloadedBytes
            if (file.length() != expectedSize) {
                fail("expected $expectedSize bytes, received ${file.length()}")
            }
            return ReadBundle(manifest, payloadOffset)
        }
    }

    /**
     * Stream each range payload to [writeChunk] while verifying its SHA-256.
     * Throws on truncation or checksum mismatch; callers delete any partial
     * output so a corrupt bundle never becomes a resumable task.
     */
    fun extractRanges(
        file: File,
        read: ReadBundle,
        writeChunk: (PulseSyncRange, ByteArray, Int) -> Unit
    ) {
        BufferedInputStream(FileInputStream(file)).use { input ->
            skipFully(input, read.payloadOffset)
            val buffer = ByteArray(CHUNK)
            for (range in read.manifest.ranges) {
                val digest = MessageDigest.getInstance("SHA-256")
                var remaining = range.length
                while (remaining > 0) {
                    val n = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                    if (n < 0) fail("payload is truncated")
                    digest.update(buffer, 0, n)
                    writeChunk(range, buffer, n)
                    remaining -= n
                }
                if (sha256Hex(digest) != range.sha256) {
                    throw IOException(
                        "Pulse Sync bundle is corrupt: a downloaded range failed its checksum."
                    )
                }
            }
        }
    }

    private fun skipFully(input: InputStream, bytes: Long) {
        var remaining = bytes
        val buffer = ByteArray(CHUNK)
        while (remaining > 0) {
            val skipped = input.skip(remaining)
            if (skipped > 0) {
                remaining -= skipped
            } else {
                val n = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
                if (n < 0) fail("payload is truncated")
                remaining -= n
            }
        }
    }

    /**
     * Plan Android segments from downloaded ranges: downloaded intervals become
     * completed segments, missing intervals are split across at most
     * [maxMissingSegments] resumable segments.
     */
    fun planSegments(
        manifest: PulseSyncManifest,
        maxMissingSegments: Int
    ): List<PulseSyncPlannedSegment> {
        // Merge adjacent ranges for planning; payload extraction still uses
        // the original manifest ranges.
        val present = mutableListOf<PulseSyncRange>()
        for (range in manifest.ranges) {
            val last = present.lastOrNull()
            if (last != null && range.start == last.end) {
                present[present.lastIndex] = last.copy(end = range.end)
            } else {
                present.add(range)
            }
        }
        val missing = mutableListOf<Pair<Long, Long>>()
        var cursor = 0L
        for (range in present) {
            if (range.start > cursor) missing.add(cursor to range.start)
            cursor = maxOf(cursor, range.end)
        }
        if (cursor < manifest.totalSize) missing.add(cursor to manifest.totalSize)

        val budget = maxMissingSegments.coerceIn(1, 32)
        while (missing.isNotEmpty() && missing.size < budget) {
            var largest = -1
            var largestSize = 1L
            missing.forEachIndexed { index, (start, end) ->
                if (end - start > largestSize) {
                    largest = index
                    largestSize = end - start
                }
            }
            if (largest < 0) break
            val (start, end) = missing.removeAt(largest)
            val mid = start + (end - start) / 2
            missing.add(largest, mid to end)
            missing.add(largest, start to mid)
        }

        val planned = mutableListOf<PulseSyncPlannedSegment>()
        present.forEach { range ->
            planned.add(
                PulseSyncPlannedSegment(
                    start = range.start,
                    end = range.end - 1,
                    downloaded = range.length,
                    range = range
                )
            )
        }
        missing.forEach { (start, end) ->
            planned.add(PulseSyncPlannedSegment(start = start, end = end - 1, downloaded = 0L))
        }
        return planned.sortedBy { it.start }
    }

    fun validatorsMatch(
        expectedEtag: String?,
        expectedLastModified: String?,
        actualEtag: String?,
        actualLastModified: String?
    ): Boolean {
        fun normalizeEtag(value: String?): String =
            value.orEmpty().trim().removePrefix("W/").removeSurrounding("\"")
        val expected = normalizeEtag(expectedEtag)
        val actual = normalizeEtag(actualEtag)
        if (expected.isNotBlank() && actual.isNotBlank()) return expected == actual
        if (!expectedLastModified.isNullOrBlank() && !actualLastModified.isNullOrBlank()) {
            return expectedLastModified == actualLastModified
        }
        return true
    }
}
