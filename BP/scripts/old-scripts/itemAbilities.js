import { getMorphEntityType } from "../data/morphs";
import { world, system, ItemStack } from "@minecraft/server";

system.runInterval(() => {
  for (const player of world.getPlayers()) {
    if (getMorphEntityType(player) === "minecraft:skeleton" || getMorphEntityType(player) === "minecraft:pillager") {
      player.runCommand('replaceitem entity @s slot.inventory 8 arrow 1 0 {"item_lock":{"mode":"lock_in_slot"},"keep_on_death":{}}');
      system.runTimeout(() => {
        if (getMorphEntityType(player) !== "minecraft:skeleton" && getMorphEntityType(player) !== "minecraft:pillager") {
          player.runCommand("replaceitem entity @s slot.inventory 8 air");
        };
      }, 5);
    } else if (getMorphEntityType(player) === "minecraft:stray") {
      player.runCommand('replaceitem entity @s slot.inventory 8 arrow 1 19 {"item_lock":{"mode":"lock_in_slot"},"keep_on_death":{}}');
      system.runTimeout(() => {
        if (getMorphEntityType(player) !== "minecraft:stray") {
          player.runCommand("replaceitem entity @s slot.inventory 8 air");
        };
      }, 5);
    } else if (getMorphEntityType(player) === "minecraft:bogged") {
      player.runCommand('replaceitem entity @s slot.inventory 8 arrow 1 26 {"item_lock":{"mode":"lock_in_slot"},"keep_on_death":{}}');
      system.runTimeout(() => {
        if (getMorphEntityType(player) !== "minecraft:bogged") {
          player.runCommand("replaceitem entity @s slot.inventory 8 air");
        };
      }, 5);
    };
  };
}, 5);

const SLOT_TO_SWAP = 17;

system.afterEvents.scriptEventReceive.subscribe(({ id, sourceEntity }) => {
  switch (id) {
    case "morph:replace":
      const selectedSlot = sourceEntity.selectedSlotIndex;
      const container = sourceEntity.getComponent("minecraft:inventory").container;

      container.swapItems(SLOT_TO_SWAP, selectedSlot, container);
      sourceEntity.triggerEvent("morph:drop_item");
      container.swapItems(SLOT_TO_SWAP, selectedSlot, container);

      container.setItem(SLOT_TO_SWAP, new ItemStack("minecraft:arrow"));
      break;
  }
});
