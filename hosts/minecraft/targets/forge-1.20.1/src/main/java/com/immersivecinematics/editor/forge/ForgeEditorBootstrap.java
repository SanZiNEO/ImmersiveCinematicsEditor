package com.immersivecinematics.editor.forge;

import com.immersivecinematics.editor.Constants;
import com.immersivecinematics.immersive_cinematics.editor.shared.EditorEntry;
import net.minecraftforge.api.distmarker.Dist;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.fml.event.lifecycle.FMLClientSetupEvent;

/**
 * Forge 客户端装配：在客户端主线程把 INGAME 载体注册给主模组入口。
 *
 * <p>只做注册，不打开界面、不挂端点、不订阅帧源；入口键与互斥/回退都由主模组负责。</p>
 */
@Mod.EventBusSubscriber(modid = Constants.MOD_ID, value = Dist.CLIENT, bus = Mod.EventBusSubscriber.Bus.MOD)
public final class ForgeEditorBootstrap {

    private static boolean registered;

    @SubscribeEvent
    public static void onClientSetup(FMLClientSetupEvent event) {

        event.enqueueWork(ForgeEditorBootstrap::register);
    }

    private static void register() {

        if (registered) {
            return;
        }
        registered = true;
        EditorEntry.registerInGame(new ForgeEditorCarrier());
        Constants.LOG.info("Registered INGAME editor carrier");
    }

    private ForgeEditorBootstrap() {
    }
}
