import { Player, world } from "@minecraft/server";
import { getMorphEntityType } from "../data/morphs";

const ENTITY_TYPES = [
  "minecraft:skeleton",
  "minecraft:stray",
  "minecraft:pillager",
  "minecraft:bogged"
];

world.afterEvents.projectileHitBlock.subscribe(({ projectile, source }) => {
  if (projectile.typeId !== "minecraft:arrow" || !(source instanceof Player)) return;

  const entityType = getMorphEntityType(source);
  if (!ENTITY_TYPES.includes(entityType)) return;

  projectile.remove();
});