package com.immersivecinematics.editor.host;

import com.immersivecinematics.immersive_cinematics.api.editor.EditorEndpoint;

/**
 * AUI 编辑器连接端点：把主模组 {@link EditorEndpoint} 的三条通道接到游戏内的
 * {@link AuiHostBridge}。
 *
 * <p>WebUI 的一条 WebSocket 对应一个端点；游戏内编辑器则是一整套界面。两者对主模组
 * 会话层完全一致：端点登记后，宿主实际广播 / 定向的状态（{@code playback.state}、
 * {@code flight.state}）走 {@link #sendState}，命令回执与 {@code flight.exit} 走
 * {@link #sendCritical}。本类只负责“是否仍可发送”和把原始 JSON 交给桥，不解析业务、
 * 不持有界面引用。</p>
 *
 * <p>线程契约：{@link #sendState} / {@link #sendCritical} / {@link #isOpen} 可在任意
 * 线程调用，不阻塞、不抛出；解析与界面通知由 {@link AuiHostBridge} 负责切回客户端
 * 线程。端点关闭后两者分别静默丢弃与返回 {@code false}，符合
 * {@link EditorEndpoint} 的丢弃 / 关键文本语义。</p>
 */
public final class AuiEndpoint implements EditorEndpoint {

    /**
     * 桥接接收器：桥只关心两条原始通道，不把端点绑定到具体传输。
     */
    public interface Wire {

        /** 收到可合并状态原文；实现方不得阻塞或抛出。 */
        void onState(String json);

        /**
         * 收到关键文本原文。
         *
         * @return {@code false} 表示当前无法接收，宿主会放弃该端点；已接收（即使内容
         *         无法解析）返回 {@code true}
         */
        boolean onCritical(String json);
    }

    private final String endpointId;
    private final Wire wire;
    /** 只有 attach 后为 true；detach 立即关闭，迟到消息据此丢弃。 */
    private volatile boolean open;

    public AuiEndpoint(String endpointId, Wire wire) {
        if (endpointId == null || endpointId.isBlank()) {
            throw new IllegalArgumentException("endpointId must not be blank");
        }
        this.endpointId = endpointId;
        this.wire = wire;
    }

    @Override
    public String endpointId() {
        return endpointId;
    }

    @Override
    public void sendState(String json) {
        if (json == null || !open) {
            return;
        }
        Wire sink = wire;
        if (sink == null) {
            return;
        }
        try {
            sink.onState(json);
        } catch (RuntimeException | LinkageError ignored) {
            // 可合并状态允许丢旧；发送方不得因此中断宿主推送循环。
        }
    }

    @Override
    public boolean sendCritical(String json) {
        if (json == null || !open) {
            return false;
        }
        Wire sink = wire;
        if (sink == null) {
            return false;
        }
        try {
            return sink.onCritical(json);
        } catch (RuntimeException | LinkageError ignored) {
            return false;
        }
    }

    @Override
    public boolean isOpen() {
        return open;
    }

    /** 只由 {@link AuiHostBridge} 的 attach / detach 维护。 */
    void setOpen(boolean open) {
        this.open = open;
    }
}
