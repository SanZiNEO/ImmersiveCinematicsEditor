package com.immersivecinematics.editor;

import com.immersivecinematics.editor.platform.Services;

/**
 * 加载器无关的初始化入口。
 */
public final class EditorCommon {

    public static void init() {

        Constants.LOG.info("ImmersiveCinematics Editor on {} ({})",
                Services.PLATFORM.getPlatformName(), Services.PLATFORM.getEnvironmentName());
    }

    private EditorCommon() {
    }
}
