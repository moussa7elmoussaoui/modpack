import { getMorphEntityType } from "../data/morphs";
import { world, EntityDamageCause } from "@minecraft/server";

world.afterEvents.entityHurt.subscribe(data => {
  const { damageSource, hurtEntity } = data;
  if (damageSource.damagingEntity && damageSource.damagingEntity.typeId == "minecraft:player" && damageSource.cause == EntityDamageCause.entityAttack) {
    if (getMorphEntityType(damageSource.damagingEntity) === "minecraft:wither_skeleton") { hurtEntity.addEffect("wither", 200); };
    if (getMorphEntityType(damageSource.damagingEntity) === "minecraft:husk") { hurtEntity.addEffect("hunger", 600); };
    if (getMorphEntityType(damageSource.damagingEntity) === "minecraft:cave_spider") { hurtEntity.addEffect("poison", 140); };
    if (getMorphEntityType(damageSource.damagingEntity) === "minecraft:bee" && damageSource.damagingEntity.getComponent("minecraft:mark_variant").value == 0) {
      hurtEntity.addEffect("poison", 200);
      if (damageSource.damagingEntity.getGameMode() != "Creative") {
        damageSource.damagingEntity.triggerEvent("morph:bee_no_stinger");
        damageSource.damagingEntity.dimension.playSound("mob.bee.sting", damageSource.damagingEntity.location);
      };
    };
  };
});