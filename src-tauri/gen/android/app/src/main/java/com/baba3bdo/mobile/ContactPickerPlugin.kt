package com.baba3bdo.mobile

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.provider.ContactsContract.CommonDataKinds.Phone
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@TauriPlugin
class ContactPickerPlugin(private val activity: Activity) : Plugin(activity) {
  private var picking = false

  @Command
  fun pick(invoke: Invoke) {
    if (picking) {
      invoke.reject("اختار الرقم أو اقفل جهات الاتصال الأول.")
      return
    }
    val intent = Intent(Intent.ACTION_PICK).setType(Phone.CONTENT_TYPE)
    picking = true
    try {
      startActivityForResult(invoke, intent, "picked")
    } catch (_: ActivityNotFoundException) {
      picking = false
      invoke.reject("جهات الاتصال مش متاحة على الجهاز ده. اكتب الرقم يدوي.")
    } catch (_: RuntimeException) {
      picking = false
      invoke.reject("ما قدرناش نفتح جهات الاتصال. اكتب الرقم يدوي.")
    }
  }

  @ActivityCallback
  fun picked(invoke: Invoke, result: ActivityResult) {
    picking = false
    if (result.resultCode == Activity.RESULT_CANCELED) {
      invoke.resolve()
      return
    }
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri?.scheme != "content") {
      invoke.reject("ما قدرناش نقرا جهة الاتصال. اكتب الرقم يدوي.")
      return
    }

    try {
      val columns = arrayOf(Phone.DISPLAY_NAME, Phone.NUMBER)
      activity.contentResolver.query(uri, columns, null, null, null)?.use { contact ->
        if (contact.moveToFirst()) {
          val phone = contact.getString(contact.getColumnIndexOrThrow(Phone.NUMBER))
          if (!phone.isNullOrBlank()) {
            val name = contact.getString(contact.getColumnIndexOrThrow(Phone.DISPLAY_NAME))
            val selected = JSObject()
            selected.put("name", name.orEmpty())
            selected.put("phone", phone)
            invoke.resolve(selected)
            return
          }
        }
      }
      invoke.reject("جهة الاتصال دي مفيهاش رقم. اختار رقم تاني أو اكتبه يدوي.")
    } catch (_: RuntimeException) {
      invoke.reject("ما قدرناش نقرا جهة الاتصال. اكتب الرقم يدوي.")
    }
  }
}
