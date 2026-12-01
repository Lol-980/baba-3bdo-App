package com.baba3bdo.mobile

import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnAttach

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return

    webView.doOnAttach { view ->
      val originalMargin = (view.layoutParams as? ViewGroup.MarginLayoutParams)?.bottomMargin
        ?: return@doOnAttach
      val ime = WindowInsetsCompat.Type.ime()
      ViewCompat.setOnApplyWindowInsetsListener(view) { target, insets ->
        val keyboardHeight = insets.getInsets(ime).bottom
        val margin = originalMargin + keyboardHeight
        val params = target.layoutParams as ViewGroup.MarginLayoutParams
        if (params.bottomMargin != margin) {
          params.bottomMargin = margin
          target.layoutParams = params
        }
        // The view now excludes the keyboard area. Preserve system bar insets for its CSS.
        val webInsets = WindowInsetsCompat.Builder(insets)
          .setInsets(ime, Insets.NONE)
          .setVisible(ime, false)
          .build()
        ViewCompat.onApplyWindowInsets(target, webInsets)
      }
      ViewCompat.requestApplyInsets(view)
    }
  }
}
