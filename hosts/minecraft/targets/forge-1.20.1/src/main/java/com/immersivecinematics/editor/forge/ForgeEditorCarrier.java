package com.immersivecinematics.editor.forge;

import com.immersivecinematics.editor.webview.WebViewEditorScreen;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorHostApi;
import com.immersivecinematics.immersive_cinematics.editor.shared.EditorCarrier;
import com.sighs.apricityui.spi.AuiServices;
import com.sighs.apricityui.spi.AuiWebViewService;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;
import net.minecraftforge.fml.ModList;

/**
 * 主模组 {@link EditorCarrier} 合同在本附属模组中的 Forge 实现。
 *
 * <p>界面生命周期全部委托给 {@link WebViewEditorScreen}：载体仅回答入口需要的四个问题，
 * 不持有页面、文档或帧租约，也不再回落到任何原生 AUI 界面。打开失败且编辑器开关开启时，
 * 载体在当前客户端向玩家发出一条带冷却的聊天提示，说明 WebUI 后端不可用的原因与替代方案。
 * 所有方法都只在客户端线程被入口调用（{@link #isAvailable()} 除外，它只做只读查询）。</p>
 */
public final class ForgeEditorCarrier implements EditorCarrier {

    private static final String APRICITYUI_MOD_ID = "apricityui";

    /** 同一会话内两次失败提示的最小间隔，避免重复打开时刷屏。 */
    private static final long UNAVAILABLE_NOTICE_COOLDOWN_NANOS = 10_000_000_000L;

    private static long lastUnavailableNoticeNanos;

    @Override
    public boolean isAvailable() {

        return ModList.get().isLoaded(APRICITYUI_MOD_ID);
    }

    @Override
    public boolean isOpen() {

        return WebViewEditorScreen.isOpen();
    }

    @Override
    public boolean open(EditorHostApi host) {

        if (WebViewEditorScreen.open(host)) {
            return true;
        }
        if (host != null && host.isEnabled()) {
            notifyWebUiUnavailable();
        }
        return false;
    }

    @Override
    public void close() {

        WebViewEditorScreen.close();
    }

    /**
     * 在客户端聊天栏说明 WebUI 编辑器无法打开：后端不可用时带上
     * {@link AuiWebViewService#unavailableReason()}，并提示需要 Windows x64 + WebView2 Runtime
     * 或改用独立桌面版 WebUI 编辑器。只做尽力而为的提示，任何服务读取故障都不改变
     * {@link #open(EditorHostApi)} 的 {@code false} 返回值。
     */
    private static void notifyWebUiUnavailable() {
        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft == null || !minecraft.isSameThread() || minecraft.player == null) {
            return;
        }
        long now = System.nanoTime();
        if (lastUnavailableNoticeNanos != 0L
                && now - lastUnavailableNoticeNanos < UNAVAILABLE_NOTICE_COOLDOWN_NANOS) {
            return;
        }
        lastUnavailableNoticeNanos = now;

        String reason = webViewUnavailableReason();
        StringBuilder message = new StringBuilder("WebUI 编辑器无法打开");
        if (!reason.isEmpty()) {
            message.append("：").append(reason);
        }
        message.append("。需要 Windows x64 与 WebView2 Runtime，或改用独立桌面版 WebUI 编辑器。");
        minecraft.player.sendSystemMessage(Component.literal(message.toString()));
    }

    /** 后端不可用时的诊断原因；可用、未注册或读取失败时返回空串。 */
    private static String webViewUnavailableReason() {
        try {
            AuiWebViewService webView = AuiServices.webView();
            if (webView == null || webView.isAvailable()) {
                return "";
            }
            String reason = webView.unavailableReason();
            return reason == null ? "" : reason.trim();
        } catch (RuntimeException | LinkageError failure) {
            return "";
        }
    }
}
