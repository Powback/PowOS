package dev.omalauncher.shell

import android.content.Context
import android.view.MotionEvent
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import dev.omalauncher.ui.cjkKeyboard
import dev.omalauncher.ui.terminalEditorInfo
import dev.omalauncher.system.PageSlide

/**
 * Raising an incoming desktop's task can remove home's window focus even with that task non-focusable. Android
 * still delivers the finger's moves and UP, but WebView cancels the DOM touch stream on focus loss. Hold that
 * notification until the page swipe ends so the page and its windows follow the whole swipe, including its release.
 * Only a page slide with a finger down qualifies; real touch cancellation still reaches WebView immediately.
 */
class HomeWebView(context: Context) : WebView(context) {
    private var touching = false
    private var deferredFocusLoss = false

    /** Refused while the keyboard types into a Linux window: its letters would go to the page ([WebWindowSource.keepsFocus]). */
    override fun requestFocus(
        direction: Int,
        previouslyFocusedRect: android.graphics.Rect?,
    ): Boolean = !andro.marchy.WebWindowSource.keepsFocus(this) && super.requestFocus(direction, previouslyFocusedRect)

    /**
     * Sees every touch first (WebWindows watches them: a Linux window's body the page pressed gets the whole gesture,
     * docs/WEB_WINDOWS.md "Element model"): true = the rest of this gesture is the host's. A gesture the page already saw
     * gets one cancel.
     */
    var touchHook: ((MotionEvent) -> Boolean)? = null

    /** Watches the touches the hook took (HighRefresh: the panel stays at its fastest while a window moves). */
    var stolenWatch: ((MotionEvent) -> Unit)? = null
    private var stolen = false

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) stolen = false
        if (touchHook?.invoke(event) == true) {
            // Taken at its down: the page never saw this gesture, nothing to cancel.
            if (event.actionMasked == MotionEvent.ACTION_DOWN) stolen = true
            if (!stolen) {
                stolen = true
                val cancel = MotionEvent.obtain(event).apply { action = MotionEvent.ACTION_CANCEL }
                super.dispatchTouchEvent(cancel)
                cancel.recycle()
            }
            stolenWatch?.invoke(event)
            return true
        }
        return super.dispatchTouchEvent(event)
    }

    /**
     * A terminal (shell/ui/terminal.tsx) has the keys: the IME is told the field is Termux's (visible-password, no
     * suggestions: [terminalEditorInfo]), not the textarea Chromium describes - which Gboard autocorrects, suggests for
     * and holds each word of until it's done. Set by keyboard.show("terminal"); any other show or a hide clears it.
     */
    var terminalInput = false
        set(value) {
            if (field == value) return
            field = value
            context.getSystemService(InputMethodManager::class.java)?.restartInput(this)
        }

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        val connection = super.onCreateInputConnection(outAttrs)
        if (terminalInput && connection != null) {
            val imm = context.getSystemService(InputMethodManager::class.java)
            terminalEditorInfo(outAttrs, imm != null && cjkKeyboard(imm))
        }
        return connection
    }

    override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
        if (!hasWindowFocus && touching && PageSlide.dragging) {
            deferredFocusLoss = true
            return
        }
        deferredFocusLoss = false
        super.onWindowFocusChanged(hasWindowFocus)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) touching = true
        val handled = super.onTouchEvent(event)
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            touching = false
            // Let the release reach Chromium before delivering the focus change that would cancel the touch.
            post { flushFocusLoss() }
        }
        return handled
    }

    private fun flushFocusLoss() {
        if (!deferredFocusLoss || touching) return
        deferredFocusLoss = false
        super.onWindowFocusChanged(hasWindowFocus())
    }
}
