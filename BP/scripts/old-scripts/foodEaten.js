import { getMorphEntityType } from "../data/morphs";
import { world } from "@minecraft/server";

world.afterEvents.itemCompleteUse.subscribe(data => {
  const { itemStack, source } = data;
  if (source.typeId == "minecraft:player") {
    if (getMorphEntityType(source) === "minecraft:zombie_villager_v2" && !source.getComponent("minecraft:is_shaking") && itemStack.typeId == "minecraft:golden_apple") {
      source.triggerEvent("morph:zombie_villager_cure");
    };
    if (getMorphEntityType(source) === "minecraft:parrot" && source.getGameMode() != "Creative" && itemStack.typeId == "minecraft:cookie") {
      source.addEffect("fatal_poison", 20000);
    };
  };
});