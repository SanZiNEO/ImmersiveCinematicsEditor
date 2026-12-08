package com.immersivecinematics.editor.webview;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.immersivecinematics.editor.Constants;
import com.immersivecinematics.editor.host.AuiEndpoint;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorHostApi;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorSessionApi;
import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Method;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.Consumer;

/**
 * 游戏内 WebUI 的仅回环 HTTP 服务：静态资源、宿主 RPC、预览覆盖层几何与模组协议 SSE。
 *
 * <p>安全边界：只绑定 {@code 127.0.0.1:0}；每个实例生成 256-bit 随机 token；所有
 * {@code POST /api/*} 校验 {@code X-IC-Token}，SSE 校验查询参数 {@code token}；同时
 * 校验 {@code Host} 精确等于本服务的 {@code 127.0.0.1:<port>}，防止回环服务被 DNS
 * rebinding 借用。不发送 CORS 头。{@code /__ic_host_config.js} 带
 * {@code Cross-Origin-Resource-Policy: same-origin}、{@code Cache-Control: no-store}
 * 与 {@code X-Content-Type-Options: nosniff}。</p>
 *
 * <p>SSE 每个客户端有独立写线程与有界队列：状态消息在拥塞时丢弃，关键消息优先保留；
 * SSE 写阻塞不占用 HTTP 工作线程。{@link #close()} 幂等，立即关闭端口、连接、流与线程。</p>
 */
public final class IngameWebServer implements AutoCloseable {

    /** 共享契约的静态资源根（classpath）。 */
    public static final String ASSET_ROOT = "assets/immersive_cinematics_editor/webui/";
    public static final String ENTRY_RESOURCE = ASSET_ROOT + "index.html";
    public static final String CONFIG_PATH = "/__ic_host_config.js";
    public static final String EVENTS_PATH = "/api/protocol/events";
    public static final String SEND_PATH = "/api/protocol/send";
    public static final String LAYOUT_PATH = "/api/preview/layout";
    public static final String HOST_PATH_PREFIX = "/api/host/";

    private static final Gson GSON = new GsonBuilder()
            .serializeNulls()
            .disableHtmlEscaping()
            .create();

    private static final SecureRandom RANDOM = new SecureRandom();

    private static final int MAX_HTTP_THREADS = 8;
    private static final int HTTP_BACKLOG = 32;
    private static final int MAX_JSON_BODY = 16 * 1024 * 1024;
    private static final int MAX_PROTOCOL_BODY = 16 * 1024 * 1024;
    private static final int MAX_STATIC_BYTES = 32 * 1024 * 1024;
    private static final int MAX_LAYOUT_OCCLUDERS = 4096;
    private static final int SSE_QUEUE_CAPACITY = 512;
    private static final long SSE_HEARTBEAT_MILLIS = 15_000L;

    private static final String CSP = String.join("; ",
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "media-src 'self' data: blob:",
            "font-src 'self' data:",
            "connect-src 'self'",
            "worker-src 'self' blob:",
            "object-src 'none'",
            "frame-src 'none'",
            "base-uri 'none'");

    private static final AtomicInteger HTTP_THREAD_IDS = new AtomicInteger();
    private static final AtomicInteger SSE_THREAD_IDS = new AtomicInteger();

    /** 预览覆盖层几何；遮挡矩形已归一化到 {@code [0, 1]}。 */
    public record PreviewLayout(boolean visible,
                                double x, double y, double width, double height,
                                List<double[]> occluders) {

        public PreviewLayout {
            if (occluders == null) {
                occluders = List.of();
            } else {
                List<double[]> copy = new ArrayList<>(occluders.size());
                for (double[] occluder : occluders) {
                    if (occluder != null && occluder.length >= 4) {
                        copy.add(occluder.clone());
                    }
                }
                occluders = List.copyOf(copy);
            }
        }
    }

    private final HttpServer httpServer;
    private final EditorHostApi host;
    private final IngameHostHandler handler;
    private final Consumer<PreviewLayout> onLayout;
    private final ExecutorService httpExecutor;
    private final ExecutorService sseExecutor;
    private final String token;
    private final String hostHeader;
    private final int port;
    private final String entryUrl;
    private final AuiEndpoint endpoint;
    private final List<SseClient> clients = new CopyOnWriteArrayList<>();
    private final AtomicBoolean closed = new AtomicBoolean();

    private IngameWebServer(HttpServer httpServer,
                            ExecutorService httpExecutor,
                            EditorHostApi host,
                            IngameHostHandler handler,
                            Consumer<PreviewLayout> onLayout) throws IOException {
        this.httpServer = httpServer;
        this.httpExecutor = httpExecutor;
        this.host = host;
        this.handler = handler;
        this.onLayout = onLayout;
        this.port = httpServer.getAddress().getPort();
        this.hostHeader = "127.0.0.1:" + port;
        this.entryUrl = "http://" + hostHeader + "/";
        this.token = newToken();
        this.endpoint = createEndpoint();
        openEndpoint(endpoint);
        this.sseExecutor = Executors.newCachedThreadPool(new ThreadFactory() {
            @Override
            public Thread newThread(Runnable task) {
                Thread thread = new Thread(task,
                        "ic-webui-sse-" + SSE_THREAD_IDS.incrementAndGet());
                thread.setDaemon(true);
                return thread;
            }
        });
    }

    /**
     * 启动仅回环服务。
     *
     * @param host     主模组编辑器宿主；协议消息交给 {@code host.sessions()}
     * @param handler  宿主 RPC 实现；不得为 {@code null}
     * @param onLayout 覆盖层几何回调（可空）；在 HTTP 工作线程调用，实现方自行切客户端线程
     * @throws IOException 无法绑定回环端口或无法建立 AUI 端点
     */
    public static IngameWebServer start(EditorHostApi host,
                                        IngameHostHandler handler,
                                        Consumer<PreviewLayout> onLayout) throws IOException {
        Objects.requireNonNull(handler, "handler");
        InetAddress loopback;
        try {
            loopback = InetAddress.getByName("127.0.0.1");
        } catch (IOException failure) {
            throw new IOException("无法解析回环地址", failure);
        }
        HttpServer http = HttpServer.create(new InetSocketAddress(loopback, 0), HTTP_BACKLOG);
        ExecutorService httpExecutor = Executors.newFixedThreadPool(
                MAX_HTTP_THREADS, new ThreadFactory() {
                    @Override
                    public Thread newThread(Runnable task) {
                        Thread thread = new Thread(task,
                                "ic-webui-http-" + HTTP_THREAD_IDS.incrementAndGet());
                        thread.setDaemon(true);
                        return thread;
                    }
                });
        IngameWebServer server = null;
        try {
            server = new IngameWebServer(http, httpExecutor, host, handler, onLayout);
            http.createContext("/", server::handleExchange);
            http.setExecutor(httpExecutor);
            http.start();
            return server;
        } catch (IOException | RuntimeException | LinkageError failure) {
            if (server != null) {
                server.close();
            } else {
                try {
                    http.stop(0);
                } catch (RuntimeException ignored) {
                    // 尚未 start 的 HttpServer 可能拒绝 stop。
                }
                httpExecutor.shutdownNow();
            }
            if (failure instanceof LinkageError linkage) {
                throw linkage;
            }
            if (failure instanceof IOException io) {
                throw io;
            }
            throw new IOException("无法启动游戏内 WebUI 服务", failure);
        }
    }

    /** 本实例登记到主模组会话层的端点；attach/detach 由游戏内屏幕负责。 */
    public AuiEndpoint endpoint() {
        return endpoint;
    }

    /** WebView2 入口 URL（以 {@code /} 结尾）。 */
    public String entryUrl() {
        return entryUrl;
    }

    /**
     * 向所有已就绪 SSE 发送 {@code close_request}：每个就绪客户端都会尝试投递，但只有至少
     * 一个客户端真正接收（未关闭、队列可容纳关键事件）时才算送达。
     *
     * @return 是否至少有一个已就绪的 SSE 接收者实际接收了事件
     */
    public boolean emitCloseRequest() {
        boolean delivered = false;
        for (SseClient client : clients) {
            if (!client.isReady()) {
                continue;
            }
            if (client.offer("close_request", "{}", true)) {
                delivered = true;
            }
        }
        return delivered;
    }

    /** 幂等关闭：先断开 SSE 客户端，再停监听与线程池。 */
    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        for (SseClient client : clients) {
            client.close();
        }
        clients.clear();
        closeEndpoint(endpoint);
        try {
            httpServer.stop(0);
        } catch (RuntimeException failure) {
            Constants.LOG.warn("IngameWebServer stop failed", failure);
        }
        sseExecutor.shutdownNow();
        httpExecutor.shutdownNow();
        handler.close();
    }

    // ========== 端点 ==========

    private AuiEndpoint createEndpoint() {
        String endpointId = "aui-web-" + UUID.randomUUID().toString()
                .replace("-", "").substring(0, 12);
        return new AuiEndpoint(endpointId, new AuiEndpoint.Wire() {
            @Override
            public void onState(String json) {
                broadcast(json, false);
            }

            @Override
            public boolean onCritical(String json) {
                return broadcast(json, true);
            }
        });
    }

    /**
     * AuiEndpoint 的打开标志由 host 包的桥维护；本包不能直接调用包私有 setOpen。
     * 使用反射打开一次，失败时直接让启动失败，避免协议通道静默变成只写黑洞。
     */
    private static void openEndpoint(AuiEndpoint endpoint) throws IOException {
        if (!setEndpointOpen(endpoint, true)) {
            throw new IOException("无法打开 AUI 端点");
        }
    }

    private static void closeEndpoint(AuiEndpoint endpoint) {
        if (endpoint == null || !endpoint.isOpen()) {
            return;
        }
        setEndpointOpen(endpoint, false);
    }

    private static boolean setEndpointOpen(AuiEndpoint endpoint, boolean open) {
        try {
            Method setOpen = AuiEndpoint.class.getDeclaredMethod("setOpen", boolean.class);
            setOpen.setAccessible(true);
            setOpen.invoke(endpoint, open);
            return true;
        } catch (ReflectiveOperationException | RuntimeException failure) {
            Constants.LOG.warn("IngameWebServer endpoint state update failed", failure);
            return false;
        }
    }

    private boolean broadcast(String json, boolean critical) {
        if (json == null || closed.get()) {
            return false;
        }
        boolean anyAccepted = false;
        for (SseClient client : clients) {
            if (client.offer("msg", json, critical)) {
                anyAccepted = true;
            }
        }
        return anyAccepted;
    }

    private void removeClient(SseClient client) {
        clients.remove(client);
    }

    // ========== HTTP 路由 ==========

    private void handleExchange(HttpExchange exchange) {
        boolean keepOpen = false;
        try {
            if (closed.get()) {
                sendJson(exchange, 503, error("服务已关闭"));
                return;
            }
            if (!hostMatches(exchange)) {
                sendJson(exchange, 403, error("非法的 Host"));
                return;
            }
            keepOpen = route(exchange);
        } catch (Exception | LinkageError failure) {
            Constants.LOG.warn("IngameWebServer request failed", failure);
            try {
                sendJson(exchange, 500, error("宿主内部错误"));
            } catch (IOException ignored) {
                // 响应已开始 / 连接已断开：只能放弃。
            }
        } finally {
            if (!keepOpen) {
                try {
                    exchange.close();
                } catch (RuntimeException ignored) {
                    // 已关闭。
                }
            }
        }
    }

    private boolean route(HttpExchange exchange) throws IOException {
        String path = exchange.getRequestURI().getPath();
        if (path == null || path.isEmpty()) {
            path = "/";
        }
        String method = exchange.getRequestMethod();
        if (CONFIG_PATH.equals(path)) {
            if (!"GET".equalsIgnoreCase(method)) {
                methodNotAllowed(exchange, "GET");
            } else {
                serveConfigScript(exchange);
            }
            return false;
        }
        if (path.startsWith("/api/")) {
            if ("POST".equalsIgnoreCase(method) && !headerTokenValid(exchange)) {
                sendJson(exchange, 403, error("forbidden"));
                return false;
            }
            if (EVENTS_PATH.equals(path)) {
                return handleEvents(exchange);
            }
            if (LAYOUT_PATH.equals(path)) {
                handleLayout(exchange);
                return false;
            }
            if (SEND_PATH.equals(path)) {
                handleProtocolSend(exchange);
                return false;
            }
            if (path.startsWith(HOST_PATH_PREFIX)) {
                handleHostRpc(exchange, path.substring(HOST_PATH_PREFIX.length()));
                return false;
            }
            sendJson(exchange, 404, error("未知 API 路径"));
            return false;
        }
        if (!"GET".equalsIgnoreCase(method)) {
            methodNotAllowed(exchange, "GET");
            return false;
        }
        serveStatic(exchange, path);
        return false;
    }

    private boolean hostMatches(HttpExchange exchange) {
        String host = exchange.getRequestHeaders().getFirst("Host");
        return host != null && hostHeader.equalsIgnoreCase(host);
    }

    private boolean headerTokenValid(HttpExchange exchange) {
        return constantTimeEquals(token, exchange.getRequestHeaders().getFirst("X-IC-Token"));
    }

    // ========== 宿主 RPC ==========

    private void handleHostRpc(HttpExchange exchange, String method) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            methodNotAllowed(exchange, "POST");
            return;
        }
        if (!headerTokenValid(exchange)) {
            sendJson(exchange, 403, error("forbidden"));
            return;
        }
        if (method == null || method.isBlank()) {
            sendJson(exchange, 400, error("缺少宿主方法名"));
            return;
        }
        JsonObject params;
        try {
            params = readJsonObject(exchange, MAX_JSON_BODY);
        } catch (BadRequest failure) {
            sendJson(exchange, 400, error(failure.getMessage()));
            return;
        } catch (RequestTooLarge failure) {
            sendJson(exchange, 413, error("请求体过大"));
            return;
        }
        JsonElement result;
        try {
            result = handler.call(method, params);
        } catch (Exception failure) {
            sendJson(exchange, 200, error(messageOf(failure)));
            return;
        }
        JsonObject envelope = new JsonObject();
        envelope.addProperty("ok", true);
        envelope.add("result", result == null ? com.google.gson.JsonNull.INSTANCE : result);
        sendJson(exchange, 200, envelope);
    }

    // ========== 预览布局 ==========

    private void handleLayout(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            methodNotAllowed(exchange, "POST");
            return;
        }
        if (!headerTokenValid(exchange)) {
            sendJson(exchange, 403, error("forbidden"));
            return;
        }
        JsonObject body;
        try {
            body = readJsonObject(exchange, MAX_JSON_BODY);
        } catch (BadRequest failure) {
            sendJson(exchange, 400, error(failure.getMessage()));
            return;
        } catch (RequestTooLarge failure) {
            sendJson(exchange, 413, error("请求体过大"));
            return;
        }
        PreviewLayout layout;
        try {
            layout = parseLayout(body);
        } catch (BadRequest failure) {
            sendJson(exchange, 400, error(failure.getMessage()));
            return;
        }
        if (onLayout != null) {
            try {
                onLayout.accept(layout);
            } catch (RuntimeException failure) {
                Constants.LOG.warn("IngameWebServer layout consumer failed", failure);
                sendJson(exchange, 500, error("预览布局回调失败"));
                return;
            }
        }
        JsonObject ok = new JsonObject();
        ok.addProperty("ok", true);
        sendJson(exchange, 200, ok);
    }

    private static PreviewLayout parseLayout(JsonObject body) throws BadRequest {
        boolean visible = booleanOf(body, "visible", false);
        double x = 0.0d;
        double y = 0.0d;
        double width = 0.0d;
        double height = 0.0d;
        JsonElement rectElement = body.get("rect");
        if (rectElement != null && !rectElement.isJsonNull()) {
            if (!rectElement.isJsonObject()) {
                throw new BadRequest("rect 必须是对象");
            }
            JsonObject rect = rectElement.getAsJsonObject();
            x = finiteNumber(rect, "x", "rect.x");
            y = finiteNumber(rect, "y", "rect.y");
            width = Math.max(0.0d, finiteNumber(rect, "width", "rect.width"));
            height = Math.max(0.0d, finiteNumber(rect, "height", "rect.height"));
        } else if (visible) {
            throw new BadRequest("visible=true 时必须提供 rect");
        }

        List<double[]> occluders = new ArrayList<>();
        JsonElement occluderElement = body.get("occluders");
        if (occluderElement != null && !occluderElement.isJsonNull()) {
            if (!occluderElement.isJsonArray()) {
                throw new BadRequest("occluders 必须是数组");
            }
            JsonArray array = occluderElement.getAsJsonArray();
            if (array.size() > MAX_LAYOUT_OCCLUDERS) {
                throw new BadRequest("occluders 数量过多");
            }
            for (JsonElement element : array) {
                if (element == null || !element.isJsonObject()) {
                    throw new BadRequest("occluders 元素必须是对象");
                }
                JsonObject item = element.getAsJsonObject();
                double ox = clamp01(finiteNumber(item, "x", "occluders.x"));
                double oy = clamp01(finiteNumber(item, "y", "occluders.y"));
                double ow = clamp01(finiteNumber(item, "width", "occluders.width"));
                double oh = clamp01(finiteNumber(item, "height", "occluders.height"));
                if (ow <= 0.0d || oh <= 0.0d) {
                    continue;
                }
                occluders.add(new double[]{ox, oy, ow, oh});
            }
        }
        return new PreviewLayout(visible, x, y, width, height, occluders);
    }

    private static double finiteNumber(JsonObject object, String key, String label)
            throws BadRequest {
        JsonElement element = object.get(key);
        if (element == null || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isNumber()) {
            throw new BadRequest(label + " 必须是数字");
        }
        double value = element.getAsDouble();
        if (!Double.isFinite(value)) {
            throw new BadRequest(label + " 必须是有限数字");
        }
        return value;
    }

    private static double clamp01(double value) {
        return Math.max(0.0d, Math.min(1.0d, value));
    }

    private static boolean booleanOf(JsonObject object, String key, boolean fallback) {
        JsonElement element = object.get(key);
        if (element == null || !element.isJsonPrimitive()
                || !element.getAsJsonPrimitive().isBoolean()) {
            return fallback;
        }
        return element.getAsBoolean();
    }

    // ========== 模组协议 ==========

    private void handleProtocolSend(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            methodNotAllowed(exchange, "POST");
            return;
        }
        if (!headerTokenValid(exchange)) {
            sendJson(exchange, 403, error("forbidden"));
            return;
        }
        byte[] body;
        try {
            body = readBody(exchange, MAX_PROTOCOL_BODY);
        } catch (RequestTooLarge failure) {
            sendJson(exchange, 413, error("协议消息过大"));
            return;
        }
        String raw = new String(body, StandardCharsets.UTF_8);
        if (raw.isBlank()) {
            sendJson(exchange, 400, error("协议消息为空"));
            return;
        }
        EditorSessionApi sessions;
        try {
            sessions = host.sessions();
        } catch (RuntimeException | LinkageError failure) {
            sessions = null;
        }
        if (sessions == null) {
            sendJson(exchange, 503, error("编辑器会话不可用"));
            return;
        }
        try {
            sessions.handle(raw, endpoint);
        } catch (RuntimeException | LinkageError failure) {
            sendJson(exchange, 503, error("协议转发失败: " + messageOf(failure)));
            return;
        }
        JsonObject ok = new JsonObject();
        ok.addProperty("ok", true);
        sendJson(exchange, 200, ok);
    }

    private boolean handleEvents(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            methodNotAllowed(exchange, "GET");
            return false;
        }
        String supplied = queryToken(exchange);
        if (!constantTimeEquals(token, supplied)) {
            sendJson(exchange, 403, error("forbidden"));
            return false;
        }
        if (closed.get()) {
            sendJson(exchange, 503, error("服务已关闭"));
            return false;
        }

        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", "text/event-stream; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        headers.set("Connection", "keep-alive");
        headers.set("X-Accel-Buffering", "no");
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("Cross-Origin-Resource-Policy", "same-origin");
        exchange.sendResponseHeaders(200, 0);

        SseClient client = new SseClient(this, exchange);
        // 先让 ready 入队，再加入广播集合，避免并发的 msg 抢先于 ready。
        client.offer("ready", "{}", true);
        clients.add(client);
        client.setReady(true);
        try {
            sseExecutor.execute(client);
        } catch (RejectedExecutionException failure) {
            clients.remove(client);
            client.close();
            return false;
        }
        return true;
    }

    private String queryToken(HttpExchange exchange) {
        String rawQuery = exchange.getRequestURI().getRawQuery();
        if (rawQuery == null || rawQuery.isEmpty()) {
            return null;
        }
        for (String part : rawQuery.split("&")) {
            int equals = part.indexOf('=');
            String key = equals < 0 ? part : part.substring(0, equals);
            String value = equals < 0 ? "" : part.substring(equals + 1);
            try {
                if ("token".equals(URLDecoder.decode(key, StandardCharsets.UTF_8))) {
                    return URLDecoder.decode(value, StandardCharsets.UTF_8);
                }
            } catch (IllegalArgumentException malformed) {
                return null;
            }
        }
        return null;
    }

    // ========== 静态资源 / 配置注入 ==========

    private void serveConfigScript(HttpExchange exchange) throws IOException {
        JsonObject config = new JsonObject();
        config.addProperty("token", token);
        config.addProperty("version", IngameHostHandler.VERSION);
        config.addProperty("workspaceRoot", handler.workspaceRoot());
        byte[] body = ("window.__IC_INGAME_HOST__ = " + GSON.toJson(config) + ";\n")
                .getBytes(StandardCharsets.UTF_8);
        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", "application/javascript; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("Cross-Origin-Resource-Policy", "same-origin");
        sendBytes(exchange, 200, body);
    }

    private void serveStatic(HttpExchange exchange, String path) throws IOException {
        String relative = path;
        while (relative.startsWith("/")) {
            relative = relative.substring(1);
        }
        if (relative.isEmpty()) {
            relative = "index.html";
        }
        if (relative.endsWith("/")) {
            relative += "index.html";
        }
        if (relative.indexOf('\\') >= 0 || relative.indexOf('\0') >= 0) {
            sendText(exchange, 400, "Bad Request", "text/plain; charset=utf-8");
            return;
        }
        StringBuilder safe = new StringBuilder();
        for (String segment : relative.split("/", -1)) {
            if (segment.isEmpty()) {
                continue;
            }
            if (".".equals(segment) || "..".equals(segment)) {
                sendText(exchange, 403, "Forbidden", "text/plain; charset=utf-8");
                return;
            }
            if (safe.length() > 0) {
                safe.append('/');
            }
            safe.append(segment);
        }
        String resourceName = safe.toString();
        if (resourceName.isEmpty()) {
            resourceName = "index.html";
        }
        byte[] body = readResource(ASSET_ROOT + resourceName);
        if (body == null) {
            sendText(exchange, 404, "Not Found", "text/plain; charset=utf-8");
            return;
        }
        if ("index.html".equals(resourceName)) {
            body = injectHostConfig(body);
        }
        String contentType = contentTypeOf(resourceName);
        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", contentType);
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("Cache-Control", "index.html".equals(resourceName) ? "no-store" : "no-cache");
        if (contentType.startsWith("text/html")) {
            headers.set("Content-Security-Policy", CSP);
        }
        sendBytes(exchange, 200, body);
    }

    private static byte[] readResource(String name) throws IOException {
        ClassLoader loader = IngameWebServer.class.getClassLoader();
        InputStream input = loader == null
                ? ClassLoader.getSystemResourceAsStream(name)
                : loader.getResourceAsStream(name);
        if (input == null) {
            return null;
        }
        try (InputStream stream = input) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int read;
            int total = 0;
            while ((read = stream.read(buffer)) >= 0) {
                if (read == 0) {
                    continue;
                }
                total += read;
                if (total > MAX_STATIC_BYTES) {
                    throw new IOException("静态资源过大: " + name);
                }
                out.write(buffer, 0, read);
            }
            return out.toByteArray();
        }
    }

    /**
     * 在 index.html 的 {@code <head>} 内、首个 {@code <script} 之前插入外部配置脚本；
     * 没有 head / script 时退回 head 末尾、body 开头。CSP 为 {@code script-src 'self'}，
     * 因此必须是同源外部脚本而不是内联脚本。
     */
    private static byte[] injectHostConfig(byte[] html) {
        String text = new String(html, StandardCharsets.UTF_8);
        if (indexOfIgnoreCase(text, "__ic_host_config.js", 0) >= 0) {
            return html;
        }
        String tag = "<script src=\"" + CONFIG_PATH + "\"></script>";
        int insert = -1;
        int head = indexOfIgnoreCase(text, "<head", 0);
        if (head >= 0) {
            int headOpenEnd = text.indexOf('>', head + 5);
            int headClose = indexOfIgnoreCase(text, "</head",
                    headOpenEnd < 0 ? head : headOpenEnd);
            if (headOpenEnd >= 0) {
                int firstScript = indexOfIgnoreCase(text, "<script", headOpenEnd);
                if (firstScript >= 0 && (headClose < 0 || firstScript < headClose)) {
                    insert = firstScript;
                } else if (headClose >= 0) {
                    insert = headClose;
                } else {
                    insert = headOpenEnd + 1;
                }
            }
        }
        if (insert < 0) {
            int body = indexOfIgnoreCase(text, "<body", 0);
            if (body >= 0) {
                int bodyOpenEnd = text.indexOf('>', body + 5);
                insert = bodyOpenEnd >= 0 ? bodyOpenEnd + 1 : body;
            }
        }
        if (insert < 0) {
            insert = 0;
        }
        String injected = text.substring(0, insert) + tag + text.substring(insert);
        return injected.getBytes(StandardCharsets.UTF_8);
    }

    private static int indexOfIgnoreCase(String text, String needle, int from) {
        int start = Math.max(0, from);
        int last = text.length() - needle.length();
        for (int index = start; index <= last; index++) {
            if (text.regionMatches(true, index, needle, 0, needle.length())) {
                return index;
            }
        }
        return -1;
    }

    private static String contentTypeOf(String resourceName) {
        int dot = resourceName.lastIndexOf('.');
        String extension = dot < 0 ? "" : resourceName.substring(dot + 1).toLowerCase(Locale.ROOT);
        return switch (extension) {
            case "html", "htm" -> "text/html; charset=utf-8";
            case "js", "mjs" -> "application/javascript; charset=utf-8";
            case "css" -> "text/css; charset=utf-8";
            case "json", "map" -> "application/json; charset=utf-8";
            case "svg" -> "image/svg+xml";
            case "png" -> "image/png";
            case "jpg", "jpeg" -> "image/jpeg";
            case "gif" -> "image/gif";
            case "webp" -> "image/webp";
            case "ico" -> "image/x-icon";
            case "woff" -> "font/woff";
            case "woff2" -> "font/woff2";
            case "ttf" -> "font/ttf";
            case "otf" -> "font/otf";
            case "wasm" -> "application/wasm";
            case "txt" -> "text/plain; charset=utf-8";
            case "mp3" -> "audio/mpeg";
            case "wav" -> "audio/wav";
            case "ogg" -> "audio/ogg";
            case "m4a" -> "audio/mp4";
            case "mp4" -> "video/mp4";
            case "webm" -> "video/webm";
            default -> "application/octet-stream";
        };
    }

    // ========== 请求 / 响应 ==========

    private static JsonObject readJsonObject(HttpExchange exchange, int maxBytes)
            throws IOException, BadRequest, RequestTooLarge {
        byte[] body = readBody(exchange, maxBytes);
        if (body.length == 0) {
            return new JsonObject();
        }
        try {
            JsonElement parsed = JsonParser.parseString(new String(body, StandardCharsets.UTF_8));
            if (parsed == null || !parsed.isJsonObject()) {
                throw new BadRequest("请求体必须是 JSON 对象");
            }
            return parsed.getAsJsonObject();
        } catch (BadRequest failure) {
            throw failure;
        } catch (RuntimeException | StackOverflowError malformed) {
            throw new BadRequest("请求体不是合法 JSON");
        }
    }

    private static byte[] readBody(HttpExchange exchange, int maxBytes)
            throws IOException, RequestTooLarge {
        String lengthText = exchange.getRequestHeaders().getFirst("Content-Length");
        if (lengthText != null) {
            try {
                long length = Long.parseLong(lengthText.trim());
                if (length > maxBytes) {
                    throw new RequestTooLarge();
                }
            } catch (NumberFormatException ignored) {
                // 交给实际读取限制。
            }
        }
        InputStream input = exchange.getRequestBody();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        int total = 0;
        while ((read = input.read(buffer)) >= 0) {
            if (read == 0) {
                continue;
            }
            total += read;
            if (total > maxBytes) {
                throw new RequestTooLarge();
            }
            out.write(buffer, 0, read);
        }
        return out.toByteArray();
    }

    private static void methodNotAllowed(HttpExchange exchange, String allow) throws IOException {
        exchange.getResponseHeaders().set("Allow", allow);
        sendJson(exchange, 405, error("Method Not Allowed"));
    }

    private static void sendJson(HttpExchange exchange, int status, JsonElement body)
            throws IOException {
        byte[] bytes = GSON.toJson(body).getBytes(StandardCharsets.UTF_8);
        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        headers.set("X-Content-Type-Options", "nosniff");
        sendBytes(exchange, status, bytes);
    }

    private static void sendText(HttpExchange exchange, int status,
                                 String body, String contentType) throws IOException {
        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", contentType);
        headers.set("X-Content-Type-Options", "nosniff");
        sendBytes(exchange, status, body.getBytes(StandardCharsets.UTF_8));
    }

    private static void sendBytes(HttpExchange exchange, int status, byte[] body)
            throws IOException {
        if (body == null) {
            body = new byte[0];
        }
        if (body.length == 0) {
            exchange.sendResponseHeaders(status, -1);
            return;
        }
        exchange.sendResponseHeaders(status, body.length);
        if (!"HEAD".equalsIgnoreCase(exchange.getRequestMethod())) {
            try (OutputStream output = exchange.getResponseBody()) {
                output.write(body);
            }
        }
    }

    private static JsonObject error(String message) {
        JsonObject error = new JsonObject();
        error.addProperty("ok", false);
        error.addProperty("error", message == null || message.isBlank() ? "unknown error" : message);
        return error;
    }

    private static String messageOf(Throwable failure) {
        String message = failure.getMessage();
        if (message == null || message.isBlank()) {
            return failure.getClass().getSimpleName();
        }
        return message;
    }

    private static String newToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        StringBuilder hex = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            hex.append(Character.forDigit((value >> 4) & 0xF, 16));
            hex.append(Character.forDigit(value & 0xF, 16));
        }
        return hex.toString();
    }

    private static boolean constantTimeEquals(String expected, String supplied) {
        if (expected == null || supplied == null) {
            return false;
        }
        byte[] left = expected.getBytes(StandardCharsets.UTF_8);
        byte[] right = supplied.getBytes(StandardCharsets.UTF_8);
        return MessageDigest.isEqual(left, right);
    }

    // ========== SSE ==========

    private static final class SseClient implements Runnable {

        private final ArrayDeque<SseEvent> queue = new ArrayDeque<>();
        private final Object lock = new Object();
        private final HttpExchange exchange;
        private final IngameWebServer server;
        private final AtomicBoolean closed = new AtomicBoolean();
        private volatile boolean ready;
        private volatile Thread thread;

        SseClient(IngameWebServer server, HttpExchange exchange) {
            this.server = server;
            this.exchange = exchange;
        }

        boolean isReady() {
            return ready && !closed.get();
        }

        void setReady(boolean ready) {
            this.ready = ready;
        }

        boolean offer(String name, String data, boolean critical) {
            if (closed.get()) {
                return false;
            }
            synchronized (lock) {
                if (closed.get()) {
                    return false;
                }
                if (queue.size() >= SSE_QUEUE_CAPACITY) {
                    if (critical) {
                        if (!removeFirstNonCritical()) {
                            return false;
                        }
                    } else {
                        // 状态允许丢弃：丢新帧，保留队列里的关键消息。
                        return true;
                    }
                }
                queue.addLast(new SseEvent(name, data, critical));
                lock.notifyAll();
                return true;
            }
        }

        private boolean removeFirstNonCritical() {
            Iterator<SseEvent> iterator = queue.iterator();
            while (iterator.hasNext()) {
                if (!iterator.next().critical) {
                    iterator.remove();
                    return true;
                }
            }
            return false;
        }

        @Override
        public void run() {
            thread = Thread.currentThread();
            try {
                OutputStream output = exchange.getResponseBody();
                write(output, "retry: 1500\n\n");
                while (!closed.get() && !server.closed.get()) {
                    SseEvent event;
                    synchronized (lock) {
                        if (queue.isEmpty()) {
                            lock.wait(SSE_HEARTBEAT_MILLIS);
                        }
                        event = queue.pollFirst();
                    }
                    if (event == null) {
                        write(output, ": ping\n\n");
                        continue;
                    }
                    write(output, event.frame());
                }
            } catch (IOException | InterruptedException ignored) {
                // 客户端断开 / 服务关闭。
            } finally {
                close();
                server.removeClient(this);
            }
        }

        private static void write(OutputStream output, String text) throws IOException {
            output.write(text.getBytes(StandardCharsets.UTF_8));
            output.flush();
        }

        void close() {
            if (!closed.compareAndSet(false, true)) {
                return;
            }
            synchronized (lock) {
                lock.notifyAll();
            }
            try {
                exchange.close();
            } catch (RuntimeException ignored) {
                // 已关闭。
            }
            Thread writer = thread;
            if (writer != null && writer != Thread.currentThread()) {
                writer.interrupt();
            }
        }
    }

    private static final class SseEvent {
        private final String name;
        private final String data;
        private final boolean critical;

        SseEvent(String name, String data, boolean critical) {
            this.name = name;
            this.data = data == null ? "" : data;
            this.critical = critical;
        }

        String frame() {
            StringBuilder frame = new StringBuilder();
            frame.append("event: ").append(name).append('\n');
            String normalized = data.replace("\r", "");
            for (String line : normalized.split("\n", -1)) {
                frame.append("data: ").append(line).append('\n');
            }
            frame.append('\n');
            return frame.toString();
        }
    }

    // ========== 请求异常 ==========

    private static final class BadRequest extends Exception {
        BadRequest(String message) {
            super(message);
        }
    }

    private static final class RequestTooLarge extends Exception {
        RequestTooLarge() {
            super("request too large");
        }
    }
}
