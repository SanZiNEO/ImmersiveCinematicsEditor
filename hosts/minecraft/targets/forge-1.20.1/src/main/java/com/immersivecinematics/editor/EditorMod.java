package com.immersivecinematics.editor;

import net.minecraftforge.fml.common.Mod;

@Mod(Constants.MOD_ID)
public class EditorMod {

    public EditorMod() {

        Constants.LOG.info("Hello Forge world!");
        EditorCommon.init();
    }
}
