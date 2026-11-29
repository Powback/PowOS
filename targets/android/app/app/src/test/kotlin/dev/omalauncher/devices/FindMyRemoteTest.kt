package dev.omalauncher.devices

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FindMyRemoteTest {
    private val key = ByteArray(32) { (it * 3).toByte() }

    private fun sealed(j: org.json.JSONObject) =
        Drops.open(key, FindMyRemote.KIND, Drops.seal(key, FindMyRemote.KIND, Drops.Item(FindMyRemote.TYPE, j.toString().toByteArray())))!!

    @Test
    fun commandRoundTripsSealed() {
        val back = FindMyRemote.parse(sealed(FindMyRemote.command("ring", "abc", 0.05)))!!
        assertEquals("ring", back.getString("op"))
        assertEquals("abc", back.getString("id"))
        assertEquals(0.05, back.getDouble("volume"), 1e-9)
        assertFalse(FindMyRemote.command("locate", "x").has("volume")) // loud unless a check asks
        assertEquals(1.0, FindMyRemote.command("ring", "x", 7.0).getDouble("volume"), 1e-9)
    }

    @Test(expected = IllegalArgumentException::class)
    fun onlyFindMyOps() {
        FindMyRemote.command("wipe", "x")
    }

    @Test
    fun answersCarryResultOrReason() {
        val ok = FindMyRemote.parse(sealed(FindMyRemote.answer("abc", org.json.JSONObject().put("lat", 59.9), null)))!!
        assertTrue(ok.getBoolean("ok"))
        assertEquals("abc", ok.getString("re"))
        assertEquals(59.9, ok.getJSONObject("result").getDouble("lat"), 1e-9)
        val no = FindMyRemote.answer("abc", null, FindMy.LOCATE_REFUSAL, "unsupported")
        assertFalse(no.getBoolean("ok"))
        assertEquals("unsupported", no.getString("code"))
    }

    @Test
    fun otherItemsAreNotCommands() {
        assertNull(FindMyRemote.parse(Drops.Item("text", "{\"op\":\"ring\"}".toByteArray())))
        assertNull(FindMyRemote.parse(Drops.Item(FindMyRemote.TYPE, "not json".toByteArray())))
    }

    @Test
    fun anOlderRealmSaysWhy() {
        assertEquals("your PowStation doesn't carry Find my yet - it needs its update", FindMyRemote.refusalWords("kind: clip or send"))
        assertEquals("no such device in this account", FindMyRemote.refusalWords("no such device in this account"))
    }
}
