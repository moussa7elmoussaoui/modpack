import { EntityComponentTypes, EquipmentSlot, ItemLockMode, MolangVariableMap, Player, system, world } from "@minecraft/server";
import { SimulatedPlayer } from "@minecraft/server-gametest";
import morphs from "../../data/morphs";
import { Morph } from "../../morph/class";
import { morphEvents, playerHasWornOmnitrix } from "../../morph/entity-methods";
import { namespace } from "../../utils/pack-data";
import { feedback } from "../../utils/messages";
import { renameItemTypeId } from "../../utils/rename-item";
import { isActiveOmnitrix, isOwnedOmnitrix, OMNITRIX_ACTIVE_PROPERTY, OMNITRIX_OWNER_NAME_PROPERTY } from "../../utils/omnitrix-ownership";
import { initializeStoredMorphs, readStoredMorphIds } from "./morph-storage";
import { applyMorphSelection, closeMorphMenuForms, getMorphMenuMorphIds, registerOmnitrixUseHandler, showMorphMenu } from "./morph-menu";

const IDENTIFIER = "omnitrix";
const namespacedId = namespace.toNamespacedId(IDENTIFIER);
const WORN_ITEM_ID = "dark7mc:omnitrix_worn";
const PLAYER_ENTITY_TYPE = "minecraft:player";
const WITHER_ENTITY_TYPE = "minecraft:wither";
const STATE_PROPERTY = "dark7mc:omnitrix_state";
const STATES = Object.freeze({
  unworn: "unworn",
  closed: "worn_closed",
  opening: "opening",
  open: "open",
  closing: "closing"
});
const ANIMATION_TICKS = 10;
const SIMULATED_MORPH_DELAY_MIN_TICKS = 20;
const SIMULATED_MORPH_DELAY_MAX_TICKS = 60;
const HOLDING_ANIMATION_TICKS = 10;
const HOLDING_STATE_TRANSITION_TICKS = 12;
const holdingAnimationStates = new Map();
const idleSoundInstances = new Map();
const OMNITRIX_SOUNDS = Object.freeze({
  open: "item.omnitrix.open",
  openIdle: "item.omnitrix.open_idle",
  raise: "item.omnitrix.raise",
  lower: "item.omnitrix.lower"
});

const OMNITRIX_WORN_MESSAGE = feedback("morph.omnitrix_worn");
const lastOmnitrixUseTicks = new Map();

const SPECIAL_MORPH_CONFIGS = Object.freeze({
  "DARK7MC": Object.freeze({
    entityType: "dark7mc:night_fury",
    morphId: "dark7mc:night_fury[]",
    unlockNotifiedProperty: "nightFuryUnlockNotified"
  })
});

function isHiddenSpecialMorph(morphId, source) {
  for (const [ownerName, config] of Object.entries(SPECIAL_MORPH_CONFIGS)) {
    if (morphId === config.morphId && source.name !== ownerName) return true;
  }
  return false;
}

export { isHiddenSpecialMorph, findActiveOmnitrix, hasWornOmnitrix };

function initializeOmnitrix(itemStack, owner) {
  return initializeStoredMorphs(itemStack, owner.name);
}

function findActiveOmnitrix(player) {
  const inventory = player.getComponent("minecraft:inventory").container;
  for (let slot = 0; slot < inventory.size; slot++) {
    const itemStack = inventory.getItem(slot);
    if (isOwnedOmnitrix(itemStack, player)) return { inventory, slot, itemStack };
  }
}

function findActiveOmnitrixSlot(player) {
  const offhandSlot = player.getComponent(EntityComponentTypes.Equippable)?.getEquipmentSlot(EquipmentSlot.Offhand);
  if (isOwnedOmnitrix(offhandSlot?.getItem(), player)) return offhandSlot;

  const activeOmnitrix = findActiveOmnitrix(player);
  return activeOmnitrix === undefined
    ? undefined
    : activeOmnitrix.inventory.getSlot(activeOmnitrix.slot);
}

export function removeMorphFromActiveOmnitrix(player, morph) {
  const activeOmnitrix = findActiveOmnitrix(player);
  if (activeOmnitrix === undefined || !activeOmnitrix.itemStack.hasMorph(morph)) return false;

  activeOmnitrix.itemStack.removeMorph(morph);
  activeOmnitrix.inventory.setItem(activeOmnitrix.slot, activeOmnitrix.itemStack);
  return true;
}

function hasWornOmnitrix(player) {
  return playerHasWornOmnitrix(player);
}

function clearOffhandForWornOmnitrix(player) {
  const equippable = player.getComponent(EntityComponentTypes.Equippable);
  const offhandItem = equippable?.getEquipment(EquipmentSlot.Offhand);
  if (offhandItem === undefined) return;
  if (isOwnedOmnitrix(offhandItem, player)) return;

  equippable.setEquipment(EquipmentSlot.Offhand, undefined);

  const inventory = player.getComponent("minecraft:inventory").container;
  const remainingItem = inventory.addItem(offhandItem);
  if (remainingItem !== undefined) player.dimension.spawnItem(remainingItem, player.location);
}

function stopOmnitrixIdleSound(player) {
  const soundInstance = idleSoundInstances.get(player.id);
  if (soundInstance === undefined) return;

  idleSoundInstances.delete(player.id);
  soundInstance.stop();
}

function playOmnitrixIdleSound(player) {
  stopOmnitrixIdleSound(player);
  const soundInstance = player.dimension.playSound(OMNITRIX_SOUNDS.openIdle, player.location, { loopCount: -1 });
  idleSoundInstances.set(player.id, soundInstance);
}

function updateHoldingAnimationOffhandLock(player, isHoldingWornOmnitrix) {
  const currentTick = system.currentTick;
  let animationState = holdingAnimationStates.get(player.id);

  if (animationState === undefined) {
    if (!isHoldingWornOmnitrix) return;

    animationState = { phase: "raising", startedTick: currentTick };
    holdingAnimationStates.set(player.id, animationState);
    player.playSound(OMNITRIX_SOUNDS.raise);
    clearOffhandForWornOmnitrix(player);
    return;
  }

  const elapsedTicks = currentTick - animationState.startedTick;
  if (animationState.phase === "raising") {
    clearOffhandForWornOmnitrix(player);
    if (isHoldingWornOmnitrix || elapsedTicks <= HOLDING_STATE_TRANSITION_TICKS) return;

    animationState.phase = "lowering";
    animationState.startedTick = currentTick;
    player.playSound(OMNITRIX_SOUNDS.lower);
    clearOffhandForWornOmnitrix(player);
    return;
  }

  if (elapsedTicks < HOLDING_ANIMATION_TICKS) clearOffhandForWornOmnitrix(player);
  if (elapsedTicks <= HOLDING_STATE_TRANSITION_TICKS) return;

  if (isHoldingWornOmnitrix) {
    animationState.phase = "raising";
    animationState.startedTick = currentTick;
    player.playSound(OMNITRIX_SOUNDS.raise);
    clearOffhandForWornOmnitrix(player);
    return;
  }

  holdingAnimationStates.delete(player.id);
}

function synchronizeOmnitrixSlot(player, slot, shouldHideItem) {
  const itemStack = slot.getItem();
  if (!isActiveOmnitrix(itemStack)) return;

  const isOwner = isOwnedOmnitrix(itemStack, player);
  const targetItemId = shouldHideItem && isOwner ? WORN_ITEM_ID : namespacedId;
  const targetLockMode = isOwner ? ItemLockMode.inventory : ItemLockMode.none;
  if (itemStack.typeId === targetItemId && itemStack.lockMode === targetLockMode) return;

  const updatedItemStack = itemStack.typeId === targetItemId
    ? itemStack
    : renameItemTypeId(itemStack, targetItemId);
  updatedItemStack.lockMode = targetLockMode;
  slot.setItem(updatedItemStack);
}

function synchronizeOmnitrixItems(player, shouldHideItem) {
  const inventory = player.getComponent("minecraft:inventory").container;
  for (let slot = 0; slot < inventory.size; slot++) {
    synchronizeOmnitrixSlot(player, inventory.getSlot(slot), shouldHideItem);
  }

  const offhandSlot = player.getComponent(EntityComponentTypes.Equippable)?.getEquipmentSlot(EquipmentSlot.Offhand);
  if (offhandSlot !== undefined) synchronizeOmnitrixSlot(player, offhandSlot, shouldHideItem);
}

function setOmnitrixState(player, state) {
  player.setProperty(STATE_PROPERTY, state);
}

function isOmnitrixVisible(player) {
  return player.getProperty("dark7mc:morph_omnitrix") === true;
}

function bindOmnitrix(player, slot, itemStack, handSlot, equippable) {
  if (handSlot === "Offhand" && equippable === undefined) return false;
  if (hasWornOmnitrix(player)) return false;

  initializeOmnitrix(itemStack, player);
  itemStack.setDynamicProperty(OMNITRIX_OWNER_NAME_PROPERTY, player.name);
  itemStack.setDynamicProperty(OMNITRIX_ACTIVE_PROPERTY, true);
  itemStack.setLore([feedback("morph.omnitrix.bound_to", [player.name])]);
  itemStack.lockMode = ItemLockMode.inventory;
  itemStack.keepOnDeath = true;

  const wornItemStack = renameItemTypeId(itemStack, WORN_ITEM_ID);
  if (handSlot === "Offhand") {
    if (!equippable.setEquipment(EquipmentSlot.Offhand, wornItemStack)) return false;
  } else {
    const inventory = player.getComponent("minecraft:inventory").container;
    inventory.setItem(slot, wornItemStack);
  }
  setOmnitrixState(player, STATES.closed);
  return true;
}

function openOmnitrixMenu(player, onOpened) {
  if (!hasWornOmnitrix(player) || player.getProperty(STATE_PROPERTY) !== STATES.closed) return false;

  if (!isOmnitrixVisible(player)) {
    setOmnitrixState(player, STATES.open);
    try {
      onOpened();
    } catch {
      closeOmnitrixMenu(player);
    }
    return true;
  }

  setOmnitrixState(player, STATES.opening);
  player.dimension.playSound(OMNITRIX_SOUNDS.open, player.location);
  system.runTimeout(() => {
    if (player.getProperty(STATE_PROPERTY) !== STATES.opening) return;
    if (!hasWornOmnitrix(player)) {
      setOmnitrixState(player, STATES.unworn);
      return;
    }
    setOmnitrixState(player, STATES.open);
    playOmnitrixIdleSound(player);
    try {
      onOpened();
    } catch {
      closeOmnitrixMenu(player);
    }
  }, ANIMATION_TICKS);
  return true;
}

function closeOmnitrixMenu(player) {
  if (!hasWornOmnitrix(player)) {
    stopOmnitrixIdleSound(player);
    setOmnitrixState(player, STATES.unworn);
    return;
  }

  const state = player.getProperty(STATE_PROPERTY);
  if (state === STATES.unworn || state === STATES.closed || state === STATES.closing) return;

  if (!isOmnitrixVisible(player)) {
    stopOmnitrixIdleSound(player);
    setOmnitrixState(player, STATES.closed);
    return;
  }

  stopOmnitrixIdleSound(player);
  setOmnitrixState(player, STATES.closing);
  system.runTimeout(() => {
    if (player.getProperty(STATE_PROPERTY) !== STATES.closing) return;
    setOmnitrixState(player, hasWornOmnitrix(player) ? STATES.closed : STATES.unworn);
  }, ANIMATION_TICKS);
}

function chooseSimulatedPlayerMorph(player, requestedMorphId) {
  const delayTicks = SIMULATED_MORPH_DELAY_MIN_TICKS + Math.floor(
    Math.random() * (SIMULATED_MORPH_DELAY_MAX_TICKS - SIMULATED_MORPH_DELAY_MIN_TICKS + 1)
  );

  system.runTimeout(() => {
    try {
      if (!player.isValid || player.getProperty(STATE_PROPERTY) !== STATES.open) return;

      const activeOmnitrix = findActiveOmnitrix(player);
      if (activeOmnitrix === undefined ||
        !isActiveOmnitrix(activeOmnitrix.itemStack) ||
        !isOwnedOmnitrix(activeOmnitrix.itemStack, player)) {
        closeOmnitrixMenu(player);
        return;
      }

      const itemSlot = activeOmnitrix.inventory.getSlot(activeOmnitrix.slot);
      const morphIds = getMorphMenuMorphIds(
        player,
        itemSlot,
        activeOmnitrix.itemStack,
        morphId => isHiddenSpecialMorph(morphId, player)
      );
      if (morphIds.length > 0) {
        const morphId = requestedMorphId === undefined
          ? morphIds[Math.floor(Math.random() * morphIds.length)]
          : morphIds.find(candidate => candidate === requestedMorphId);
        if (morphId !== undefined) applyMorphSelection(player, itemSlot, morphId);
      }
      closeOmnitrixMenu(player);
    } catch {
      if (player.isValid) closeOmnitrixMenu(player);
    }
  }, delayTicks);
}

export function requestSimulatedPlayerMorph(player, morphId) {
  if (!(player instanceof SimulatedPlayer)) return false;

  const activeOmnitrix = findActiveOmnitrix(player);
  if (activeOmnitrix === undefined ||
    !isActiveOmnitrix(activeOmnitrix.itemStack) ||
    !isOwnedOmnitrix(activeOmnitrix.itemStack, player)) return false;

  const itemSlot = activeOmnitrix.inventory.getSlot(activeOmnitrix.slot);
  const morphIds = getMorphMenuMorphIds(
    player,
    itemSlot,
    activeOmnitrix.itemStack,
    candidate => isHiddenSpecialMorph(candidate, player)
  );
  if (!morphIds.includes(morphId)) return false;

  if (player.getProperty(STATE_PROPERTY) === STATES.unworn) setOmnitrixState(player, STATES.closed);
  return openOmnitrixMenu(player, () => chooseSimulatedPlayerMorph(player, morphId));
}

export default { id: IDENTIFIER };

export function handleOmnitrixUse({ source, handSlot }) {
  if (!(source instanceof Player)) return;

  const inventory = source.getComponent("minecraft:inventory").container;
  const slot = source.selectedSlotIndex;
  const mainhandItem = inventory.getItem(slot);
  const equippable = source.getComponent(EntityComponentTypes.Equippable);
  const offhandItem = equippable?.getEquipment(EquipmentSlot.Offhand);
  if (handSlot === "Offhand" && mainhandItem?.hasComponent(namespacedId)) return;
  const currentTick = system.currentTick;
  if (lastOmnitrixUseTicks.get(source.id) === currentTick) return;
  lastOmnitrixUseTicks.set(source.id, currentTick);
  const usedHandSlot = (handSlot === "Offhand" ||
    (handSlot === undefined && !mainhandItem?.hasComponent(namespacedId) && offhandItem?.hasComponent(namespacedId)))
    ? "Offhand"
    : "Mainhand";
  const itemStack = usedHandSlot === "Offhand" ? offhandItem : mainhandItem;
  if (!itemStack?.hasComponent(namespacedId)) return;

  if (!isActiveOmnitrix(itemStack)) {
    if (!bindOmnitrix(source, slot, itemStack, usedHandSlot, equippable)) source.sendMessage(OMNITRIX_WORN_MESSAGE);
    return;
  }

  if (!isOwnedOmnitrix(itemStack, source)) {
    source.sendMessage(feedback("morph.omnitrix.not_owner", [itemStack.getDynamicProperty(OMNITRIX_OWNER_NAME_PROPERTY)]));
    return;
  }

  if (source.getProperty(STATE_PROPERTY) === STATES.unworn) setOmnitrixState(source, STATES.closed);

  if (source instanceof SimulatedPlayer) {
    openOmnitrixMenu(source, () => chooseSimulatedPlayerMorph(source));
    return;
  }

  openOmnitrixMenu(source, () => {
    const itemSlot = findActiveOmnitrixSlot(source);
    if (itemSlot === undefined) {
      closeOmnitrixMenu(source);
      return;
    }

    showMorphMenu(
      source,
      itemSlot,
      {
        close: () => closeOmnitrixMenu(source),
        isWorn: () => hasWornOmnitrix(source),
        isMorphHidden: morphId => isHiddenSpecialMorph(morphId, source)
      }
    );
  });
}

registerOmnitrixUseHandler(handleOmnitrixUse);

world.afterEvents.playerSpawn.subscribe(({ player }) => {
  system.run(() => {
    if (!hasWornOmnitrix(player)) {
      setOmnitrixState(player, STATES.unworn);
      return;
    }

    setOmnitrixState(player, STATES.closed);
  });
});

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  lastOmnitrixUseTicks.delete(playerId);
  holdingAnimationStates.delete(playerId);
  const idleSound = idleSoundInstances.get(playerId);
  if (idleSound === undefined) return;

  idleSoundInstances.delete(playerId);
  idleSound.stop();
});

morphEvents.afterMorph.subscribe(({ player, previousMorph, soulSwitch }) => {
  closeMorphMenuForms(player);
  if (soulSwitch) giveMorphToPlayer(player, previousMorph);
  stopOmnitrixIdleSound(player);
  setOmnitrixState(player, hasWornOmnitrix(player) ? STATES.closed : STATES.unworn);
});

system.runInterval(() => {
  for (const player of world.getPlayers()) {
    const hasWornOmnitrixItem = hasWornOmnitrix(player);
    const currentMorph = player.getMorph();
    const shouldRenderMorphOmnitrix = hasWornOmnitrixItem && currentMorph?.wearsOmnitrix === true;

    if (player.getProperty("dark7mc:morph_omnitrix") !== shouldRenderMorphOmnitrix) {
      player.setProperty("dark7mc:morph_omnitrix", shouldRenderMorphOmnitrix);
    }
    if (!shouldRenderMorphOmnitrix) stopOmnitrixIdleSound(player);

    synchronizeOmnitrixItems(player, shouldRenderMorphOmnitrix);

    if (!hasWornOmnitrixItem) {
      closeMorphMenuForms(player);
      if (player.getProperty(STATE_PROPERTY) !== STATES.unworn) {
        setOmnitrixState(player, STATES.unworn);
      }
    } else if (player.getProperty(STATE_PROPERTY) === STATES.unworn) {
      setOmnitrixState(player, STATES.closed);
    }

    const inventory = player.getComponent("minecraft:inventory").container;
    const selectedItemStack = inventory.getItem(player.selectedSlotIndex);
    const isHoldingWornOmnitrix = hasWornOmnitrixItem &&
      selectedItemStack?.typeId === WORN_ITEM_ID &&
      isOwnedOmnitrix(selectedItemStack, player);
    updateHoldingAnimationOffhandLock(player, isHoldingWornOmnitrix);

    if (player instanceof SimulatedPlayer) {
      player.selectedSlotIndex = player.selectedSlotIndex;
    }
  }
});

function unlockSpecialMorph(player, config) {
  const itemSlot = findActiveOmnitrixSlot(player);
  const itemStack = itemSlot?.getItem();
  if (itemStack === undefined) return false;

  const morph = new Morph(config.entityType);
  if (itemStack.hasMorph(morph)) return false;

  itemStack.addMorph(morph);
  let shouldNotify = false;
  if (itemStack.getDynamicProperty(config.unlockNotifiedProperty) !== true) {
    itemStack.setDynamicProperty(config.unlockNotifiedProperty, true);
    shouldNotify = true;
  }
  itemSlot.setItem(itemStack);
  return shouldNotify;
}

system.runInterval(() => {
  for (const player of world.getPlayers()) {
    const config = SPECIAL_MORPH_CONFIGS[player.name];
    if (config === undefined || !isSecretMorphOwner(player, config) || !unlockSpecialMorph(player, config)) continue;

    player.sendMessage(feedback("morph.unlock.special", [], "§b"));
    player.dimension.spawnParticle("dark7mc:morph_unlock_burst", {
      x: player.location.x,
      y: player.location.y + 0.5,
      z: player.location.z
    });
    player.dimension.playSound("beacon.activate", player.location);
  }
}, 20);

world.afterEvents.entityDie.subscribe(({ damageSource, deadEntity }) => {
  const { damagingEntity } = damageSource;
  if (deadEntity.typeId === WITHER_ENTITY_TYPE) return;
  if (!(damagingEntity instanceof Player && isOmnitrixOwner(damagingEntity))) return;

  if (deadEntity.typeId === PLAYER_ENTITY_TYPE) {
    if (damagingEntity.name === deadEntity.name || deadEntity.name.length === 0) return;
    giveKilledMobMorphToPlayer(
      damagingEntity,
      deadEntity,
      new Morph(PLAYER_ENTITY_TYPE, {}, deadEntity.name, playerHasWornOmnitrix(deadEntity))
    );
  } else if (deadEntity.typeId in morphs) {
    const morph = deadEntity.getMorph();
    if (morph !== undefined) giveKilledMobMorphToPlayer(damagingEntity, deadEntity, morph);
  } else {
    const unavailableMobsCollected = JSON.parse(damagingEntity.getDynamicProperty("unavailableMobsCollected") ?? "[]");
    const entityType = deadEntity.typeId;
    if (unavailableMobsCollected.includes(entityType)) return;

    damagingEntity.setDynamicProperty("unavailableMobsCollected", JSON.stringify(unavailableMobsCollected.concat(entityType)));
    const message = `morph.unavailable.${entityType.split(":")[0] === "minecraft" ? "vanilla" : "modded"}`;
    damagingEntity.sendMessage(feedback(message));
  }
});

world.afterEvents.entityHurt.subscribe(({ damageSource, hurtEntity }) => {
  if (hurtEntity.typeId !== WITHER_ENTITY_TYPE || hurtEntity.getComponent("minecraft:health")?.currentValue !== 0) return;

  const player = damageSource.damagingEntity;
  if (!(player instanceof Player && isOmnitrixOwner(player))) return;
  giveKilledMobMorphToPlayer(player, hurtEntity, new Morph(WITHER_ENTITY_TYPE));
});

world.afterEvents.playerBreakBlock.subscribe(({ block, brokenBlockPermutation, player }) => {
  if (brokenBlockPermutation.type.id !== "minecraft:creaking_heart" ||
    brokenBlockPermutation.getState("creaking_heart_state") !== "awake" || !isOmnitrixOwner(player)) return;
  giveKilledMobMorphToPlayer(player, block, new Morph("minecraft:creaking"));
});

function isSecretMorphOwner(player, config) {
  const morph = player.getMorph();
  return player.level >= 100 &&
    morph?.entityType === PLAYER_ENTITY_TYPE &&
    morph.playerName === player.name &&
    hasOmnitrixWithoutMorph(player, config);
}

function hasOmnitrixWithoutMorph(player, config) {
  const itemStack = findActiveOmnitrixSlot(player)?.getItem();
  return itemStack !== undefined && !itemStack.hasMorph(new Morph(config.entityType));
}

function giveKilledMobMorphToPlayer(player, deadEntity, morph) {
  if (!giveMorphToPlayer(player, morph)) return;

  const { location: damagerLocation } = player;
  const headLocation = deadEntity.getHeadLocation?.() ?? deadEntity.center();
  const particleVariables = new MolangVariableMap();
  const particleDirection = {
    x: damagerLocation.x - headLocation.x,
    y: (damagerLocation.y + 0.5) - headLocation.y,
    z: damagerLocation.z - headLocation.z
  };
  particleVariables.setVector3("variable.direction", particleDirection);
  particleVariables.setFloat("variable.distance", Math.sqrt(
    particleDirection.x ** 2 + particleDirection.y ** 2 + particleDirection.z ** 2
  ));

  deadEntity.dimension.spawnParticle("dark7mc:soul_orb_particle", headLocation, particleVariables);
  const orbImpactLocation = { x: damagerLocation.x, y: damagerLocation.y + 0.5, z: damagerLocation.z };
  const orbImpactDimension = player.dimension;
  system.runTimeout(() => orbImpactDimension.spawnParticle("dark7mc:morph_unlock_burst", orbImpactLocation), 10);
  player.dimension.playSound("beacon.activate", damagerLocation);
}

function giveMorphToPlayer(player, morph) {
  if (!(player instanceof Player)) throw new TypeError("Expected 'player' argument to be an instance of Player");
  if (!(morph instanceof Morph)) throw new TypeError("Expected argument to be an instance of Morph");

  const activeOmnitrix = findActiveOmnitrix(player);
  if (activeOmnitrix === undefined) return false;

  const previousMorphIds = readStoredMorphIds(activeOmnitrix.itemStack);
  activeOmnitrix.itemStack.addMorph(morph);
  if (JSON.stringify(readStoredMorphIds(activeOmnitrix.itemStack)) === JSON.stringify(previousMorphIds)) return false;

  activeOmnitrix.inventory.setItem(activeOmnitrix.slot, activeOmnitrix.itemStack);
  return true;
}

function isOmnitrixOwner(player) {
  return hasWornOmnitrix(player);
}
