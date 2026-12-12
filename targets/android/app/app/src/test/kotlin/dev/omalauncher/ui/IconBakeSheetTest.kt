package dev.omalauncher.ui

import org.junit.Assume.assumeTrue
import org.junit.Test
import java.awt.Color
import java.awt.image.BufferedImage
import java.io.File
import java.util.zip.ZipFile
import javax.imageio.ImageIO

/**
 * tools/android/icon-bake-check's engine (not a check: skipped unless that tool put a diagnostics zip at
 * build/icon-bake-check/input.zip): every plain icon's raw.png in an icon-diagnostics zip (IconDiagnostics.kt) baked
 * again with this checkout's code - the learned theme frame included - into a contact sheet, raw | baked on the phone
 * then | baked now, the icons the phone drew "plain" first; build/icon-bake-check/sheet.png + order.txt.
 */
class IconBakeSheetTest {
    @Test
    fun sheet() {
        val dir = File("build/icon-bake-check")
        val zipFile = File(dir, "input.zip")
        assumeTrue("no $zipFile", zipFile.isFile)
        val cell = 96
        val size = 195
        ZipFile(zipFile).use { zip ->
            fun img(name: String) = zip.getEntry(name)?.let { e -> zip.getInputStream(e).use { ImageIO.read(it) } }
            val meta = org.json.JSONObject(zip.getInputStream(zip.getEntry("icons.json")).bufferedReader().readText())
            val apps = meta.getJSONArray("apps")
            val rows = (0 until apps.length()).map { apps.getJSONObject(it) }.filter { !it.optBoolean("adaptive") && zip.getEntry(it.getString("dir") + "/raw.png") != null }
            val frames = ThemeFrames()
            val icons = rows.associate { r ->
                val raw = img(r.getString("dir") + "/raw.png")!!
                val w = r.optJSONObject("intrinsic")?.optInt("w", 144) ?: 144
                r.getString("dir") to IconBakeJvm.shrunk(raw, w)
            }
            // Twice: the phone bakes in order, learns the frame on the way and re-bakes what it drew before it.
            for ((_, icon) in icons) IconBakeJvm.plan(icon, frames)
            val order = rows.sortedBy { if (it.optJSONObject("baked")?.optString("path") == "plain") 0 else 1 }
            val perRow = 6
            val sheet = BufferedImage(perRow * 3 * cell + perRow * 8, ((order.size + perRow - 1) / perRow) * (cell + 8), BufferedImage.TYPE_INT_ARGB)
            val g = sheet.createGraphics()
            g.color = Color(128, 128, 128)
            g.fillRect(0, 0, sheet.width, sheet.height)
            val lines = ArrayList<String>()
            order.forEachIndexed { i, r ->
                val d = r.getString("dir")
                val icon = icons.getValue(d)
                val plan = IconBakeJvm.plan(icon, frames)
                val x = (i % perRow) * (3 * cell + 8)
                val y = (i / perRow) * (cell + 8)
                g.drawImage(img("$d/raw.png"), x, y, cell, cell, null)
                img("$d/baked.png")?.let { g.drawImage(it, x + cell, y, cell, cell, null) }
                g.drawImage(IconBakeJvm.bake(icon, plan, size), x + 2 * cell, y, cell, cell, null)
                lines += "${i / perRow},${i % perRow} $d was=${r.optJSONObject("baked")?.optString("path")} now=${plan.path} tile=${plan.tile} box=${plan.box}"
            }
            g.dispose()
            ImageIO.write(sheet, "png", File(dir, "sheet.png"))
            val frame = icons.values.firstNotNullOfOrNull { IconBakeJvm.plan(it, frames).frame }
            val head = "frames learned: ${frames.generation}" + (frame?.let { ", depth ${it.depth}/${it.n}, plate #${Integer.toHexString(it.plate)}" } ?: "")
            File(dir, "order.txt").writeText(head + "\n" + lines.joinToString("\n") + "\n")
        }
    }
}
