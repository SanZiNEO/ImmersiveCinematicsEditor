package com.immersivecinematics.editor;

import com.immersivecinematics.editor.webview.PreviewOcclusionMath;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorFrameSource;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorHostApi;
import com.mojang.blaze3d.systems.RenderSystem;
import com.mojang.blaze3d.vertex.PoseStack;
import com.sighs.apricityui.init.Document;
import com.sighs.apricityui.init.Element;
import com.sighs.apricityui.layout.Box;
import com.sighs.apricityui.layout.Position;
import com.sighs.apricityui.layout.Size;
import com.sighs.apricityui.parser.Color;
import com.sighs.apricityui.render.Base;
import com.sighs.apricityui.render.FontDrawer;
import com.sighs.apricityui.render.Rect;
import com.sighs.apricityui.spi.AuiRenderService;
import com.sighs.apricityui.spi.AuiServices;
import com.sighs.apricityui.spi.MeshBuilder;
import com.sighs.apricityui.spi.MeshFormat;
import com.sighs.apricityui.spi.MeshMode;
import com.sighs.apricityui.style.Text;
import net.minecraft.client.renderer.GameRenderer;
import org.joml.Matrix4f;
import org.lwjgl.opengl.GL11;
import org.lwjgl.opengl.GL30;

import java.util.ArrayList;
import java.util.List;

/**
 * 游戏内编辑器的中央预览元素，把 {@link EditorHostApi#frames()} 提供的离屏 GPU 帧画在
 * AUI 文档的 BODY 阶段。
 *
 * <p>DOM 契约：页面里写 {@code <editor-preview>}，AUI 解析前先调用
 * {@link Element#register(String, java.util.function.BiFunction)}：
 * {@code Element.register(EditorPreview.TAG_NAME, EditorPreview::create)}；开屏（创建
 * {@code Document}）前调用 {@link #open(EditorHostApi)}，关闭并在宿主销毁文档前调用
 * {@link #close()}。{@link #create(Document, String)} 即注册工厂；{@link #create(Element)}
 * 只用于不经 HTML 解析的程序化挂载。</p>
 *
 * <p>线程契约：全部方法只在客户端线程调用。当前会话在首个可绘制的 BODY 阶段取得唯一一份
 * 租约，持有到 {@link #close()}；租约只由 close 释放一次，绘制失败或异常不会提前归还，避免
 * 同一租约被多条路径重复释放。不缓存纹理、不把裸 {@code textureId} 当资源路径、不做 CPU
 * 回读。关闭幂等，不持有 Element/Document 引用，关闭后不会再有租约被取用。</p>
 */
public class EditorPreview extends Element {

    /** AUI 元素工厂标签（注册时统一转大写，页面可写小写）。 */
    public static final String TAG_NAME = "EDITOR-PREVIEW";

    /** 宿主没有提供帧源（例如未接入捕获中心）。 */
    private static final String NO_SOURCE_TEXT = "暂无画面：帧源未接入";
    /** 帧源存在，但当前会话没有取得租约。 */
    private static final String NO_LEASE_TEXT = "暂无画面：帧源不可用";
    /** 租约已取得，但纹理尚未发布（首帧、重建或捕获失败）。 */
    private static final String WAITING_TEXT = "暂无画面：暂未收到帧";
    /** 宿主总开关在会话期间被关闭。 */
    private static final String DISABLED_TEXT = "暂无画面：编辑器未启用";
    private static final double PLACEHOLDER_FONT_SIZE = 14.0d;
    private static final double PLACEHOLDER_LINE_HEIGHT = 18.0d;
    private static final int PLACEHOLDER_COLOR = 0xFFA0A0A0;

    /** 当前打开的编辑器宿主；只在客户端线程读写。 */
    private static EditorHostApi host;
    /** 当前会话标识；每次 open 换新，旧 DOM 的实例据此拒绝向新宿主取帧。 */
    private static Object session;
    /** 当前会话唯一的帧租约；首次绘制时取得并持有到 close，close 是唯一的释放者。 */
    private static EditorFrameSource.Lease lease;

    /**
     * 当前会话的 2D 遮挡区域，每项 {@code {x, y, width, height}} 相对预览元素 body 内容盒
     * 归一化到 {@code [0, 1]}。布局线程写入不可变快照，绘制线程只读；会话切换时清空。
     */
    private static volatile List<double[]> normalizedOccluders = List.of();

    /** 创建时所属的会话；close 或重新 open 后不再匹配，旧元素因此失效。 */
    private final Object sessionToken;

    public EditorPreview(Document document, String tagName) {
        super(document, tagName);
        this.sessionToken = session;
    }

    /**
     * AUI 元素工厂：{@code Element.register(EditorPreview.TAG_NAME, EditorPreview::create)}。
     */
    public static EditorPreview create(Document document, String tagName) {
        return new EditorPreview(document, tagName == null || tagName.isBlank() ? TAG_NAME : tagName);
    }

    /**
     * 程序化挂载（不经 HTML 解析）：仅在需要手工插入预览元素时使用。
     */
    public static EditorPreview create(Element parent) {
        if (parent == null || parent.document == null) {
            throw new IllegalArgumentException("parent element must belong to a document");
        }
        EditorPreview preview = new EditorPreview(parent.document, TAG_NAME);
        parent.appendChild(preview);
        return preview;
    }

    /**
     * 绑定宿主，必须在创建/显示 {@code ApricityScreen} 之前调用。宿主为 {@code null} 等价于关闭。
     * 每次调用开启一个新会话；此前创建的旧 DOM 元素不会再用新宿主取帧。
     */
    public static void open(EditorHostApi editorHost) {
        if (editorHost == null) {
            close();
            return;
        }
        // 同一时刻只允许一个会话：先释放上一会话的租约，再换新会话。
        close();
        host = editorHost;
        session = new Object();
        // 不在这里订阅画面：等页面加载后的首次 BODY 绘制再按需取得会话租约。
    }

    /**
     * 解绑宿主并释放当前会话的租约；幂等，不访问 Element/Document，可在文档销毁前任意时刻调用。
     * 先清空会话与租约引用再释放，保证同线程重入或异常路径不会重复释放同一租约。
     */
    public static void close() {
        EditorFrameSource.Lease previous = lease;
        lease = null;
        host = null;
        session = null;
        normalizedOccluders = List.of();
        if (previous != null) {
            previous.release();
        }
    }

    /**
     * 更新预览画面的 2D 遮挡区域。每项 {@code {x, y, width, height}} 相对预览元素 body
     * 内容盒归一化到 {@code [0, 1]}（不是 contain 后的图像盒）。传 {@code null} 或空列表
     * 等价于清除。
     *
     * <p>由宿主在客户端线程调用；这里复制成不可变快照，绘制线程无需加锁。会话关闭后
     * 再调用不会影响下一次会话（{@link #open(EditorHostApi)} / {@link #close()} 会清空）。</p>
     */
    public static void setNormalizedOccluders(List<double[]> occluders) {
        if (occluders == null || occluders.isEmpty()) {
            normalizedOccluders = List.of();
            return;
        }
        List<double[]> snapshot = new ArrayList<>(occluders.size());
        for (double[] occluder : occluders) {
            if (occluder == null || occluder.length < 4) {
                continue;
            }
            snapshot.add(new double[]{occluder[0], occluder[1], occluder[2], occluder[3]});
        }
        normalizedOccluders = snapshot.isEmpty() ? List.of() : List.copyOf(snapshot);
    }

    /** 清除 2D 遮挡区域；等价于 {@code setNormalizedOccluders(null)}。 */
    public static void clearNormalizedOccluders() {
        normalizedOccluders = List.of();
    }

    @Override
    public void drawPhase(PoseStack poseStack, Base.RenderPhase phase) {
        Rect rect = Rect.of(this);
        switch (phase) {
            case SHADOW -> rect.drawShadow(poseStack);
            case BODY -> {
                rect.drawBody(poseStack);
                if (isSessionActive()) {
                    String placeholder = drawFrame(poseStack, rect);
                    // drawFrame 内的宿主调用可能同线程重入 close；关闭后不再补画占位。
                    if (placeholder != null && isSessionActive()) {
                        drawPlaceholder(poseStack, rect, placeholder);
                    }
                }
            }
            case BORDER -> rect.drawBorder(poseStack);
            default -> {
            }
        }
    }

    /**
     * 该元素仍属于当前打开的会话；close 或重新 open 后旧 DOM 元素一律不再取帧。
     */
    private boolean isSessionActive() {
        return sessionToken != null && sessionToken == session && host != null;
    }

    /**
     * 绘制当前会话租约中的一帧；需要占位时返回对应文案，已绘制或无需占位时返回 {@code null}。
     * 会话租约在首次可绘制时取得，之后只读；close 是唯一释放者，异常路径不会提前归还。
     */
    private String drawFrame(PoseStack poseStack, Rect rect) {
        EditorHostApi api = host;
        if (api == null) {
            return null;
        }
        Position bodyPosition = rect.getBodyRectPosition();
        Size bodySize = rect.getBodyRectSize();
        double boxWidth = bodySize.width();
        double boxHeight = bodySize.height();
        if (!(boxWidth > 0.5d) || !(boxHeight > 0.5d)) {
            return null;
        }

        // 全遮挡时任何占位文案都不应露出来；只有存在遮挡区域时才做这次额外计算。
        if (!api.isEnabled()) {
            return isFullyOccluded(bodyPosition, boxWidth, boxHeight) ? null : DISABLED_TEXT;
        }

        EditorFrameSource source = api.frames();
        if (source == null) {
            return isFullyOccluded(bodyPosition, boxWidth, boxHeight) ? null : NO_SOURCE_TEXT;
        }
        EditorFrameSource.Lease current = lease;
        if (current == null) {
            // 页面加载后的首次可绘制帧：取得本会话唯一的一份租约并持有到 close。
            current = source.acquire();
            if (current == null) {
                return isFullyOccluded(bodyPosition, boxWidth, boxHeight) ? null : NO_LEASE_TEXT;
            }
            if (!isSessionActive()) {
                // acquire 期间被同线程重入的 close 关闭：这个租约没有会话可归属，立即归还。
                current.release();
                return null;
            }
            lease = current;
        }

        // 按帧的像素尺寸等比缩放（object-fit: contain），不拉伸画面。
        double drawX = bodyPosition.x;
        double drawY = bodyPosition.y;
        double drawWidth = boxWidth;
        double drawHeight = boxHeight;
        int textureWidth = current.width();
        int textureHeight = current.height();
        if (textureWidth > 0 && textureHeight > 0) {
            double scale = Math.min(boxWidth / textureWidth, boxHeight / textureHeight);
            drawWidth = textureWidth * scale;
            drawHeight = textureHeight * scale;
            drawX += (boxWidth - drawWidth) / 2.0d;
            drawY += (boxHeight - drawHeight) / 2.0d;
        }

        // 遮挡归一化以 body 内容盒为基准，再与 contain 后的图像相交；UV 随可见块线性插值，
        // flipY 保持原有的垂直采样方向。全遮挡时列表为空，不画纹理也不补占位。
        List<PreviewOcclusionMath.Quad> pieces = PreviewOcclusionMath.compute(
                drawX, drawY, drawWidth, drawHeight,
                bodyPosition.x, bodyPosition.y, boxWidth, boxHeight,
                current.flipY(), normalizedOccluders);
        if (pieces.isEmpty()) {
            return null;
        }

        // 等待首帧时不必冲刷 AUI 批次。
        int textureId = current.textureId();
        if (textureId <= 0) {
            return WAITING_TEXT;
        }

        // 先冲刷 AUI 已排队的批次，保证背景/图片与这帧的先后关系。
        Base.commitDraws();

        // 冲刷会执行 AUI/宿主的批次收尾；同线程重入 close 时这里能立刻发现会话已失效。
        if (!isSessionActive() || lease != current) {
            return null;
        }
        textureId = current.textureId();
        if (textureId <= 0) {
            return WAITING_TEXT;
        }

        drawFrameTexture(poseStack, textureId, pieces, current.alphaPremultiplied());
        return null;
    }

    /** body 内容盒是否已被当前遮挡区域完全覆盖；用于全遮挡时不补画占位文案。 */
    private static boolean isFullyOccluded(Position bodyPosition, double boxWidth, double boxHeight) {
        List<double[]> occluders = normalizedOccluders;
        return !occluders.isEmpty()
                && PreviewOcclusionMath.compute(bodyPosition.x, bodyPosition.y, boxWidth, boxHeight,
                        bodyPosition.x, bodyPosition.y, boxWidth, boxHeight,
                        false, occluders).isEmpty();
    }

    /**
     * 立即绘制一帧纹理。Forge 1.20.1 的 {@code MeshBuilder.submit()} 走
     * {@code BufferUploader.drawWithShader}，是同步立即绘制，因此返回前纹理已被采样。
     *
     * <p>绘制目标就是调用时刻绑定的 {@code GL_DRAW_FRAMEBUFFER}：AUI 批次收尾后本方法
     * 不换绑任何 framebuffer，{@code submit()} 的 GL draw 直接落在它上面。因此绘制前先
     * 检查该目标的完整性（窗口最小化、零尺寸或上传失败时为不完整）；不完整就整帧跳过，
     * 既不推入渲染状态也不需要恢复，绑定与后续绘制语义保持不变。</p>
     *
     * <p>绘制只借用 shader、纹理槽、blend 与 cull；这些状态（含 RenderSystem 的逻辑
     * sampler slot 和实际 GL binding、原 shader color、原 blend 开关/因子）由
     * {@link AuiRenderService#pushFilterRenderState()} 快照并在 finally 中按捕获值还原，
     * 不再用默认 shader/blend 覆盖。scissor 与 depth 保持 AUI 当前状态，不做 CPU 回读。</p>
     */
    private static void drawFrameTexture(PoseStack poseStack, int textureId,
                                         List<PreviewOcclusionMath.Quad> pieces,
                                         boolean premultiplied) {
        // 守卫必须放在这里：drawFrame 已用 Base.commitDraws() 冲刷完 AUI 批次，此刻
        // GL_DRAW_FRAMEBUFFER 正是本帧 draw 的真正目标（本方法不重绑）。在任何状态改动和
        // mesh 构建之前返回，所以跳过时没有已推入的 scope 需要恢复，也不会留下脏绑定。
        if (GL30.glCheckFramebufferStatus(GL30.GL_DRAW_FRAMEBUFFER) != GL30.GL_FRAMEBUFFER_COMPLETE) {
            return;
        }
        AuiRenderService render = AuiServices.render();
        AuiRenderService.RenderStateScope state = render.pushFilterRenderState();
        if (state == null) {
            state = AuiRenderService.RenderStateScope.NOOP;
        }
        try {
            // 裸四边形不保证绕序，绘制期间关闭剔除；原值由 scope 还原。
            render.disableCull();
            render.enableBlend();
            render.setBlendFuncSeparate(
                    premultiplied ? GL11.GL_ONE : GL11.GL_SRC_ALPHA,
                    GL11.GL_ONE_MINUS_SRC_ALPHA,
                    GL11.GL_ONE,
                    GL11.GL_ONE_MINUS_SRC_ALPHA
            );
            RenderSystem.setShaderColor(1.0f, 1.0f, 1.0f, 1.0f);
            RenderSystem.setShaderTexture(0, textureId);
            RenderSystem.setShader(GameRenderer::getPositionTexShader);

            // 所有可见块共用一次状态切换与一个批次；不改 stencil，也不读回。
            MeshBuilder mesh = render.beginMesh(MeshMode.QUADS, MeshFormat.POSITION_TEX);
            Matrix4f matrix = poseStack.last().pose();
            for (PreviewOcclusionMath.Quad piece : pieces) {
                float x = (float) piece.x();
                float y = (float) piece.y();
                float width = (float) piece.width();
                float height = (float) piece.height();
                float u0 = (float) piece.u0();
                float v0 = (float) piece.v0();
                float u1 = (float) piece.u1();
                float v1 = (float) piece.v1();
                mesh.vertexUV(matrix, x, y + height, 0.0f, u0, v1);
                mesh.vertexUV(matrix, x + width, y + height, 0.0f, u1, v1);
                mesh.vertexUV(matrix, x + width, y, 0.0f, u1, v0);
                mesh.vertexUV(matrix, x, y, 0.0f, u0, v0);
            }
            mesh.submit();
        } finally {
            state.close();
        }
    }

    private void drawPlaceholder(PoseStack poseStack, Rect rect, String message) {
        Size contentSize = Box.of(this).innerSize();
        if (!(contentSize.width() > 0.0d) || !(contentSize.height() > 0.0d)) {
            return;
        }
        Text text = new Text();
        text.content = message;
        text.fontFamily = "unset";
        text.fontSize = PLACEHOLDER_FONT_SIZE;
        text.fontWeight = 400;
        text.lineHeight = PLACEHOLDER_LINE_HEIGHT;
        text.color = new Color(PLACEHOLDER_COLOR);

        Position contentPosition = rect.getContentPosition();
        double textWidth = Text.measureLine(text, message);
        double x = contentPosition.x + Math.max(0.0d, (contentSize.width() - textWidth) / 2.0d);
        double y = contentPosition.y + Math.max(0.0d, (contentSize.height() - text.lineHeight) / 2.0d);
        FontDrawer.drawFont(poseStack, text, new Position(x, y));
    }
}
