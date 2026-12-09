package com.immersivecinematics.editor.webview;

import com.immersivecinematics.editor.Constants;
import com.immersivecinematics.editor.EditorPreview;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorEndpoint;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorFlightControl;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorHostApi;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorSessionApi;
import com.immersivecinematics.immersive_cinematics.control.FlightModeManager;
import com.sighs.apricityui.element.Iframe;
import com.sighs.apricityui.init.Document;
import com.sighs.apricityui.init.Element;
import com.sighs.apricityui.screen.ApricityScreen;
import com.sighs.apricityui.spi.AuiServices;
import com.sighs.apricityui.spi.AuiWebViewService;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import org.lwjgl.glfw.GLFW;

import java.io.IOException;
import java.nio.file.Path;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * ApricityUI 1.3.2 全屏 WebUI 载体：页面只放一个贴满窗口的 {@code <iframe>}（WebView2）和
 * 宿主预览元素 {@code <editor-preview>}，编辑器界面本身由内置 WebUI 提供。
 *
 * <p>载体判定：只有 AUI 的 WebView 后端明确可用（{@link AuiWebViewService#isAvailable()}）
 * 且本模板在 classpath 中存在时才启用；任何检测失败、端口/会话启动失败或建页失败都返回
 * {@code false}，不再回落到原生 AUI 界面——是否向玩家提示由载体入口决定。运行中不再
 * 切换形态，避免页面状态与端口生命周期交错。</p>
 *
 * <p>职责：HTTP/SSE 由 {@link IngameWebServer} 负责；本类只管文档、端点 attach/detach、
 * 预览元素布局与遮挡、飞控输入与关闭守卫。关闭请求走一次 WebUI 未保存守卫（SSE
 * {@code close_request}），没有就绪 SSE 或守卫窗口内再次请求时直接关闭。</p>
 *
 * <p>线程契约：{@link #open(EditorHostApi)} / {@link #close()} / {@link #isOpen()} 只在
 * 客户端线程调用；HTTP 线程的布局与宿主回调会切回客户端线程，关闭后到达的回调全部丢弃。
 * 释放幂等，并在文档销毁前完成端点注销、服务停止与帧租约归还。</p>
 */
public final class WebViewEditorScreen extends ApricityScreen {

    /** AUI 模板路径：classpath {@code assets/apricityui/apricity/editor/webview.html}。 */
    public static final String TEMPLATE_PATH = "editor/webview.html";

    /** 载体检测用的明确 classpath entry。 */
    private static final String TEMPLATE_RESOURCE = "assets/apricityui/apricity/" + TEMPLATE_PATH;

    private static final String FRAME_ID = "webui-frame";
    private static final String PREVIEW_ID = "editor-preview";

    /**
     * AUI 1.3.2 原生后端（webview_host.cpp）在光栅面积严格大于 1920×1080 时，交互期间会强行
     * 降到 0.5× 并反复调用 SetWindowPos/SetBoundsAndZoomFactor 重排丢帧。把全屏 iframe 的光栅
     * 面积压在 1080p 以内既可彻底绕开该路径，又让 WebView2 CapturePreview 处于流畅区间；
     * 3D 预览由 {@link EditorPreview} 直接绘制 GPU FBO，不受此缩比影响。
     */
    private static final long MAX_IFRAME_RASTER_PIXELS = 1920L * 1080L;
    private static final double MIN_CAPTURE_SCALE = 0.25d;

    /** 当前打开的实例；只在客户端线程读写。 */
    private static WebViewEditorScreen active;

    private final EditorHostApi host;

    private IngameWebServer server;
    private IngameHostHandler handler;
    private EditorSessionApi attachedSession;
    private EditorEndpoint attachedEndpoint;
    private String endpointId = "";

    /** HTTP 线程会读，客户端线程写；释放后所有迟到回调据此丢弃。 */
    private volatile boolean released;

    private boolean previewOpened;
    private boolean bound;
    private boolean pageFailed;
    private Element frame;
    private Element preview;
    private int appliedScaleWindowWidth;
    private int appliedScaleWindowHeight;
    private String appliedCaptureScale = "";
    /** 最近一次被客户端线程消费并应用的完整布局；页面尚未绑定时先保存，绑定后重放。 */
    private IngameWebServer.PreviewLayout lastLayout;

    /** HTTP 线程发布的最新完整快照；客户端线程取走后置空，任何时刻只保留最后一份。 */
    private final AtomicReference<IngameWebServer.PreviewLayout> pendingLayout = new AtomicReference<>();

    /**
     * 单次调度信号：客户端线程上最多只有一个消费任务排队。一次上报只在没有任务时投递，
     * 已有任务会在退出前重读快照，因此连续上报既不会堆 runnable，也不会丢掉最后一份。
     */
    private final AtomicBoolean layoutScheduled = new AtomicBoolean();

    /**
     * 已写入 DOM 的样式基线：{@code left/top/width/height} 的原始几何值、写进 DOM 的实际
     * CSS 字符串与 {@code display} 的生效可见性。原始值未变时直接跳过、不做格式化；原始值
     * 改变时才格式化并与上次生效的字符串比对，因此被 {@code %.2fpx} 归一到相同输出的
     * 亚 0.01px 抖动不会触发写入。
     * {@code false} 表示当前元素还没有基线（首次绑定或元素替换），必须写全量。
     */
    private boolean previewStylesApplied;
    private double appliedLeft;
    private double appliedTop;
    private double appliedWidth;
    private double appliedHeight;
    private String appliedLeftCss = "";
    private String appliedTopCss = "";
    private String appliedWidthCss = "";
    private String appliedHeightCss = "";
    private boolean appliedVisible;

    private boolean awaitingCloseGuard;
    /** Esc 按下后等一次抬起，按住产生的重复按键不会当成“第二次 Esc”。 */
    private boolean escapeDown;

    private double lastMouseX;
    private double lastMouseY;
    private boolean mousePositionKnown;

    private String startupProblem = "";

    private WebViewEditorScreen(EditorHostApi host) {
        super(TEMPLATE_PATH);
        this.host = host;
        setPauseGame(false);
        setShowDefaultBackground(false);
    }

    /**
     * 尝试打开全屏 WebUI 载体。已打开时返回 {@code true}；检测不可用、模板缺失、HTTP
     * 服务/会话端点启动失败或页面契约不满足时返回 {@code false}，由载体入口处理失败
     * （不再回落到原生界面）。
     */
    public static boolean open(EditorHostApi host) {
        if (host == null) {
            return false;
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null || !minecraft.isSameThread()) {
            Constants.LOG.warn("WebViewEditorScreen.open rejected: not on the client thread");
            return false;
        }
        if (!host.isEnabled()) {
            return false;
        }

        WebViewEditorScreen current = active;
        if (current != null) {
            if (!current.released && minecraft.screen == current) {
                return true;
            }
            current.release("superseded");
        }
        if (!isCarrierAvailable()) {
            return false;
        }

        boolean previewOpened = false;
        WebViewEditorScreen screen = null;
        try {
            // 工厂必须在 Document 解析之前注册，否则 <editor-preview> 只会成为普通 Element。
            Element.register(EditorPreview.TAG_NAME, EditorPreview::create);
            EditorPreview.open(host);
            previewOpened = true;
            screen = new WebViewEditorScreen(host);
            screen.previewOpened = true;
            if (!screen.startCarrier()) {
                throw new IllegalStateException(screen.startupProblem);
            }
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen.open failed while starting the WebUI carrier", failure);
            if (screen != null) {
                screen.release("open-failed");
            } else if (previewOpened) {
                EditorPreview.close();
            }
            return false;
        }

        active = screen;
        try {
            minecraft.setScreen(screen);
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen.open failed while installing the screen", failure);
            screen.release("open-failed");
            if (minecraft.screen == screen) {
                minecraft.setScreen(null);
            }
            return false;
        }
        if (screen.pageFailed || !screen.bound) {
            // 建页失败发生在 setScreen 之内：先释放，再把失败交还调用方。
            Constants.LOG.warn("WebViewEditorScreen.open: page contract failed");
            screen.release("page-unavailable");
            if (minecraft.screen == screen) {
                minecraft.setScreen(null);
            }
            return false;
        }
        return true;
    }

    /** 当前是否由本载体显示编辑器（只认当前 Screen，陈旧实例不算）。 */
    public static boolean isOpen() {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null || !(minecraft.screen instanceof WebViewEditorScreen screen)) {
            return false;
        }
        return !screen.released;
    }

    /**
     * 关闭编辑器；与编辑器入口一致，先让 UI 走未保存守卫。没有就绪 SSE 时直接关闭。
     */
    public static void close() {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            return;
        }
        if (!minecraft.isSameThread()) {
            Constants.LOG.warn("WebViewEditorScreen.close ignored: not on the client thread");
            return;
        }
        if (minecraft.screen instanceof WebViewEditorScreen current) {
            current.requestClose();
            return;
        }
        // 极端情况下 active 还在但已不在栈上：只释放本屏资源，不动当前界面。
        WebViewEditorScreen stale = active;
        if (stale != null) {
            stale.release("close-stale");
        }
    }

    /**
     * 载体检测：AUI WebView 后端可用，且模板与共享入口都在同一 classloader 的 classpath 中。
     * 任一失败都只记录并返回 {@code false}。
     */
    private static boolean isCarrierAvailable() {
        try {
            ClassLoader loader = WebViewEditorScreen.class.getClassLoader();
            if (loader == null || loader.getResource(TEMPLATE_RESOURCE) == null) {
                Constants.LOG.info("WebViewEditorScreen unavailable: missing classpath entry {}", TEMPLATE_RESOURCE);
                return false;
            }
            if (loader.getResource(IngameWebServer.ENTRY_RESOURCE) == null) {
                Constants.LOG.info("WebViewEditorScreen unavailable: missing classpath entry {}",
                        IngameWebServer.ENTRY_RESOURCE);
                return false;
            }
            AuiWebViewService webView = AuiServices.webView();
            if (webView == null || !webView.isAvailable()) {
                Constants.LOG.info("WebViewEditorScreen unavailable: webview backend not available");
                return false;
            }
            return true;
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.warn("WebViewEditorScreen carrier detection failed", failure);
            return false;
        }
    }

    /**
     * 启动回环 HTTP/SSE 并把服务端点登记进宿主会话。失败时保留明确原因，由 {@link #open}
     * 转为 false；已创建的半成品由 {@link #release(String)} 回收。
     */
    private boolean startCarrier() {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            startupProblem = "Minecraft 实例为空";
            return false;
        }
        Path gameRoot;
        try {
            gameRoot = minecraft.gameDirectory.toPath();
        } catch (RuntimeException | LinkageError failure) {
            startupProblem = "游戏目录不可用：" + brief(failure);
            Constants.LOG.error("WebViewEditorScreen game directory unavailable", failure);
            return false;
        }
        try {
            handler = new IngameHostHandler(gameRoot, minecraft::execute, new HostCallbacks());
            server = IngameWebServer.start(host, handler, this::postPreviewLayout);
        } catch (IOException | RuntimeException | LinkageError failure) {
            startupProblem = "HTTP 服务启动失败：" + brief(failure);
            Constants.LOG.error("WebViewEditorScreen HTTP service start failed", failure);
            return false;
        }
        if (server == null) {
            startupProblem = "HTTP 服务未返回实例";
            return false;
        }
        EditorEndpoint endpoint = server.endpoint();
        if (endpoint == null) {
            startupProblem = "HTTP 服务未提供会话端点";
            return false;
        }
        endpointId = endpoint.endpointId() == null ? "" : endpoint.endpointId();
        EditorSessionApi sessions = host.sessions();
        if (sessions != null) {
            try {
                sessions.attach(endpoint);
            } catch (RuntimeException | LinkageError failure) {
                // 登记可能已部分生效：先尽力撤销，避免半挂接的端点留在会话里。
                try {
                    sessions.detach(endpoint);
                } catch (RuntimeException | LinkageError ignored) {
                    // 已在失败路径：不再叠加异常。
                }
                startupProblem = "会话端点登记失败：" + brief(failure);
                Constants.LOG.error("WebViewEditorScreen endpoint attach failed", failure);
                return false;
            }
            attachedSession = sessions;
            attachedEndpoint = endpoint;
        }
        return true;
    }

    @Override
    protected void init() {
        try {
            super.init();
        } catch (RuntimeException | LinkageError failure) {
            pageFailed = true;
            Constants.LOG.error("WebViewEditorScreen document creation failed", failure);
            return;
        }
        if (released) {
            return;
        }
        if (bindPage()) {
            pageFailed = false;
            syncCaptureScale(frame);
            return;
        }
        // 窗口 resize 也会走 init；已绑定后的偶发失败不再判死，启动阶段的失败才判为失败。
        if (!bound) {
            pageFailed = true;
            Constants.LOG.error("WebViewEditorScreen page contract failed: expected <iframe id=\"{}\"> and <editor-preview id=\"{}\">",
                    FRAME_ID, PREVIEW_ID);
        }
    }

    @Override
    public void tick() {
        super.tick();
        if (released) {
            return;
        }
        if (!host.isEnabled()) {
            // 总开关关闭后不再保留界面；与关闭路径共用同一套释放逻辑。
            forceCloseNow();
            return;
        }
        if (!bound && !pageFailed) {
            bindPage();
        } else if (bound && frame != null) {
            syncCaptureScale(frame);
        }
    }

    @Override
    public void render(GuiGraphics guiGraphics, int mouseX, int mouseY, float partialTick) {
        super.render(guiGraphics, mouseX, mouseY, partialTick);
        tickFlightFrame();
    }

    /** 飞控每帧只推进一次；宿主实现自己会在未激活时直接返回。 */
    private void tickFlightFrame() {
        EditorFlightControl flight = host.flight();
        if (flight == null) {
            return;
        }
        try {
            flight.tickFrame();
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen flight frame tick failed", failure);
        }
    }

    @Override
    public boolean keyPressed(int keyCode, int scanCode, int modifiers) {
        if (keyCode == GLFW.GLFW_KEY_F7) {
            toggleFlight();
            return true;
        }
        if (ownsFlight()) {
            if (keyCode == GLFW.GLFW_KEY_ESCAPE) {
                // 飞控优先吞掉 Esc：先取消飞控，再退一次才关界面。
                escapeDown = true;
                exitFlight();
                return true;
            }
            FlightModeManager.INSTANCE.onKeyEvent(keyCode, scanCode, GLFW.GLFW_PRESS);
            return true;
        }
        if (keyCode == GLFW.GLFW_KEY_ESCAPE) {
            if (escapeDown) {
                // 按住 Esc 的重复事件不累计成“确认关闭”。
                return true;
            }
            escapeDown = true;
            requestClose();
            return true;
        }
        return super.keyPressed(keyCode, scanCode, modifiers);
    }

    @Override
    public boolean keyReleased(int keyCode, int scanCode, int modifiers) {
        if (keyCode == GLFW.GLFW_KEY_ESCAPE) {
            escapeDown = false;
        }
        if (keyCode == GLFW.GLFW_KEY_F7) {
            return true;
        }
        if (ownsFlight()) {
            FlightModeManager.INSTANCE.onKeyEvent(keyCode, scanCode, GLFW.GLFW_RELEASE);
            return true;
        }
        return super.keyReleased(keyCode, scanCode, modifiers);
    }

    @Override
    public void mouseMoved(double mouseX, double mouseY) {
        if (ownsFlight()) {
            if (mousePositionKnown) {
                FlightModeManager.INSTANCE.onMouseMove(mouseX - lastMouseX, mouseY - lastMouseY);
            }
            lastMouseX = mouseX;
            lastMouseY = mouseY;
            mousePositionKnown = true;
        }
        super.mouseMoved(mouseX, mouseY);
    }

    @Override
    public void onClose() {
        // 父类 onClose 会触发 unload 并销毁文档；端点、HTTP 与帧租约必须在它之前释放。
        release("screen-on-close");
        super.onClose();
    }

    @Override
    public void removed() {
        // 被另一个 Screen 替换时只会走到这里；不调用 super.onClose，避免把新 Screen 换成 null。
        release("screen-removed");
        super.removed();
    }

    // ===== 页面绑定 =====

    /**
     * 把 iframe 的 src 指向本次回环服务入口，并缓存预览元素。返回 false 表示页面契约
     * 尚未满足（文档未就绪或元素缺失），启动阶段据此判定页面契约失败。
     */
    private boolean bindPage() {
        if (bound) {
            return true;
        }
        IngameWebServer currentServer = server;
        if (currentServer == null) {
            return false;
        }
        Document document = getLinkedDocument();
        if (document == null) {
            return false;
        }
        Element frameElement = document.getElementById(FRAME_ID);
        Element previewElement = document.getElementById(PREVIEW_ID);
        if (frameElement == null || previewElement == null) {
            return false;
        }
        String url = currentServer.entryUrl();
        if (url == null || url.isBlank()) {
            return false;
        }
        try {
            // 必须在设置 src 之前写入 capture-scale，让 WebView2 首次创建就按 1080p 面积上限初始化。
            appliedScaleWindowWidth = 0;
            appliedScaleWindowHeight = 0;
            appliedCaptureScale = "";
            syncCaptureScale(frameElement);
            String applied = frameElement.getAttribute("src");
            if (applied == null || !applied.equals(url)) {
                frameElement.setAttribute("src", url);
            }
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen iframe bind failed", failure);
            return false;
        }
        frame = frameElement;
        preview = previewElement;
        bound = true;
        // 新绑定的 DOM 元素没有样式基线：保证第一次布局写全量初值，而不是被旧值去重掉。
        previewStylesApplied = false;
        if (lastLayout != null) {
            applyPreviewLayout(lastLayout);
        }
        return true;
    }

    // ===== 预览布局与遮挡 =====

    /**
     * HTTP 线程回调：先发布完整快照，再争抢唯一的调度位。消费任务始终在客户端线程执行，
     * 因此这里不直接写 CSS/DOM。关闭后迟到的上报直接丢弃。
     */
    private void postPreviewLayout(IngameWebServer.PreviewLayout layout) {
        if (layout == null || released) {
            return;
        }
        // 先写快照再抢信号：消费任务无论何时启动，取到的都是最新一份完整布局。
        pendingLayout.set(layout);
        if (released) {
            // 首个检查之后、写快照之前关闭：丢掉这份关闭快照，不再排消费任务。
            pendingLayout.compareAndSet(layout, null);
            return;
        }
        schedulePreviewDrain();
    }

    /**
     * 争抢单次调度位并投递消费任务；已有任务在排队时直接返回，由它重读快照。
     * 投递失败（含 Minecraft 实例缺失）只释放调度位，后续上报仍能重新调度。
     */
    private void schedulePreviewDrain() {
        if (!layoutScheduled.compareAndSet(false, true)) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            layoutScheduled.set(false);
            return;
        }
        try {
            if (minecraft.isSameThread()) {
                // 回调已在客户端线程（宿主复用路径）：立即同步消费，保留原有的即时语义。
                drainPreviewLayout();
            } else {
                minecraft.execute(this::drainPreviewLayout);
            }
        } catch (RuntimeException | LinkageError failure) {
            layoutScheduled.set(false);
            Constants.LOG.error("WebViewEditorScreen preview layout dispatch failed", failure);
        }
    }

    /**
     * 客户端线程独占消费：每次取走最新快照，连续上报合并成一次属性级写入。
     *
     * <p>交接竞态：取空后先释放调度位，再复查快照。若“释放”与“发布”交错，复查会看到新快照
     * 并重新认领调度位；若新上报已经抢先认领，就交给它消费。<b>因此释放与发布之间不会漏掉
     * 最后一份快照，也不会产生两个并行的消费任务。</b></p>
     */
    private void drainPreviewLayout() {
        try {
            for (;;) {
                IngameWebServer.PreviewLayout layout = pendingLayout.getAndSet(null);
                if (layout != null) {
                    try {
                        applyPreviewLayout(layout);
                    } catch (RuntimeException | LinkageError failure) {
                        Constants.LOG.error("WebViewEditorScreen preview layout apply failed", failure);
                    }
                    continue;
                }
                layoutScheduled.set(false);
                if (pendingLayout.get() == null) {
                    return;
                }
                if (!layoutScheduled.compareAndSet(false, true)) {
                    // 新上报已经安排了消费任务，由它接手这一份快照。
                    return;
                }
            }
        } catch (RuntimeException | LinkageError failure) {
            // 故障时绝不把调度位永久占用：清位后仍未消费的快照交给一次新的异步任务。
            layoutScheduled.set(false);
            Constants.LOG.error("WebViewEditorScreen preview layout drain failed", failure);
            if (!released && pendingLayout.get() != null) {
                enqueuePreviewDrain();
            }
        }
    }

    /** 只把消费任务排到客户端线程队列（故障恢复用），不在当前调用栈里递归消费。 */
    private void enqueuePreviewDrain() {
        if (!layoutScheduled.compareAndSet(false, true)) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            layoutScheduled.set(false);
            return;
        }
        try {
            minecraft.execute(this::drainPreviewLayout);
        } catch (RuntimeException | LinkageError failure) {
            layoutScheduled.set(false);
            Constants.LOG.error("WebViewEditorScreen preview layout dispatch failed", failure);
        }
    }

    private void applyPreviewLayout(IngameWebServer.PreviewLayout layout) {
        if (released) {
            return;
        }
        lastLayout = layout;
        Element element = preview;
        if (element == null) {
            // 页面尚未绑定：快照留作绑定后的初值，绑定时会写全量样式。
            return;
        }
        double x = finite(layout.x());
        double y = finite(layout.y());
        double width = Math.max(0.0d, finite(layout.width()));
        double height = Math.max(0.0d, finite(layout.height()));
        boolean show = layout.visible() && width > 0.0d && height > 0.0d;
        try {
            applyPreviewStyles(element, x, y, width, height, show);
        } catch (RuntimeException | LinkageError failure) {
            // 样式可能只写了一半：丢弃基线，下一次快照重写全量，避免缺项被当成已应用。
            previewStylesApplied = false;
            Constants.LOG.error("WebViewEditorScreen preview layout update failed", failure);
        }
        try {
            List<double[]> occluders = layout.occluders();
            if (show && occluders != null && !occluders.isEmpty()) {
                EditorPreview.setNormalizedOccluders(occluders);
            } else {
                EditorPreview.clearNormalizedOccluders();
            }
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen preview occluder update failed", failure);
        }
    }

    /**
     * 按实际输出值逐属性写样式：{@code left/top/width/height} 先用 {@link Double#compare(double, double)}
     * 比较经 {@link #finite(double)} 与下限裁剪后的原始值（区分 -0.0 与 +0.0），未变即跳过；
     * 变了才格式化并与上次生效的 CSS 字符串比对，只有
     * 字符串也变化才写 DOM。{@code display} 比较生效可见性。因此原始数据不同但格式化输出
     * 完全相同时一次 DOM 写都不会发生（包括仅遮挡变化的快照，此时原始几何未变，零格式化）。
     * 没有基线时写全量初值。
     */
    private void applyPreviewStyles(Element element, double x, double y,
                                    double width, double height, boolean show) {
        boolean full = !previewStylesApplied;
        if (full || Double.compare(appliedLeft, x) != 0) {
            String css = cssPixels(x);
            if (full || !css.equals(appliedLeftCss)) {
                element.setInlineStyleProperty("left", css);
                appliedLeftCss = css;
            }
            appliedLeft = x;
        }
        if (full || Double.compare(appliedTop, y) != 0) {
            String css = cssPixels(y);
            if (full || !css.equals(appliedTopCss)) {
                element.setInlineStyleProperty("top", css);
                appliedTopCss = css;
            }
            appliedTop = y;
        }
        if (full || Double.compare(appliedWidth, width) != 0) {
            String css = cssPixels(width);
            if (full || !css.equals(appliedWidthCss)) {
                element.setInlineStyleProperty("width", css);
                appliedWidthCss = css;
            }
            appliedWidth = width;
        }
        if (full || Double.compare(appliedHeight, height) != 0) {
            String css = cssPixels(height);
            if (full || !css.equals(appliedHeightCss)) {
                element.setInlineStyleProperty("height", css);
                appliedHeightCss = css;
            }
            appliedHeight = height;
        }
        if (full || appliedVisible != show) {
            element.setInlineStyleProperty("display", show ? "block" : "none");
            appliedVisible = show;
        }
        previewStylesApplied = true;
    }

    // ===== 关闭守卫 =====

    /** Esc / 标题栏关闭按钮的共同入口：首次交给 WebUI 未保存守卫，之后直接关闭。 */
    private void requestClose() {
        if (released) {
            return;
        }
        if (awaitingCloseGuard) {
            // 已经问过守卫：第二次请求视为用户确认，直接关闭。
            Constants.LOG.info("WebViewEditorScreen close request repeated (awaitingCloseGuard=true), closing directly");
            forceCloseNow();
            return;
        }
        boolean notified;
        try {
            notified = server != null && server.emitCloseRequest();
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen close request dispatch failed", failure);
            notified = false;
        }
        if (!notified) {
            // 没有就绪 SSE（或无法送达）：没有守卫可走，直接关闭。
            Constants.LOG.info("WebViewEditorScreen close request not delivered (awaitingCloseGuard=false, close_request=false), closing directly");
            forceCloseNow();
            return;
        }
        awaitingCloseGuard = true;
        Constants.LOG.info("WebViewEditorScreen close request delivered (awaitingCloseGuard=true, close_request=true)");
    }

    /** WebUI 未保存守卫取消关闭：清掉等待标记，窗口保持打开。 */
    private void cancelCloseGuard() {
        if (released) {
            return;
        }
        awaitingCloseGuard = false;
        Constants.LOG.info("WebViewEditorScreen close guard cancelled");
    }

    /** WebUI 守卫确认后真正关闭；也用于宿主总开关关闭等无法再等待的场景。 */
    private void forceCloseNow() {
        if (released) {
            return;
        }
        boolean wasAwaitingGuard = awaitingCloseGuard;
        awaitingCloseGuard = false;
        Constants.LOG.info("WebViewEditorScreen force close now (awaitingCloseGuard={}), closing directly", wasAwaitingGuard);
        onClose();
    }

    // ===== 飞控 =====

    private boolean ownsFlight() {
        String owner = endpointId;
        if (owner.isEmpty()) {
            return false;
        }
        try {
            EditorFlightControl flight = host.flight();
            return flight != null
                    && flight.isActive()
                    && owner.equals(flight.ownerEndpointId());
        } catch (RuntimeException | LinkageError failure) {
            return false;
        }
    }

    /**
     * F7 / 顶栏飞控按钮：进入飞控；再次触发（F7 或顶栏活动按钮）时以保存姿态退出，
     * 即 {@code exit(id, true)}，由主模组 EditorPush 下发 {@code flight.exit}。
     * 返回操作后的真实激活态。
     */
    private boolean toggleFlight() {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null || !minecraft.isSameThread()) {
            // 宿主通过客户端 executor 同步调用；非客户端线程只读状态，绝不跨线程改飞控。
            return isFlightActive();
        }
        if (released || endpointId.isEmpty()) {
            return false;
        }
        EditorFlightControl flight = host.flight();
        if (flight == null) {
            return false;
        }
        String id = endpointId;
        try {
            if (flight.isActive()) {
                flight.exit(id, true);
            } else {
                flight.enter(id, null, null, null, null, null, null, null, null, true);
            }
            mousePositionKnown = false;
            return flight.isActive();
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen flight toggle failed", failure);
            return isFlightActive();
        }
    }

    /**
     * Esc 取消飞控：保持 {@code exit(endpointId, false)}，WebUI 只收到 {@code cancelled:true}，
     * 不保存姿态也不产生基准点；与 F7 / 顶栏的保存退出相互独立。
     */
    private void exitFlight() {
        if (endpointId.isEmpty()) {
            return;
        }
        EditorFlightControl flight = host.flight();
        if (flight == null) {
            return;
        }
        try {
            flight.exit(endpointId, false);
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen flight exit failed", failure);
        }
        mousePositionKnown = false;
    }

    private boolean isFlightActive() {
        EditorFlightControl flight = host.flight();
        if (flight == null) {
            return false;
        }
        try {
            return flight.isActive();
        } catch (RuntimeException | LinkageError failure) {
            return false;
        }
    }

    // ===== 宿主回调 =====

    /**
     * {@link IngameHostHandler} 的客户端动作。B 负责用给定 executor 切回客户端线程；
     * 这里再做一次同线程判定，避免迟到或错误线程的调用越过资源边界。
     */
    private final class HostCallbacks implements IngameHostHandler.Callbacks {
        @Override
        public void requestClose() {
            runOnClient(WebViewEditorScreen.this::requestClose);
        }

        @Override
        public void cancelClose() {
            runOnClient(WebViewEditorScreen.this::cancelCloseGuard);
        }

        @Override
        public void confirmClose() {
            runOnClient(WebViewEditorScreen.this::forceCloseNow);
        }

        @Override
        public void writeClipboard(String text) {
            runOnClient(() -> writeClipboardText(text));
        }

        @Override
        public boolean toggleFlight() {
            return WebViewEditorScreen.this.toggleFlight();
        }
    }

    private void writeClipboardText(String text) {
        if (released) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            return;
        }
        try {
            minecraft.keyboardHandler.setClipboard(text == null ? "" : text);
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen clipboard write failed", failure);
        }
    }

    private static void runOnClient(Runnable action) {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null) {
            return;
        }
        if (minecraft.isSameThread()) {
            action.run();
        } else {
            minecraft.execute(action);
        }
    }

    // ===== 资源释放 =====

    /**
     * 幂等释放：先在文档销毁前清遮挡、退飞控、注销会话端点、停 HTTP/SSE，再归还帧租约。
     * 关闭后到达的 HTTP 回调只会看到 {@code released} 并丢弃。
     */
    private void release(String reason) {
        if (released) {
            return;
        }
        released = true;
        awaitingCloseGuard = false;
        escapeDown = false;
        lastLayout = null;
        mousePositionKnown = false;
        // 不在这里释放调度位：已排队的消费任务仍持有它。只丢掉未消费的快照，迟到上报由
        // released 拦截，由消费任务或派发失败路径释放信号，避免关闭后重复排入第二个 runnable。
        pendingLayout.set(null);
        previewStylesApplied = false;

        Element currentFrame = frame;
        if (currentFrame instanceof Iframe iframe) {
            try {
                Constants.LOG.info("WebViewEditorScreen iframe status ({}): {}", reason, iframe.status());
            } catch (RuntimeException | LinkageError ignored) {
                // 诊断日志不干扰关闭释放。
            }
        }

        try {
            EditorPreview.clearNormalizedOccluders();
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.error("WebViewEditorScreen occluder release failed", failure);
        }

        EditorEndpoint endpoint = attachedEndpoint;
        String owner = endpointId;
        if (!owner.isEmpty()) {
            try {
                EditorFlightControl flight = host.flight();
                if (flight != null && flight.isActive() && owner.equals(flight.ownerEndpointId())) {
                    flight.exit(owner, false);
                }
            } catch (RuntimeException | LinkageError failure) {
                Constants.LOG.error("WebViewEditorScreen flight release failed", failure);
            }
        }

        EditorSessionApi session = attachedSession;
        attachedSession = null;
        attachedEndpoint = null;
        if (session != null && endpoint != null) {
            try {
                session.detach(endpoint);
            } catch (RuntimeException | LinkageError failure) {
                Constants.LOG.error("WebViewEditorScreen endpoint detach failed", failure);
            }
        }

        IngameWebServer currentServer = server;
        server = null;
        if (currentServer != null) {
            try {
                currentServer.close();
            } catch (RuntimeException | LinkageError failure) {
                Constants.LOG.error("WebViewEditorScreen HTTP service close failed", failure);
            }
        }
        IngameHostHandler currentHandler = handler;
        handler = null;
        if (currentHandler != null) {
            try {
                currentHandler.close();
            } catch (RuntimeException | LinkageError failure) {
                Constants.LOG.error("WebViewEditorScreen host handler close failed", failure);
            }
        }

        if (previewOpened) {
            previewOpened = false;
            try {
                EditorPreview.close();
            } catch (RuntimeException | LinkageError failure) {
                Constants.LOG.error("WebViewEditorScreen preview release failed", failure);
            }
        }

        bound = false;
        pageFailed = false;
        frame = null;
        preview = null;
        appliedScaleWindowWidth = 0;
        appliedScaleWindowHeight = 0;
        appliedCaptureScale = "";
        endpointId = "";
        startupProblem = "";
        if (active == this) {
            active = null;
        }
        Constants.LOG.info("WebViewEditorScreen released ({})", reason);
    }

    // ===== 小工具 =====

    /**
     * 按当前窗口帧缓冲物理尺寸同步 iframe 的 {@code capture-scale}：1080p 及以下保持 1.0，
     * 更高分辨率（如 2K/4K）自动等比收敛到 1920×1080 像素以内，绕开 AUI 1.3.2 的交互 0.5× 降采。
     */
    private void syncCaptureScale(Element frameElement) {
        if (frameElement == null || released) {
            return;
        }
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null || minecraft.getWindow() == null) {
            return;
        }
        int fbW = minecraft.getWindow().getWidth();
        int fbH = minecraft.getWindow().getHeight();
        if (fbW <= 0 || fbH <= 0) {
            return;
        }
        if (fbW == appliedScaleWindowWidth && fbH == appliedScaleWindowHeight && !appliedCaptureScale.isEmpty()) {
            return;
        }
        appliedScaleWindowWidth = fbW;
        appliedScaleWindowHeight = fbH;
        double scale = computeCaptureScale(fbW, fbH);
        String formatted = String.format(Locale.ROOT, "%.2f", scale);
        if (formatted.equals(appliedCaptureScale)) {
            return;
        }
        try {
            frameElement.setAttribute("capture-scale", formatted);
            appliedCaptureScale = formatted;
            Constants.LOG.info("WebViewEditorScreen capture-scale={} (window={}x{}, targetRaster~={}x{})",
                    formatted, fbW, fbH, Math.round(fbW * scale), Math.round(fbH * scale));
        } catch (RuntimeException | LinkageError failure) {
            Constants.LOG.warn("WebViewEditorScreen capture-scale update failed", failure);
        }
    }

    static double computeCaptureScale(int framebufferWidth, int framebufferHeight) {
        if (framebufferWidth <= 0 || framebufferHeight <= 0) {
            return 1.0d;
        }
        long area = (long) framebufferWidth * framebufferHeight;
        if (area <= MAX_IFRAME_RASTER_PIXELS) {
            return 1.0d;
        }
        double scale = Math.floor(Math.sqrt((double) MAX_IFRAME_RASTER_PIXELS / area) * 100.0d) / 100.0d;
        scale = Math.max(MIN_CAPTURE_SCALE, Math.min(1.0d, scale));
        // 留出每边 2px 的舍入余量，防止 ApricityViewport 与 Iframe.desiredViewport() 进位越过 1920×1080。
        while (scale > MIN_CAPTURE_SCALE) {
            long scaledW = Math.max(1L, Math.round(framebufferWidth * scale)) + 2L;
            long scaledH = Math.max(1L, Math.round(framebufferHeight * scale)) + 2L;
            if (scaledW * scaledH <= MAX_IFRAME_RASTER_PIXELS) {
                break;
            }
            scale = Math.max(MIN_CAPTURE_SCALE, Math.round((scale - 0.01d) * 100.0d) / 100.0d);
        }
        return scale;
    }

    private static String cssPixels(double value) {
        return String.format(Locale.ROOT, "%.2fpx", finite(value));
    }

    private static double finite(double value) {
        return Double.isFinite(value) ? value : 0.0d;
    }

    private static String brief(Throwable failure) {
        String message = failure.getMessage();
        return failure.getClass().getSimpleName()
                + (message == null || message.isBlank() ? "" : ": " + message);
    }
}
