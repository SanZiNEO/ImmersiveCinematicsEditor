package com.immersivecinematics.editor.forge;

import com.immersivecinematics.editor.EditorScreen;
import com.immersivecinematics.immersive_cinematics.api.editor.EditorHostApi;
import com.immersivecinematics.immersive_cinematics.editor.shared.EditorCarrier;
import net.minecraftforge.fml.ModList;

/**
 * 主模组 {@link EditorCarrier} 合同在本附属模组中的 Forge 实现。
 *
 * <p>界面生命周期全部委托给 common 的 {@link EditorScreen}：载体的开关与释放逻辑只有一份，
 * 载体本身不持有页面、文档或帧租约。所有方法都只在客户端线程被入口调用。</p>
 */
public final class ForgeEditorCarrier implements EditorCarrier {

    private static final String APRICITYUI_MOD_ID = "apricityui";

    @Override
    public boolean isAvailable() {

        return ModList.get().isLoaded(APRICITYUI_MOD_ID);
    }

    @Override
    public boolean isOpen() {

        return EditorScreen.isOpen();
    }

    @Override
    public boolean open(EditorHostApi host) {

        return EditorScreen.open(host);
    }

    @Override
    public void close() {

        EditorScreen.close();
    }
}
