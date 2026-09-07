import { getMorphEntityType } from "../../data/morphs";
import { world, system } from "@minecraft/server";

const duration = {};

system.runInterval(() => {
  for (const player of world.getPlayers()) {
    if (duration[player.id] == undefined) { duration[player.id] = 0; };
    if (getMorphEntityType(player) === "minecraft:fox" && player.isSneaking && player.isOnGround && !player.isInWater) {
      if (duration[player.id] == 40) {
        player.applyKnockback({ x: player.getViewDirection().x, z: player.getViewDirection().z }, 1);
        player.triggerEvent("morph:fox_start_pouncing");
      };
      duration[player.id]++;
    } else { duration[player.id] = 0; };
  };
});