package com.devtodo.app.ui.screens

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.devtodo.app.R
import com.devtodo.app.data.remote.ApiClientException
import com.devtodo.app.data.remote.ApiFailureCategory
import com.devtodo.app.ui.theme.LocalAdaptiveInfo
import com.devtodo.app.ui.theme.TaskDockShapes
import kotlinx.coroutines.launch

/**
 * Material 3 Expressive Login & Hub Connection Screen.
 */
@Composable
fun LoginScreen(viewModel: MainViewModel, onLoginSuccess: () -> Unit) {
    val coroutineScope = rememberCoroutineScope()
    val focusManager = LocalFocusManager.current
    val haptic = LocalHapticFeedback.current
    val updateState by viewModel.appUpdateState.collectAsStateWithLifecycle()

    var hubUrl by rememberSaveable { mutableStateOf(viewModel.authManager.hubOrigin) }
    var username by rememberSaveable { mutableStateOf(viewModel.authManager.username ?: "") }
    var password by remember { mutableStateOf("") }
    var passwordVisible by rememberSaveable { mutableStateOf(false) }
    var isLoading by remember { mutableStateOf(false) }
    var errorMessage by rememberSaveable { mutableStateOf<String?>(null) }
    val isHttpHub = hubUrl.trimStart().startsWith("http://", ignoreCase = true)

    fun submit() {
        if (isLoading || username.isBlank() || password.isBlank() || hubUrl.isBlank()) return
        val origin = normalizedHubOrigin(hubUrl)
        if (origin == null) {
            errorMessage = "请输入完整的 HTTP 或 HTTPS 服务器地址"
            return
        }
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        isLoading = true
        errorMessage = null
        if (viewModel.authManager.hubOrigin != origin) viewModel.authManager.clearSession()
        viewModel.authManager.hubOrigin = origin
        coroutineScope.launch {
            val res = viewModel.api.login(username.trim(), password)
            isLoading = false
            if (res.isSuccess) {
                onLoginSuccess()
            } else {
                errorMessage =
                    when (val error = res.exceptionOrNull()) {
                        is ApiClientException ->
                            when (error.category) {
                                ApiFailureCategory.AUTH_REQUIRED -> "账号或密码错误，或登录会话已失效"
                                ApiFailureCategory.INCOMPATIBLE -> if (error.errorCode == "CLIENT_UPGRADE_REQUIRED")
                                    "请先更新 TaskDock 客户端" else "同步协议不兼容，请检查客户端和中枢版本"
                                ApiFailureCategory.SERVER_UNAVAILABLE -> "服务器暂不可用（HTTP ${error.statusCode}），请检查后端服务"
                                ApiFailureCategory.REQUEST_REJECTED -> {
                                    if (error.statusCode == 403) {
                                        "访问被拒绝，请检查账号权限和代理访问规则"
                                    } else if (error.statusCode == 404 || error.statusCode in 300..399) {
                                        "未找到登录接口，请检查中枢地址和反向代理"
                                    } else if (error.errorCode == "AUTH_CHALLENGE_INVALID") {
                                        "反向代理拦截了原生认证请求，请确保代理透传了客户端标头 (AUTH_CHALLENGE_INVALID)"
                                    } else {
                                        error.serverMessage
                                    }
                                }
                                ApiFailureCategory.CURSOR_EXPIRED -> error.serverMessage
                            }
                        is java.net.UnknownHostException -> "无法解析中枢域名，请检查服务器地址是否正确"
                        is java.net.SocketTimeoutException -> "连接中枢超时，请检查网络质量或代理穿透状态"
                        is javax.net.ssl.SSLException -> "安全连接失败，请检查中枢证书、域名和设备时间"
                        is java.io.IOException -> error.message?.takeIf { it.isNotBlank() } ?: "无法连接服务器，请检查网络和服务器地址"
                        else -> "登录失败，请检查服务器地址、账号和密码"
                    }
            }
        }
    }

    val adaptive = LocalAdaptiveInfo.current
    val useHorizontalCard = adaptive.useTwoPane || adaptive.isCompactLandscape

    @Composable
    fun BrandHeader(vertical: Boolean) {
        if (vertical) {
            Column(
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Image(
                    painter = painterResource(id = R.drawable.taskdock_launch_mark),
                    contentDescription = "TaskDock",
                    modifier = Modifier
                        .size(52.dp)
                        .clip(TaskDockShapes.Medium),
                )
                Text(
                    text = "TaskDock",
                    style = MaterialTheme.typography.headlineLarge.copy(fontWeight = FontWeight.Bold),
                    color = MaterialTheme.colorScheme.primary,
                )
                Text(
                    text = "个人任务自托管工作台",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text(
                    text = "离线优先 · 局域网/公网双向同步 · 平板与手机无缝协同",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.8f),
                )
            }
        } else {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Image(
                    painter = painterResource(id = R.drawable.taskdock_launch_mark),
                    contentDescription = "TaskDock",
                    modifier = Modifier
                        .size(40.dp)
                        .clip(TaskDockShapes.Medium),
                )
                Column {
                    Text(
                        text = "TaskDock",
                        style = MaterialTheme.typography.headlineMedium.copy(fontWeight = FontWeight.Bold),
                        color = MaterialTheme.colorScheme.primary,
                    )
                    Text(
                        text = "个人任务自托管工作台",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }

    @Composable
    fun LoginFields() {
        // Server origin input
        OutlinedTextField(
            enabled = !isLoading,
            value = hubUrl,
            onValueChange = { hubUrl = it },
            label = { Text("服务器中枢地址") },
            placeholder = { Text("http://192.168.x.x:48731") },
            singleLine = true,
            shape = TaskDockShapes.Medium,
            leadingIcon = {
                Icon(
                    Icons.Default.Dns,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            },
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Uri,
                imeAction = ImeAction.Next,
            ),
            keyboardActions = KeyboardActions(onNext = { focusManager.moveFocus(FocusDirection.Down) }),
            isError = errorMessage != null,
            supportingText = if (isHttpHub) {
                { Text("当前使用 HTTP，账号和密码会以明文传输，局域网外请优先使用 HTTPS") }
            } else null,
            modifier = Modifier.fillMaxWidth(),
        )

        // Username Input
        OutlinedTextField(
            enabled = !isLoading,
            value = username,
            onValueChange = { username = it },
            label = { Text("用户名") },
            singleLine = true,
            shape = TaskDockShapes.Medium,
            leadingIcon = {
                Icon(
                    Icons.Default.Person,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            },
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Text,
                imeAction = ImeAction.Next,
            ),
            keyboardActions = KeyboardActions(onNext = { focusManager.moveFocus(FocusDirection.Down) }),
            isError = errorMessage != null,
            modifier = Modifier.fillMaxWidth(),
        )

        // Password Input with Native Password Keyboard
        OutlinedTextField(
            enabled = !isLoading,
            value = password,
            onValueChange = { password = it },
            label = { Text("密码") },
            singleLine = true,
            shape = TaskDockShapes.Medium,
            leadingIcon = {
                Icon(
                    Icons.Default.Lock,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            },
            trailingIcon = {
                IconButton(onClick = { passwordVisible = !passwordVisible }) {
                    Icon(
                        if (passwordVisible) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                        contentDescription = if (passwordVisible) "隐藏密码" else "显示密码",
                    )
                }
            },
            visualTransformation = if (passwordVisible) VisualTransformation.None else PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Password,
                imeAction = ImeAction.Done,
            ),
            keyboardActions = KeyboardActions(onDone = { submit() }),
            isError = errorMessage != null,
            modifier = Modifier.fillMaxWidth(),
        )

        if (errorMessage != null) {
            Text(
                text = errorMessage ?: "",
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier.padding(top = 4.dp),
            )
        }

        Button(
            onClick = ::submit,
            enabled = !isLoading && username.isNotBlank() && password.isNotBlank() && hubUrl.isNotBlank(),
            shape = TaskDockShapes.FullPill,
            modifier = Modifier
                .fillMaxWidth()
                .height(50.dp),
        ) {
            if (isLoading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(22.dp),
                    color = MaterialTheme.colorScheme.onPrimary,
                    strokeWidth = 2.dp,
                )
            } else {
                Text(
                    text = "连接并登录",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
        LoginUpdatesAccess(
            state = updateState,
            onOpen = { viewModel.checkForUpdate(silent = true) },
            onCheck = { viewModel.checkForUpdate(silent = false) },
            onChannelChange = viewModel::setUpdateChannel,
            onDownload = viewModel::downloadUpdate,
            onCancelDownload = viewModel::cancelUpdateDownload,
            onInstall = viewModel::requestInstallDownloadedUpdate,
        )
    }

    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .fillMaxSize()
            .background(MaterialTheme.colorScheme.surface)
            .windowInsetsPadding(WindowInsets.safeDrawing)
            .imePadding()
            .padding(horizontal = 20.dp)
            .verticalScroll(rememberScrollState()),
    ) {
        Surface(
            shape = TaskDockShapes.LargeIncreased,
            color = MaterialTheme.colorScheme.surfaceContainerLow,
            tonalElevation = 2.dp,
            modifier = Modifier
                .widthIn(max = if (useHorizontalCard) 820.dp else 480.dp)
                .fillMaxWidth()
                .padding(vertical = if (adaptive.isCompactLandscape) 12.dp else 24.dp),
        ) {
            if (useHorizontalCard) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 28.dp, vertical = if (adaptive.isCompactLandscape) 18.dp else 28.dp),
                    horizontalArrangement = Arrangement.spacedBy(28.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(modifier = Modifier.weight(0.42f)) {
                        BrandHeader(vertical = true)
                    }
                    Column(
                        modifier = Modifier.weight(0.58f),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        LoginFields()
                    }
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 24.dp, vertical = 28.dp),
                    horizontalAlignment = Alignment.Start,
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    BrandHeader(vertical = false)
                    Spacer(modifier = Modifier.height(4.dp))
                    LoginFields()
                }
            }
        }
    }
}
