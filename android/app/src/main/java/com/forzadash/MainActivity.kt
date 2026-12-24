package com.forzadash

import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ActivityInfo
import android.hardware.usb.UsbManager
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * 仪表盘宿主 Activity
 *
 * 职责:
 *  - 全屏沉浸 + 屏幕常亮 + 横屏
 *  - WebView 承载 assets/dash 下的 Canvas 仪表盘
 *  - USB 插拔监听: 插上数据线立刻通知前端优先走 USB 隧道
 *  - UDP 信标监听: 自动发现局域网内的 PC 网关
 */
class MainActivity : Activity() {

    private lateinit var web: WebView
    private val main = Handler(Looper.getMainLooper())
    private val discovering = AtomicBoolean(false)

    private var multicastLock: WifiManager.MulticastLock? = null
    private var beaconSocket: DatagramSocket? = null

    /** USB 插拔监听: 插线即触发前端重连 USB 隧道 */
    private val usbReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                UsbManager.ACTION_USB_DEVICE_ATTACHED,
                UsbManager.ACTION_USB_ACCESSORY_ATTACHED -> notifyUsb(true)
                UsbManager.ACTION_USB_DEVICE_DETACHED,
                UsbManager.ACTION_USB_ACCESSORY_DETACHED -> notifyUsb(false)
            }
        }
    }

    /** 充电状态变化: 部分机型不广播 USB_DEVICE_ATTACHED, 用电池状态兜底 */
    private val powerReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != Intent.ACTION_POWER_CONNECTED &&
                intent?.action != Intent.ACTION_POWER_DISCONNECTED
            ) return
            val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
            notifyUsb(plugged == BatteryManager.BATTERY_PLUGGED_USB)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // 屏幕常亮, 锁屏也不灭
        window.addFlags(
            WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE

        web = WebView(this).apply {
            setBackgroundColor(0xFF000000.toInt())
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true          // localStorage 保存单位等偏好
                mediaPlaybackRequiresUserGesture = false
                loadWithOverviewMode = false
                useWideViewPort = false
                builtInZoomControls = false
                displayZoomControls = false
                setSupportZoom(false)
                textZoom = 100
                cacheMode = WebSettings.LOAD_NO_CACHE
                allowFileAccess = true
                allowContentAccess = true
            }
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    // 页面就绪后推送已知信息
                    pushUsbState()
                    startBeaconDiscovery()
                }
            }
            webChromeClient = WebChromeClient()
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
        }
        setContentView(web)
        applyImmersive()

        // 关闭系统字体缩放影响
        web.loadUrl("file:///android_asset/dash/index.html")

        registerReceivers()
    }

    private fun registerReceivers() {
        val usbFilter = IntentFilter().apply {
            addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED)
            addAction(UsbManager.ACTION_USB_DEVICE_DETACHED)
            addAction(UsbManager.ACTION_USB_ACCESSORY_ATTACHED)
            addAction(UsbManager.ACTION_USB_ACCESSORY_DETACHED)
        }
        val powerFilter = IntentFilter().apply {
            addAction(Intent.ACTION_POWER_CONNECTED)
            addAction(Intent.ACTION_POWER_DISCONNECTED)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(usbReceiver, usbFilter, Context.RECEIVER_EXPORTED)
            registerReceiver(powerReceiver, powerFilter, Context.RECEIVER_EXPORTED)
        } else {
            registerReceiver(usbReceiver, usbFilter)
            registerReceiver(powerReceiver, powerFilter)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        try { unregisterReceiver(usbReceiver) } catch (e: Exception) { }
        try { unregisterReceiver(powerReceiver) } catch (e: Exception) { }
        stopBeaconDiscovery()
    }

    override fun onResume() {
        super.onResume()
        applyImmersive()
        web.onResume()
        web.resumeTimers()
        pushUsbState()
    }

    override fun onPause() {
        super.onPause()
        web.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) applyImmersive()
    }

    /** 全屏沉浸: 隐藏状态栏与导航栏, 下滑也不常驻 */
    private fun applyImmersive() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
        window.decorView.systemUiVisibility = (
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                or View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                or View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                or View.SYSTEM_UI_FLAG_FULLSCREEN
            )
    }

    /** 当前是否通过 USB 供电(即插着数据线) */
    private fun isUsbPlugged(): Boolean {
        val intent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val plugged = intent?.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) ?: 0
        return plugged == BatteryManager.BATTERY_PLUGGED_USB
    }

    private fun pushUsbState() {
        val plugged = isUsbPlugged()
        main.post {
            web.evaluateJavascript(
                "window.DASH_USB_PLUGGED = $plugged; " +
                    "if (window.DASH_onUsb && $plugged) window.DASH_onUsb();",
                null
            )
        }
    }

    private fun notifyUsb(attached: Boolean) {
        main.post {
            web.evaluateJavascript(
                "window.DASH_USB_PLUGGED = $attached; " +
                    "if ($attached && window.DASH_onUsb) window.DASH_onUsb();",
                null
            )
        }
    }

    // ───────────────── WiFi 信标发现 ─────────────────

    private fun startBeaconDiscovery() {
        if (!discovering.compareAndSet(false, true)) return
        thread(name = "beacon") {
            try {
                // 接收广播包需要 multicast 锁
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                multicastLock = wm?.createMulticastLock("forzadash")?.apply {
                    setReferenceCounted(false)
                    acquire()
                }
                val sock = DatagramSocket(BEACON_PORT).apply {
                    broadcast = true
                    soTimeout = 3000
                    reuseAddress = true
                }
                beaconSocket = sock
                val buf = ByteArray(2048)
                val found = LinkedHashSet<String>()
                while (discovering.get()) {
                    try {
                        val pkt = DatagramPacket(buf, buf.size)
                        sock.receive(pkt)
                        val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
                        val obj = JSONObject(text)
                        if (obj.optString("service") != "forza-dash") continue
                        // 优先用包里的地址列表, 否则用包来源地址
                        val ips = obj.optJSONArray("ips")
                        if (ips != null && ips.length() > 0) {
                            for (i in 0 until ips.length()) found.add(ips.getString(i))
                        }
                        val src = pkt.address?.hostAddress
                        if (!src.isNullOrEmpty() && src != "0.0.0.0") found.add(src)
                        pushFound(found)
                    } catch (e: java.net.SocketTimeoutException) {
                        // 正常超时, 继续监听
                    } catch (e: Exception) {
                        if (discovering.get()) Thread.sleep(500)
                    }
                }
            } catch (e: Exception) {
                // 端口被占用等: 放弃 WiFi 自动发现, 前端仍会尝试 USB 与手动地址
            } finally {
                try { beaconSocket?.close() } catch (e: Exception) { }
                try { multicastLock?.release() } catch (e: Exception) { }
            }
        }
    }

    private fun stopBeaconDiscovery() {
        discovering.set(false)
        try { beaconSocket?.close() } catch (e: Exception) { }
        try { multicastLock?.release() } catch (e: Exception) { }
    }

    private fun pushFound(hosts: Set<String>) {
        val arr = JSONArray()
        hosts.forEach { arr.put(it) }
        val js = "window.DASH_setFound && window.DASH_setFound($arr);"
        main.post { web.evaluateJavascript(js, null) }
    }

    companion object {
        private const val BEACON_PORT = 8766
    }
}
