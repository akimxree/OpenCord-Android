package com.opencord.desktop

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Rect
import android.media.Image
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer

/** Used only by a projection ImageReader's worker. Reuse heavy pixel buffers. */
internal class ProjectionFrameEncoder : AutoCloseable {
  private class JpegBuffer : ByteArrayOutputStream(64 * 1024) {
    fun encoded(): String = Base64.encodeToString(buf, 0, count, Base64.NO_WRAP)
  }

  private var pixels: Bitmap? = null
  private var cropped: Bitmap? = null
  private var packed: ByteBuffer? = null
  private val jpeg = JpegBuffer()
  private val src = Rect()
  private val dst = Rect()

  fun encode(image: Image): String {
    val width = image.width
    val height = image.height
    val plane = image.planes[0]
    check(plane.pixelStride == 4 && width > 0 && height > 0)
    val sourceBuffer = plane.buffer
    val rowWidth = width * plane.pixelStride
    val paddedWidth = plane.rowStride / plane.pixelStride
    // Android permits the final row to omit its trailing padding.
    val fullPadding = sourceBuffer.remaining() >= plane.rowStride.toLong() * height
    val bitmapWidth = if (fullPadding) paddedWidth else width
    var bitmap = pixels
    if (bitmap == null || bitmap.width != bitmapWidth || bitmap.height != height) {
      bitmap?.recycle()
      bitmap = Bitmap.createBitmap(bitmapWidth, height, Bitmap.Config.ARGB_8888)
      pixels = bitmap
    }
    if (fullPadding) bitmap.copyPixelsFromBuffer(sourceBuffer)
    else {
      val required = rowWidth * height
      var buffer = packed
      if (buffer == null || buffer.capacity() < required) {
        buffer = ByteBuffer.allocateDirect(required)
        packed = buffer
      }
      buffer.clear()
      val start = sourceBuffer.position()
      for (row in 0 until height) {
        val rowBuffer = sourceBuffer.duplicate()
        rowBuffer.position(start + row * plane.rowStride)
        rowBuffer.limit(rowBuffer.position() + rowWidth)
        buffer.put(rowBuffer)
      }
      buffer.flip()
      bitmap.copyPixelsFromBuffer(buffer)
    }
    val exact = if (bitmap.width == width) bitmap else {
      var target = cropped
      if (target == null || target.width != width || target.height != height) {
        target?.recycle()
        target = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        cropped = target
      }
      src.set(0, 0, width, height)
      dst.set(0, 0, width, height)
      Canvas(target).drawBitmap(bitmap, src, dst, null)
      target
    }
    jpeg.reset()
    check(exact.compress(Bitmap.CompressFormat.JPEG, 80, jpeg))
    return jpeg.encoded()
  }

  override fun close() {
    pixels?.recycle(); pixels = null
    cropped?.recycle(); cropped = null
    packed = null
    jpeg.reset()
  }
}
