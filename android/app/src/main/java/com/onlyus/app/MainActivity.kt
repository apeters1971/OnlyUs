package com.onlyus.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.text.InputType
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.*
import android.widget.*
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.io.File
import java.io.FileOutputStream

class MainActivity : AppCompatActivity() {

    private val prefs by lazy { getSharedPreferences("onlyus_native", Context.MODE_PRIVATE) }
    private lateinit var rootFrame: FrameLayout
    private lateinit var webView: WebView
    private lateinit var setupOverlay: ScrollView
    private lateinit var errorOverlay: LinearLayout
    private lateinit var errorDetailText: TextView
    private lateinit var errorUrlText: TextView
    private lateinit var setupUrlInput: EditText
    private lateinit var setupErrorText: TextView
    private lateinit var setupCancelBtn: Button
    private lateinit var loadingBar: ProgressBar

    private var currentOrigin: Uri? = null
    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermission: PermissionRequest? = null
    private var pendingGeoOrigin: String? = null
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val cb = filePathCallback ?: return@registerForActivityResult
        filePathCallback = null
        if (result.resultCode != RESULT_OK || result.data == null) {
            cb.onReceiveValue(null)
            return@registerForActivityResult
        }
        val data = result.data!!
        val clip = data.clipData
        val uris = when {
            clip != null && clip.itemCount > 0 -> Array(clip.itemCount) { i -> clip.getItemAt(i).uri }
            data.data != null -> arrayOf(data.data!!)
            else -> null
        }
        cb.onReceiveValue(uris)
    }

    private val mediaPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val req = pendingWebPermission ?: return@registerForActivityResult
        pendingWebPermission = null
        val allowed = req.resources.filter { res ->
            when (res) {
                PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                    grants[Manifest.permission.CAMERA] == true || hasPerm(Manifest.permission.CAMERA)
                PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                    grants[Manifest.permission.RECORD_AUDIO] == true || hasPerm(Manifest.permission.RECORD_AUDIO)
                else -> true
            }
        }.toTypedArray()
        if (allowed.isNotEmpty()) req.grant(allowed) else req.deny()
    }

    private val locationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        val origin = pendingGeoOrigin
        val cb = pendingGeoCallback
        pendingGeoOrigin = null
        pendingGeoCallback = null
        val ok = grants[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
            grants[Manifest.permission.ACCESS_COARSE_LOCATION] == true
        cb?.invoke(origin, ok, false)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        buildLayout()
        configureWebView()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (setupOverlay.visibility == View.VISIBLE && currentOrigin != null) {
                    setupOverlay.visibility = View.GONE
                    return
                }
                if (webView.canGoBack()) {
                    webView.goBack()
                    return
                }
                moveTaskToBack(true)
            }
        })

        handleIntent(intent)
        val initial = savedServerUrl() ?: normalizeUrl(BuildConfig.DEFAULT_SERVER_URL)
        if (initial != null && !isSettingsIntent(intent)) {
            loadServer(initial)
        } else {
            showServerSetup(canCancel = initial != null)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    private fun isSettingsIntent(i: Intent?): Boolean {
        val u = i?.data ?: return false
        return u.scheme.equals("onlyus", ignoreCase = true) && u.host.equals("settings", ignoreCase = true)
    }

    private fun handleIntent(i: Intent?) {
        if (isSettingsIntent(i)) {
            showServerSetup(canCancel = currentOrigin != null)
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun hasPerm(p: String): Boolean =
        ContextCompat.checkSelfPermission(this, p) == PackageManager.PERMISSION_GRANTED

    private fun savedServerUrl(): String? = normalizeUrl(prefs.getString("server_url", null))

    private fun normalizeUrl(raw: String?): String? {
        var s = (raw ?: "").trim()
        if (s.isEmpty()) return null
        if (!s.contains("://")) {
            val isLocal = s.startsWith("localhost") || s.startsWith("127.0.0.1")
            s = (if (isLocal) "http://" else "https://") + s
        }
        val uri = Uri.parse(s)
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https" && scheme != "http") return null
        if (uri.host.isNullOrBlank()) return null
        return s.trimEnd('/')
    }

    private fun isSameOrigin(target: Uri?): Boolean {
        val base = currentOrigin ?: return false
        if (target == null) return false
        val tPort = if (target.port > 0) target.port else if (target.scheme == "https") 443 else 80
        val bPort = if (base.port > 0) base.port else if (base.scheme == "https") 443 else 80
        return target.scheme.equals(base.scheme, ignoreCase = true) &&
            target.host.equals(base.host, ignoreCase = true) &&
            tPort == bPort
    }

    private fun buildLayout() {
        rootFrame = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#070C14"))
        }

        webView = WebView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#070C14"))
        }
        rootFrame.addView(webView)

        loadingBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(3), Gravity.TOP)
        }
        rootFrame.addView(loadingBar)

        // First-launch & Change-Server Overlay
        setupOverlay = ScrollView(this).apply {
            isFillViewport = true
            setBackgroundColor(Color.parseColor("#070C14"))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        val setupBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(40), dp(28), dp(40))
        }
        val title = TextView(this).apply {
            text = "OnlyUs"
            textSize = 28f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }
        val subtitle = TextView(this).apply {
            text = "Enter your OnlyUs Controller server URL.\nYour chats, media & E2EE keys stay isolated inside this app (independent of Chrome)."
            textSize = 14f
            setTextColor(Color.parseColor("#94A3B8"))
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(24))
        }
        setupUrlInput = EditText(this).apply {
            hint = "https://onlyus.example.com"
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.WHITE)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
            setPadding(dp(14), dp(14), dp(14), dp(14))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#111B29"))
                cornerRadius = dp(12).toFloat()
                setStroke(dp(1), Color.parseColor("#334155"))
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
        setupErrorText = TextView(this).apply {
            textSize = 13f
            setTextColor(Color.parseColor("#F87171"))
            setPadding(0, dp(8), 0, dp(8))
            visibility = View.GONE
        }
        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            setPadding(0, dp(16), 0, 0)
        }
        setupCancelBtn = Button(this).apply {
            text = "Cancel"
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#1E293B"))
                cornerRadius = dp(12).toFloat()
            }
            setPadding(dp(18), dp(10), dp(18), dp(10))
            setOnClickListener { setupOverlay.visibility = View.GONE }
        }
        val connectBtn = Button(this).apply {
            text = "Connect"
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#10B981"))
                cornerRadius = dp(12).toFloat()
            }
            setPadding(dp(24), dp(10), dp(24), dp(10))
            setOnClickListener {
                val clean = normalizeUrl(setupUrlInput.text?.toString())
                if (clean == null) {
                    setupErrorText.text = "Please enter a valid https:// or http:// URL."
                    setupErrorText.visibility = View.VISIBLE
                } else {
                    setupErrorText.visibility = View.GONE
                    prefs.edit().putString("server_url", clean).apply()
                    setupOverlay.visibility = View.GONE
                    loadServer(clean)
                }
            }
        }
        btnRow.addView(setupCancelBtn, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = dp(10) })
        btnRow.addView(connectBtn)

        setupBox.addView(title)
        setupBox.addView(subtitle)
        setupBox.addView(setupUrlInput)
        setupBox.addView(setupErrorText)
        setupBox.addView(btnRow)
        setupOverlay.addView(setupBox)
        rootFrame.addView(setupOverlay)

        // Connection Error Overlay
        errorOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(28), dp(28), dp(28))
            setBackgroundColor(Color.parseColor("#E6070C14"))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        val errTitle = TextView(this).apply {
            text = "Cannot reach OnlyUs Server"
            textSize = 19f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }
        errorUrlText = TextView(this).apply {
            textSize = 12f
            setTextColor(Color.parseColor("#94A3B8"))
            gravity = Gravity.CENTER
            setPadding(0, dp(6), 0, dp(6))
        }
        errorDetailText = TextView(this).apply {
            textSize = 13f
            setTextColor(Color.parseColor("#CBD5E1"))
            gravity = Gravity.CENTER
            setPadding(0, dp(4), 0, dp(18))
        }
        val errBtns = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        val changeBtn = Button(this).apply {
            text = "Change Server"
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#1E293B"))
                cornerRadius = dp(10).toFloat()
            }
            setPadding(dp(16), dp(8), dp(16), dp(8))
            setOnClickListener { showServerSetup(canCancel = true) }
        }
        val retryBtn = Button(this).apply {
            text = "Retry"
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#10B981"))
                cornerRadius = dp(10).toFloat()
            }
            setPadding(dp(20), dp(8), dp(20), dp(8))
            setOnClickListener {
                errorOverlay.visibility = View.GONE
                val u = currentOrigin?.toString()
                if (u != null) webView.loadUrl(u)
            }
        }
        errBtns.addView(changeBtn, LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT
        ).apply { marginEnd = dp(10) })
        errBtns.addView(retryBtn)

        errorOverlay.addView(errTitle)
        errorOverlay.addView(errorUrlText)
        errorOverlay.addView(errorDetailText)
        errorOverlay.addView(errBtns)
        rootFrame.addView(errorOverlay)

        setContentView(rootFrame)
    }

    private fun showServerSetup(canCancel: Boolean) {
        setupUrlInput.setText(savedServerUrl() ?: BuildConfig.DEFAULT_SERVER_URL)
        setupErrorText.visibility = View.GONE
        setupCancelBtn.visibility = if (canCancel) View.VISIBLE else View.GONE
        setupOverlay.visibility = View.VISIBLE
    }

    private fun loadServer(url: String) {
        currentOrigin = Uri.parse(url)
        errorOverlay.visibility = View.GONE
        webView.loadUrl(url)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView() {
        val ws = webView.settings
        ws.javaScriptEnabled = true
        ws.domStorageEnabled = true
        ws.databaseEnabled = true
        ws.allowFileAccess = true
        ws.allowContentAccess = true
        ws.mediaPlaybackRequiresUserGesture = false
        ws.javaScriptCanOpenWindowsAutomatically = true
        ws.setSupportMultipleWindows(true)
        ws.setGeolocationEnabled(true)
        ws.userAgentString = ws.userAgentString + " OnlyUsNative/1.0"
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.addJavascriptInterface(OnlyUsBridge(), "OnlyUsNative")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val target = request.url ?: return false
                val scheme = target.scheme?.lowercase() ?: ""
                if (scheme == "about" || scheme == "blob" || scheme == "data") return false
                if (scheme == "onlyus" && target.host.equals("settings", ignoreCase = true)) {
                    runOnUiThread { showServerSetup(canCancel = currentOrigin != null) }
                    return true
                }
                if (scheme == "http" || scheme == "https") {
                    if (isSameOrigin(target)) return false
                }
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, target))
                } catch (_: Exception) {}
                return true
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                loadingBar.visibility = View.VISIBLE
                errorOverlay.visibility = View.GONE
            }

            override fun onPageFinished(view: WebView, url: String?) {
                loadingBar.visibility = View.GONE
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (!request.isForMainFrame) return
                loadingBar.visibility = View.GONE
                errorUrlText.text = currentOrigin?.toString() ?: ""
                errorDetailText.text = error.description?.toString() ?: "Network error"
                errorOverlay.visibility = View.VISIBLE
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                runOnUiThread {
                    val needed = mutableListOf<String>()
                    for (res in request.resources) {
                        if (res == PermissionRequest.RESOURCE_VIDEO_CAPTURE && !hasPerm(Manifest.permission.CAMERA)) {
                            needed.add(Manifest.permission.CAMERA)
                        }
                        if (res == PermissionRequest.RESOURCE_AUDIO_CAPTURE && !hasPerm(Manifest.permission.RECORD_AUDIO)) {
                            needed.add(Manifest.permission.RECORD_AUDIO)
                        }
                    }
                    if (needed.isEmpty()) {
                        request.grant(request.resources)
                    } else {
                        pendingWebPermission?.deny()
                        pendingWebPermission = request
                        mediaPermissionLauncher.launch(needed.toTypedArray())
                    }
                }
            }

            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                if (hasPerm(Manifest.permission.ACCESS_FINE_LOCATION) || hasPerm(Manifest.permission.ACCESS_COARSE_LOCATION)) {
                    callback.invoke(origin, true, false)
                    return
                }
                pendingGeoOrigin = origin
                pendingGeoCallback = callback
                locationPermissionLauncher.launch(
                    arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
                )
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                return try {
                    val intent = fileChooserParams.createIntent()
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    this@MainActivity.filePathCallback = null
                    false
                }
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: android.os.Message
            ): Boolean {
                val href = view.hitTestResult.extra
                if (!href.isNullOrBlank()) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(href)))
                    } catch (_: Exception) {}
                }
                return false
            }
        }

        webView.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                val js = """
                    (async () => {
                      try {
                        const r = await fetch(${JSONObjectQuote(url)});
                        const b = await r.blob();
                        const rd = new FileReader();
                        rd.onloadend = () => window.OnlyUsNative.saveBase64(rd.result || "", ${JSONObjectQuote(URLUtil.guessFileName(url, contentDisposition, mimeType))});
                        rd.readAsDataURL(b);
                      } catch (e) {}
                    })();
                """.trimIndent()
                webView.evaluateJavascript(js, null)
                return@setDownloadListener
            }
            try {
                val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                val req = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimeType)
                    addRequestHeader("User-Agent", userAgent)
                    val cookies = CookieManager.getInstance().getCookie(url)
                    if (!cookies.isNullOrBlank()) addRequestHeader("Cookie", cookies)
                    setTitle(fileName)
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(req)
                Toast.makeText(this, "Downloading $fileName…", Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
                Toast.makeText(this, "Download failed", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun JSONObjectQuote(s: String): String =
        "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n") + "\""

    inner class OnlyUsBridge {
        @JavascriptInterface
        fun openServerSettings() {
            runOnUiThread { showServerSetup(canCancel = currentOrigin != null) }
        }

        @JavascriptInterface
        fun saveBase64(dataUrl: String, fileName: String) {
            try {
                val comma = dataUrl.indexOf(',')
                if (comma < 0) return
                val bytes = Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
                val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "onlyus-backup.onlyus" }
                val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
                dir.mkdirs()
                val out = File(dir, safeName)
                FileOutputStream(out).use { it.write(bytes) }
                runOnUiThread {
                    Toast.makeText(this@MainActivity, "Saved $safeName to Downloads", Toast.LENGTH_LONG).show()
                }
            } catch (_: Exception) {
                runOnUiThread {
                    Toast.makeText(this@MainActivity, "Could not save file", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }
}
