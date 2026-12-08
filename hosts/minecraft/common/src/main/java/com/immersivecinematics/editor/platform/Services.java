package com.immersivecinematics.editor.platform;

import com.immersivecinematics.editor.Constants;
import com.immersivecinematics.editor.platform.services.IPlatformHelper;

import java.util.ServiceLoader;

/**
 * 服务加载入口：接口声明在 common，实现由各平台模块通过
 * {@code META-INF/services/<接口全名>} 提供。
 */
public final class Services {

    public static final IPlatformHelper PLATFORM = load(IPlatformHelper.class);

    public static <T> T load(Class<T> clazz) {

        final T loadedService = ServiceLoader.load(clazz)
                .findFirst()
                .orElseThrow(() -> new NullPointerException("Failed to load service for " + clazz.getName()));
        Constants.LOG.debug("Loaded {} for service {}", loadedService, clazz);
        return loadedService;
    }

    private Services() {
    }
}
