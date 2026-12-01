package dev.omalauncher.system

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The keyboard AI button's door (KeyboardAi / KeyboardAiProvider): who may call, the secure-window check, the contract. */
class KeyboardAiTest {
    private val me = 10_100
    private val kb = 10_200
    private val pkg = listOf(DefaultKeyboard.PACKAGE)
    private val signer = setOf(KeyboardAi.KEYBOARD_SIGNER)
    private val ime = DefaultKeyboard.IME

    private fun admit(
        uid: Int,
        packages: List<String>,
        signers: Set<String>,
        currentIme: String?,
    ) = KeyboardAi.admit(KeyboardAi.Caller(uid, packages, signers, currentIme), me)

    @Test fun keyboardSignedAndActiveMayCall() {
        assertNull(admit(kb, pkg, signer, ime))
    }

    @Test fun powosRootAndShellMayCall() {
        assertNull(admit(me, emptyList(), emptySet(), null))
        assertNull(admit(KeyboardAi.ROOT_UID, emptyList(), emptySet(), null))
        assertNull(admit(KeyboardAi.SHELL_UID, emptyList(), emptySet(), null))
    }

    @Test fun otherAppsAreRefused() {
        assertNotNull(admit(kb, listOf("com.evil"), signer, ime))
        assertNotNull(admit(kb, emptyList(), emptySet(), ime))
    }

    @Test fun keyboardPackageWithAnotherSignerIsRefused() {
        val why = admit(kb, pkg, setOf("00".repeat(32)), ime)
        assertTrue(why!!.contains("signed"))
    }

    @Test fun keyboardNotTheInputMethodIsRefused() {
        assertTrue(admit(kb, pkg, signer, "com.google.android.inputmethod.latin/.LatinIME")!!.contains("input method"))
        assertNotNull(admit(kb, pkg, signer, null))
    }

    private val dump =
        """
          Window #0 Window{aa11 u0 InputMethod}:
            mAttrs={(0,0)(fillxwrap) gr=BOTTOM ty=INPUT_METHOD fmt=TRANSPARENT
              fl=NOT_FOCUSABLE LAYOUT_IN_SCREEN
              pfl=SECURE_ISH USE_BLAST
          Window #1 Window{bb22 u0 com.bank/com.bank.Login}:
            mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION fmt=TRANSPARENT
              fl=LAYOUT_IN_SCREEN LAYOUT_INSET_DECOR SECURE HARDWARE_ACCELERATED
          Window #2 Window{cc33 u0 com.whatsapp/com.whatsapp.Conversation}:
            mAttrs={(0,0)(fillxfill) sim={adjust=resize} ty=BASE_APPLICATION fmt=TRANSPARENT wanim=0x10302f8 fl=LAYOUT_IN_SCREEN HARDWARE_ACCELERATED
              pfl=SECURE
        """.trimIndent()

    @Test fun focusedSecureWindowIsSeen() {
        assertEquals(true, KeyboardAi.focusedWindowSecure("$dump\n  mCurrentFocus=Window{bb22 u0 com.bank/com.bank.Login}"))
    }

    @Test fun focusedPlainWindowIsNotSecure() {
        // pfl=SECURE (a private flag) and SECURE on another window don't count.
        assertEquals(false, KeyboardAi.focusedWindowSecure("$dump\n  mCurrentFocus=Window{cc33 u0 com.whatsapp/com.whatsapp.Conversation}"))
    }

    @Test fun noFocusIsUnknown() {
        assertNull(KeyboardAi.focusedWindowSecure(dump))
    }

    @Test fun blackedOutCaptureIsRefused() {
        assertTrue(KeyboardAi.blackedOut(IntArray(100) { 0xff000000.toInt() }))
        assertTrue(KeyboardAi.blackedOut(IntArray(0)))
        assertFalse(KeyboardAi.blackedOut(IntArray(100) { if (it < 10) 0xffffffff.toInt() else 0xff000000.toInt() }))
    }

    @Test fun cropKeepsWhatIsAboveTheKeyboard() {
        assertEquals(1500, KeyboardAi.cropBottom(2400, 1500, 2400))
        assertEquals(500, KeyboardAi.cropBottom(800, 1500, 2400)) // live mode's third
        assertEquals(2400, KeyboardAi.cropBottom(2400, 0, 2400))
        assertEquals(2400, KeyboardAi.cropBottom(2400, 2600, 2400))
    }

    @Test fun guestRequestIsContractV1() {
        val ask =
            JSONObject()
                .put("shot", "s1")
                .put("transcript", "say I'm late")
                .put("text", "x".repeat(5000))
                .put("app", "com.whatsapp")
                .put("hint", "Message")
                .put("inputType", 0x20041)
                .put("n", 9)
                .put("avoid", JSONArray().put("On my way").put(" "))
        val r = KeyboardAi.guestRequest(ask, "aGk=")
        assertEquals(1, r.getInt("v"))
        assertEquals("aGk=", r.getString("image"))
        assertEquals("image/jpeg", r.getString("mime"))
        assertEquals(2000, r.getString("text").length)
        assertEquals(5, r.getInt("n"))
        assertEquals(1, r.getJSONArray("avoid").length())
        assertFalse(r.has("shot"))
        assertEquals("the press's screenshot id is the learning session", "s1", r.getString("session"))
    }

    @Test fun outcomeIsBehindTheSameCallerCheck() {
        val other = KeyboardAi.Caller(kb, listOf("com.evil"), signer, ime)
        val notIme = KeyboardAi.Caller(kb, pkg, signer, "com.other/.Ime")
        assertEquals("denied", KeyboardAi.gate("outcome", other, me)!!.getString("error"))
        assertEquals("denied", KeyboardAi.gate("outcome", notIme, me)!!.getString("error"))
        assertNull(KeyboardAi.gate("outcome", KeyboardAi.Caller(kb, pkg, signer, ime), me))
        for (m in KeyboardAi.METHODS) assertEquals(m, "denied", KeyboardAi.gate(m, other, me)!!.getString("error"))
        assertEquals("bad-request", KeyboardAi.gate("dump", KeyboardAi.Caller(kb, pkg, signer, ime), me)!!.getString("error"))
    }

    @Test fun outcomeRequestTextOnlyAndNeverForPrivateFields() {
        val ask =
            JSONObject().put("rid", "h-1-ab").put("action", "picked").put("picked", 1).put("final", "y".repeat(3000))
                .put("sent", true).put("inputType", 0x41).put("image", "aGk=")
        val r = KeyboardAi.outcomeRequest(ask)!!
        assertEquals(1, r.getInt("v"))
        assertEquals(2000, r.getString("final").length)
        assertTrue(r.getBoolean("sent"))
        assertFalse(r.has("image"))
        assertEquals("", KeyboardAi.outcomeRequest(JSONObject(ask.toString()).put("action", "more"))!!.getString("final"))
        assertNull(KeyboardAi.outcomeRequest(JSONObject(ask.toString()).put("inputType", 0x81)))
        assertNull(KeyboardAi.outcomeRequest(JSONObject(ask.toString()).put("inputType", 0x12)))
        assertNull(KeyboardAi.outcomeRequest(JSONObject(ask.toString()).put("imeOptions", 0x1000000)))
        assertNull(KeyboardAi.outcomeRequest(JSONObject(ask.toString()).put("action", "deleted")))
        assertNull(KeyboardAi.outcomeRequest(JSONObject(ask.toString()).put("rid", "")))
    }

    @Test fun guestAnswerParsing() {
        val ok = KeyboardAi.guestAnswer("noise\n{\"ok\": true, \"variations\": [\"a\", \"b\"], \"model\": \"m\"}\n", 0)
        assertTrue(ok.getBoolean("ok"))
        assertEquals(2, ok.getJSONArray("variations").length())
        assertEquals("signin", KeyboardAi.guestAnswer("{\"ok\": false, \"error\": \"signin\", \"why\": \"x\"}", 4).getString("error"))
        assertEquals("model", KeyboardAi.guestAnswer("Traceback ...", 1).getString("error"))
        assertEquals("no-reply", KeyboardAi.guestAnswer("{\"ok\": true, \"variations\": []}", 0).getString("error"))
    }

    @Test fun shotsLiveInMemoryForTheirTtl() {
        var t = 1_000L
        val shots = KeyboardAi.Shots { t }
        val id = shots.put(byteArrayOf(1, 2))
        assertEquals(2, shots.get(id)!!.size)
        t += KeyboardAi.SHOT_TTL_MS + 1
        assertNull(shots.get(id))
        val id2 = shots.put(byteArrayOf(3))
        shots.drop(id2)
        assertEquals(0, shots.size())
    }

    private fun msgs(vararg kt: Pair<String, String>) = kt.map { (k, t) -> JSONObject().put("kind", k).put("text", t) }

    @Test fun chatCallsAreGatedLikeTheButton() {
        val other = KeyboardAi.Caller(kb, listOf("com.evil"), signer, ime)
        for (m in listOf("chat.send", "chat.poll", "chat.stop", "chat.history")) {
            assertTrue(m, m in KeyboardAi.METHODS)
            assertEquals(m, "denied", KeyboardAi.gate(m, other, me)!!.getString("error"))
            assertEquals(m, "denied", KeyboardAi.gate(m, KeyboardAi.Caller(kb, pkg, signer, "x/.Y"), me)!!.getString("error"))
            assertNull(m, KeyboardAi.gate(m, KeyboardAi.Caller(kb, pkg, signer, ime), me))
        }
    }

    @Test fun chatTextIsTrimmedAndCapped() {
        assertNull(KeyboardAi.chatText(JSONObject().put("text", "   ")))
        assertNull(KeyboardAi.chatText(JSONObject()))
        assertEquals("hi", KeyboardAi.chatText(JSONObject().put("text", " hi ")))
        assertEquals(KeyboardAi.CHAT_MAX_TEXT, KeyboardAi.chatText(JSONObject().put("text", "a".repeat(9000)))!!.length)
    }

    @Test fun chatPollAnswersWhatCameAfterTheCursor() {
        val items = msgs("user" to "status?", "assistant" to "all green", "user" to "thanks", "assistant" to "np")
        // 2 items trimmed off the head: cursors 2..5 are items 0..3.
        val p = KeyboardAi.chatPage(KeyboardAi.ChatState(items, 2, 7, true, 0), KeyboardAi.ChatCursor(4, 7, 4))
        assertEquals(2, p.getJSONArray("messages").length())
        assertEquals("thanks", p.getJSONArray("messages").getJSONObject(0).getString("text"))
        assertEquals(6, p.getInt("next"))
        assertFalse(p.getBoolean("reset"))
        assertFalse(p.getBoolean("done"))
        val idle = KeyboardAi.chatPage(KeyboardAi.ChatState(items, 2, 7, false, 0), KeyboardAi.ChatCursor(6, 7, 4))
        assertEquals(0, idle.getJSONArray("messages").length())
        assertTrue(idle.getBoolean("done"))
        assertFalse(KeyboardAi.chatPage(KeyboardAi.ChatState(items, 2, 7, false, 1), KeyboardAi.ChatCursor(6, 7, 4)).getBoolean("done"))
    }

    @Test fun chatPollResetsOnAnotherConversationOrATrimmedCursor() {
        val items = msgs("user" to "a", "assistant" to "b")
        val other = KeyboardAi.chatPage(KeyboardAi.ChatState(items, 0, 3, false, 0), KeyboardAi.ChatCursor(1, 2, -1))
        assertTrue(other.getBoolean("reset"))
        assertEquals(2, other.getJSONArray("messages").length())
        assertEquals(3, other.getInt("epoch"))
        assertTrue(KeyboardAi.chatPage(KeyboardAi.ChatState(items, 5, 3, false, 0), KeyboardAi.ChatCursor(2, 3, -1)).getBoolean("reset"))
        assertTrue(KeyboardAi.chatPage(KeyboardAi.ChatState(items, 0, 3, false, 0), KeyboardAi.ChatCursor(9, 3, -1)).getBoolean("reset"))
    }

    @Test fun chatHistoryIsTheLastN() {
        val items = (1..80).map { JSONObject().put("kind", "assistant").put("text", "m$it") }
        val h = KeyboardAi.chatPage(KeyboardAi.ChatState(items, 0, 1, false, 0), KeyboardAi.ChatCursor(-1, -1, -1, 3))
        assertEquals(listOf("m78", "m79", "m80"), (0 until 3).map { h.getJSONArray("messages").getJSONObject(it).getString("text") })
        assertFalse(h.getBoolean("reset"))
        assertEquals(KeyboardAi.CHAT_PAGE, KeyboardAi.chatPage(KeyboardAi.ChatState(items, 0, 1, false, 0), KeyboardAi.ChatCursor(-1, -1, -1, 500)).getJSONArray("messages").length())
    }

    @Test fun chatStoppedOnlyCountsAfterTheTurn() {
        val items = msgs("user" to "x", "note" to "stopped", "user" to "y", "assistant" to "z")
        assertFalse(KeyboardAi.chatPage(KeyboardAi.ChatState(items, 0, 1, false, 0), KeyboardAi.ChatCursor(2, 1, 2)).getBoolean("stopped"))
        val after = items + JSONObject().put("kind", "note").put("text", "stopped")
        assertTrue(KeyboardAi.chatPage(KeyboardAi.ChatState(after, 0, 1, false, 0), KeyboardAi.ChatCursor(2, 1, 2)).getBoolean("stopped"))
    }

    @Test fun voiceSettingsForTheKeyboard() {
        val none = KeyboardAi.voiceSettings(null)
        assertTrue(none.getBoolean("ok"))
        assertEquals("gpu", none.getString("engine"))
        assertEquals("ask", none.getString("offline"))
        val chosen = KeyboardAi.voiceSettings(JSONObject("""{"engine":"ondevice","offline":"error"}"""))
        assertEquals("on-device", chosen.getString("engine"))
        assertEquals("error", chosen.getString("offline"))
        assertEquals("gpu-http", KeyboardAi.voiceSettings(JSONObject("""{"engine":"gpu-http","offline":"x"}""")).getString("engine"))
        assertTrue("voice.settings" in KeyboardAi.METHODS)
    }
}
