package dev.omalauncher.shell

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

/**
 * host.net's request body (ShellNet.bodyOf): a binary one ("bodyBase64", shell/apps/net.ts) reaches the wire byte-exact -
 * every byte value, 0x80 and up included (PowCut's 16-bit WAV for stt.pow; a UTF-8 string body mangled those) - and
 * a string one goes as UTF-8, unchanged.
 */
class ShellNetBodyTest {
    @Test
    fun aBinaryBodyRoundTripsByteExact() {
        val bytes = ByteArray(256 * 3) { (it % 256).toByte() }
        val r = JSONObject().put("bodyBase64", java.util.Base64.getEncoder().encodeToString(bytes))
        val (out, type) = ShellNet.bodyOf(r)!!
        assertArrayEquals(bytes, out)
        assertEquals("application/octet-stream", type)
    }

    @Test
    fun aStringBodyStaysUtf8() {
        val (out, type) = ShellNet.bodyOf(JSONObject().put("body", """{"on":true,"name":"Küche"}"""))!!
        assertArrayEquals("""{"on":true,"name":"Küche"}""".toByteArray(Charsets.UTF_8), out)
        assertEquals("application/json", type)
        assertNull(ShellNet.bodyOf(JSONObject()))
    }

    @Test
    fun overTheLimitIsRefusedSayingSo() {
        val big = java.util.Base64.getEncoder().encodeToString(ByteArray(ShellNet.MAX_BINARY_BODY + 1))
        val e = assertThrows(IllegalArgumentException::class.java) { ShellNet.bodyOf(JSONObject().put("bodyBase64", big)) }
        assert(e.message!!.contains("too big"))
        assertEquals(ShellNet.MAX_BINARY_BODY, ShellNet.bodyOf(JSONObject().put("bodyBase64", java.util.Base64.getEncoder().encodeToString(ByteArray(ShellNet.MAX_BINARY_BODY))))!!.first.size)
    }
}
