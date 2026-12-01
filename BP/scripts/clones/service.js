import { EntityComponentTypes, EntityDamageCause, GameMode, Player, system, world } from "@minecraft/server";
import * as GameTest from "@minecraft/server-gametest";
import {
  findActiveOmnitrix, handleOmnitrixUse, isHiddenSpecialMorph, requestSimulatedPlayerMorph
} from "../components/items/omnitrix";
import { getMorphMenuMorphIds } from "../components/items/morph-menu";
import { Morph } from "../morph/class";
import { LocalizedError } from "../utils/messages";
import { simulatedPlayerChat } from "../utils/simulated-player-chat.js";
import { cloneLine } from "./personality";
import { runCloneTurn } from "./behavior";
import { tryJumpReset } from "./combat";
import { newBrain, stopActions } from "./movement";
import { clearTarget } from "./targets";
import { clearCarriedGear, enderOf, inventoryEntries, inventoryOf, selectSlot } from "./inventory";
import {
  blockPosition, cloneName, cloneSlot, CLONE_COUNT, CLONE_TAG, distanceSquared, eligibleCloneCount, LEVELS_PER_CLONE,
  matchesAttackTarget, OVERWORLD, OWNER_NAME, RESPAWN_TICKS
} from "./model";
import { checkStorage, restoreCloneEnder, restoreCloneGear, saveCloneEnder, saveCloneGear } from "./storage";
import { entityCrowding, uncrowdedSpot } from "./terrain";

const SAVE_KEY = "dark7mc:urban_clones_v1";
const INVSEE_ACTIVE = "dark7mc:invsee_active";
const SAVE_INTERVAL = 400;
const XP_LIMIT = 2 ** 24;
const DANGER_MEMORY_MS = 3 * 60 * 1000;
const DANGER_MEMORY_MAX = 6;
const PAIN_CHAT_COOLDOWN = 14 * 1000;
const live = new Map();
const spawnRetries = new Map();
let state;
let loaded = false;
let owner;
let storageState;
let retryStorageAt = 0;
let nextSpawnAt = 0;
let lastClockTick;
let turnIndex = 0;
let lastRuntimeError;
let nextReturnedGreetingAt = 0;
let nextReactionChatAt = 0;

function emptyState() {
  return { unlockedCount: 0, roster: Array.from({ length: CLONE_COUNT }, () => ({ remaining: 0, dangerSpots: [] })) };
}

function saveState(nextState = state) {
  world.setDynamicProperty(SAVE_KEY, JSON.stringify(nextState));
  state = nextState;
}

function readState() {
  const saved = world.getDynamicProperty(SAVE_KEY);
  if (saved === undefined) return emptyState();
  const { unlockedCount = 0, roster } = JSON.parse(saved);
  if (!Array.isArray(roster) || roster.length !== CLONE_COUNT ||
    !Number.isInteger(unlockedCount) || unlockedCount < 0 || unlockedCount > CLONE_COUNT) {
    throw new Error("Invalid clone roster.");
  }
  const now = Date.now();
  const normalizedRoster = roster.map(record => ({
    ...record,
    dangerSpots: (Array.isArray(record?.dangerSpots) ? record.dangerSpots : [])
      .filter(spot => Number.isFinite(spot?.x) && Number.isFinite(spot?.y) && Number.isFinite(spot?.z) &&
        typeof spot.dimension === "string" && Number.isFinite(spot.at) &&
        now - spot.at >= 0 && now - spot.at <= DANGER_MEMORY_MS)
      .slice(-DANGER_MEMORY_MAX)
  }));
  return { unlockedCount, roster: normalizedRoster };
}

export function isOwner(player) {
  return player instanceof Player && player.isValid && player.name === OWNER_NAME;
}

export function hasAvailableClone(player) {
  return isOwner(player) && [...live.values()].some(actor => isAlive(actor.player));
}

export function requireCloneAccess(player, slot = 1) {
  if (!isOwner(player)) throw new LocalizedError("clones.error.owner");
  if (!Number.isInteger(slot) || slot < 1 || slot > CLONE_COUNT) throw new LocalizedError("clones.error.number");
  if (slot > (state?.unlockedCount ?? 0)) {
    throw new LocalizedError("clones.error.locked", [slot * LEVELS_PER_CLONE, `clone ${slot}`]);
  }
}

function isAlive(player) {
  return player?.isValid === true && (player.getComponent(EntityComponentTypes.Health)?.currentValue ?? 0) > 0;
}

function speakThroughAvailableClone(message) {
  const actor = [...live.values()].find(candidate => isAlive(candidate.player));
  if (!actor) return;
  try {
    simulatedPlayerChat(actor.player, message);
  } catch (error) {
    console.warn(`[Clones] Could not send clone notice: ${String(error?.message ?? error)}`);
  }
}

function canWork(player) {
  return isAlive(player) && player.dimension.id === OVERWORLD && player.getGameMode() !== GameMode.Spectator;
}

function showRuntimeError(error) {
  const message = String(error?.message ?? error);
  if (message === lastRuntimeError) return;
  lastRuntimeError = message;
  console.warn(`[Clones] ${message}`);
  speakThroughAvailableClone("I hit a problem on our end. Please try again in a moment.");
}

function startStorage() {
  if (storageState || system.currentTick < retryStorageAt) return;
  if (typeof GameTest.spawnSimulatedPlayer !== "function") {
    showRuntimeError(new Error("This Bedrock build does not expose standalone simulated players."));
    retryStorageAt = system.currentTick + 200;
    return;
  }
  try {
    checkStorage();
    storageState = "ready";
  } catch (error) {
    retryStorageAt = system.currentTick + 200;
    showRuntimeError(error);
  }
}

function newActor(slot, player) {
  const brain = newBrain();
  const now = Date.now();
  brain.ownerWasNear = false;
  brain.ownerAwayAt = now;
  brain.dangerSpots = (getRecord(slot).dangerSpots ?? [])
    .filter(spot => now - spot.at <= DANGER_MEMORY_MS)
    .map(spot => ({
      ...spot,
      untilTick: system.currentTick + Math.ceil((DANGER_MEMORY_MS - (now - spot.at)) / 50)
    }));
  return { slot, player, brain, saveAt: system.currentTick + SAVE_INTERVAL, nextWarning: 0, paused: false };
}

function rememberDanger(actor) {
  const { player, slot, brain } = actor;
  const now = Date.now();
  const position = blockPosition(player.location);
  const dimension = player.dimension.id;
  const memory = (getRecord(slot).dangerSpots ?? []).filter(spot => now - spot.at <= DANGER_MEMORY_MS);
  const sameArea = memory.findIndex(spot => spot.dimension === dimension && distanceSquared(spot, position) <= 6 ** 2);
  if (sameArea !== -1) memory.splice(sameArea, 1);
  memory.push({ ...position, dimension, at: now });
  const dangerSpots = memory.slice(-DANGER_MEMORY_MAX);
  getRecord(slot).dangerSpots = dangerSpots;
  brain.dangerSpots = dangerSpots.map(spot => ({
    ...spot,
    untilTick: system.currentTick + Math.ceil((DANGER_MEMORY_MS - (now - spot.at)) / 50)
  }));
  saveState();
}

function noticeOwnerReturn(actor, record, order) {
  const { player, brain, slot } = actor;
  const now = Date.now();
  const near = owner?.isValid && player.dimension.id === owner.dimension.id &&
    distanceSquared(player.location, owner.location) <= 8 ** 2;
  if (!near) {
    brain.ownerWasNear = false;
    brain.ownerAwayAt ??= now;
    return;
  }
  if (brain.ownerWasNear) return;

  const awayFor = now - (brain.ownerAwayAt ?? now);
  brain.ownerWasNear = true;
  brain.ownerAwayAt = undefined;
  if (order || awayFor < 60_000 || now < nextReturnedGreetingAt || now - (record.lastReturnedGreetingAt ?? 0) < 5 * 60_000) return;

  record.lastReturnedGreetingAt = now;
  nextReturnedGreetingAt = now + 15_000;
  saveState();
  simulatedPlayerChat(player, cloneLine(slot, "returned"));
}

function getRecord(slot) {
  return state.roster[slot - 1];
}

function checkpoint(actor) {
  if (storageState !== "ready" || !isAlive(actor.player)) return;
  const { player, slot } = actor;
  const record = getRecord(slot);
  const gear = saveCloneGear(slot, record.gear, player);
  const ender = saveCloneEnder(slot, record.ender, player);
  Object.assign(record, {
    gear, ender, position: player.location, xp: player.getTotalXp(), morph: player.getMorph()?.toString()
  });
  actor.saveAt = system.currentTick + SAVE_INTERVAL;
  saveState();
}

function retryCheckpoint(actor) {
  try {
    checkpoint(actor);
  } catch (error) {
    actor.saveAt = system.currentTick + 100;
    showRuntimeError(error);
  }
}

function addSavedXp(player, xp) {
  for (let left = xp; left > 0; left -= XP_LIMIT) player.addExperience(Math.min(left, XP_LIMIT));
}

function spawnPosition(slot, record) {
  const { dimension, location } = owner;
  const preferred = record.position && distanceSquared(record.position, location) <= 28 ** 2 ? record.position : location;
  const result = uncrowdedSpot(dimension, preferred, entityCrowding(dimension, preferred, undefined, 10), { radius: 5 });
  if (result) return result;
  if (preferred !== location) {
    const fallback = uncrowdedSpot(dimension, location, entityCrowding(dimension, location, undefined, 10), { radius: 5 });
    if (fallback) return fallback;
  }
  throw new Error(`No safe spawn position for clone ${slot}.`);
}

function spawnClone(slot, record) {
  const position = spawnPosition(slot, record);
  const dimension = owner.dimension;
  const name = cloneName(slot);
  const player = GameTest.spawnSimulatedPlayer({ ...position, dimension }, name, GameMode.Survival);
  try {
    if (player.name !== name) throw new Error(`Bedrock returned "${player.name}" when spawning "${name}".`);
    if (!inventoryOf(player) || !enderOf(player)) throw new Error("Simulated players need native inventory and Ender Chest access.");
    player.addTag(CLONE_TAG);
    clearCarriedGear(player);
    player.resetLevel();
    restoreCloneEnder(slot, record.ender, player);
    if (record.spawned) {
      restoreCloneGear(slot, record.gear, player);
      addSavedXp(player, record.xp ?? 0);
    }
    const heldMorph = record.spawned && record.morph && findActiveOmnitrix(player);
    const morph = heldMorph
      ? Morph.parse(record.morph, { allowOmnitrix: true })
      : new Morph("minecraft:player", {}, player.name);
    player.setMorph(morph, { showEffects: false, soulSwitch: false, force: true });
    player.setDynamicProperty("isInitialized", true);
    live.set(slot, newActor(slot, player));
    record.spawned = true;
    record.position = position;
    saveState();
    lastRuntimeError = undefined;
  } catch (error) {
    live.delete(slot);
    if (player.isValid) player.disconnect();
    throw error;
  }
}

function park(actor) {
  const { player, slot, brain } = actor;
  clearTarget(brain);
  if (!isAlive(player)) return;
  stopActions(player, brain);
  checkpoint(actor);
  player.disconnect();
  live.delete(slot);
}

function updateRoster() {
  const players = world.getAllPlayers();
  owner = players.find(isOwner);
  const previousCount = state.unlockedCount;
  if (previousCount < CLONE_COUNT && isAlive(owner) && owner.level >= (previousCount + 1) * LEVELS_PER_CLONE) {
    const count = eligibleCloneCount(owner.level, owner.getMorph());
    if (count > previousCount) {
      saveState({ ...state, unlockedCount: count });
      const unlocked = count === previousCount + 1
        ? `clone ${count}`
        : `clones ${previousCount + 1} through ${count}`;
      owner.sendMessage(`Unlocked ${unlocked}.`);
    }
  }
  if (!state.unlockedCount) return;

  const now = system.currentTick;
  const elapsed = now - (lastClockTick ?? now);
  lastClockTick = now;
  let clockChanged = false;
  for (const record of state.roster) {
    if (!record.remaining) continue;
    record.remaining = Math.max(0, record.remaining - elapsed);
    clockChanged = true;
  }
  if (clockChanged) saveState();

  for (const player of players) {
    if (!(player instanceof GameTest.SimulatedPlayer) || !player.hasTag(CLONE_TAG)) continue;
    const slot = cloneSlot(player.name);
    if (!slot) continue;
    const record = getRecord(slot);
    if (slot > state.unlockedCount || !record.spawned || record.remaining > 0) {
      player.disconnect();
    } else if (!live.has(slot) && isAlive(player)) {
      live.set(slot, newActor(slot, player));
    }
  }

  if (canWork(owner) || live.size) startStorage();
  if (storageState !== "ready") return;
  if (!isOwner(owner)) {
    const actor = live.values().next().value;
    if (actor) park(actor);
    return;
  }
  if (!canWork(owner) || now < nextSpawnAt) return;
  const nextSlot = state.roster.findIndex((record, index) =>
    index < state.unlockedCount && !record.remaining && !live.has(index + 1) && (spawnRetries.get(index + 1) ?? 0) <= now
  ) + 1;
  if (!nextSlot) return;
  nextSpawnAt = now + 20;
  try {
    spawnClone(nextSlot, getRecord(nextSlot));
    spawnRetries.delete(nextSlot);
  } catch (error) {
    spawnRetries.set(nextSlot, now + 100);
    showRuntimeError(error);
  }
}

function updateActor(actor) {
  const { player, brain, slot } = actor;
  if (!player.isValid) {
    clearTarget(brain);
    live.delete(slot);
    return;
  }
  if (!isAlive(player)) {
    handleDeath(actor);
    return;
  }
  if (!canWork(owner) || player.dimension.id !== OVERWORLD || actor.paused || player.getDynamicProperty(INVSEE_ACTIVE) === true) {
    if (!actor.wasPaused) stopActions(player, brain);
    actor.wasPaused = true;
    return;
  }
  actor.wasPaused = false;
  if (system.currentTick >= actor.saveAt) retryCheckpoint(actor);
  if (system.currentTick < (actor.retryAt ?? 0)) return;
  const record = getRecord(slot);
  const orderAtTurnStart = record.order;
  let result;
  try {
    result = runCloneTurn(player, owner, record.order, brain, {
      changed: saveState,
      dirty: () => { actor.saveAt = Math.min(actor.saveAt, system.currentTick + 40); },
      checkpoint: () => checkpoint(actor)
    });
  } catch (error) {
    const detail = String(error?.message ?? error).replace(/\s+/g, " ").slice(0, 120);
    console.warn(`[Clones] Clone ${slot} order failed: ${detail}`);
    result = { problem: "I couldn't start moving or working on that order" };
  }
  const { complete, problem } = result ?? {};
  brain.problem = problem;
  if (complete) {
    record.order = undefined;
    brain.status = "Waiting";
    brain.recentWork = complete;
    clearTarget(brain);
    stopActions(player, brain);
    retryCheckpoint(actor);
    saveState();
    simulatedPlayerChat(player, cloneLine(slot, "completed", { text: complete.replace(/[.!?]+$/, "") }));
  } else if (problem) {
    brain.status = problem;
    clearTarget(brain);
    stopActions(player, brain);
    actor.retryAt = system.currentTick + 100;
    if (system.currentTick >= actor.nextWarning) {
      simulatedPlayerChat(player, cloneLine(slot, "stuck", { text: problem.replace(/[.!?]+$/, "") }));
      actor.nextWarning = system.currentTick + 600;
    }
  }
  noticeOwnerReturn(actor, record, orderAtTurnStart);
}

function handleDeath(actor) {
  const { slot, player, brain } = actor;
  const record = getRecord(slot);
  if (live.get(slot) !== actor) return;
  live.delete(slot);
  clearTarget(brain);
  if (storageState === "ready" && player.isValid) {
    try {
      record.ender = saveCloneEnder(slot, record.ender, player);
    } catch (error) {
      showRuntimeError(error);
    }
  }
  Object.assign(record, {
    remaining: RESPAWN_TICKS, spawned: false, order: undefined,
    position: undefined, gear: undefined, morph: undefined, xp: 0
  });
  if (lastClockTick !== undefined) {
    record.remaining += system.currentTick - lastClockTick;
  }
  saveState();
  speakThroughAvailableClone(`Clone ${slot} died and will return in three Minecraft days.`);
  system.run(() => { if (player.isValid) player.disconnect(); });
}

world.afterEvents.worldLoad.subscribe(() => {
  try {
    state = readState();
    loaded = true;
  } catch (error) {
    showRuntimeError(error);
  }
});

world.afterEvents.entityDie.subscribe(({ deadEntity }) => {
  for (const actor of live.values()) {
    if (actor.player.id !== deadEntity.id) continue;
    handleDeath(actor);
    break;
  }
});

world.afterEvents.entityHurt.subscribe(({ damageSource, hurtEntity }) => {
  const attacker = damageSource.damagingEntity;
  for (const actor of live.values()) {
    if (actor.player.id !== hurtEntity.id) continue;
    const { brain, player, slot } = actor;
    brain.lastThreatId = attacker?.id;
    brain.lastThreatAt = system.currentTick;
    if (system.currentTick >= (brain.nextDangerMemoryAt ?? 0)) {
      try {
        rememberDanger(actor);
        brain.nextDangerMemoryAt = system.currentTick + 20;
      } catch (error) {
        showRuntimeError(error);
      }
    }
    const now = Date.now();
    if (!actor.paused && now >= (brain.nextPainLineAt ?? 0) && now >= nextReactionChatAt) {
      const health = player.getComponent(EntityComponentTypes.Health);
      const badlyHurt = health && health.currentValue <= health.effectiveMax * 0.35;
      simulatedPlayerChat(player, cloneLine(slot, badlyHurt ? "injured" : "hurt"));
      brain.nextPainLineAt = now + PAIN_CHAT_COOLDOWN;
      nextReactionChatAt = now + 1500;
    }
    if (damageSource.cause === EntityDamageCause.entityAttack && attacker instanceof Player) {
      const order = getRecord(slot).order;
      if (order?.kind === "attack" && brain.attackTargetId === attacker.id && matchesAttackTarget(attacker, order)) {
        tryJumpReset(player, brain);
      }
    }
    break;
  }
});

system.runInterval(() => {
  if (!loaded) return;
  try {
    if (system.currentTick % 20 === 0) updateRoster();
    const actors = [...live.values()];
    if (!actors.length) {
      turnIndex = 0;
      return;
    }
    turnIndex %= actors.length;
    const actor = actors[turnIndex];
    turnIndex = (turnIndex + 1) % actors.length;
    if (actor) updateActor(actor);
  } catch (error) {
    showRuntimeError(error);
  }
}, 1);

function requireActor(viewer, slot) {
  requireCloneAccess(viewer, slot);
  const actor = live.get(slot);
  if (!actor || !isAlive(actor.player)) throw new LocalizedError("clones.error.unavailable");
  return actor;
}

function normalizeMorphName(value) {
  return String(value ?? "").trim().toLowerCase().replaceAll("_", " ").replace(/\s+/g, " ");
}

function singularMorphType(value) {
  const plurals = { wolves: "wolf", witches: "witch", foxes: "fox" };
  const normalized = normalizeMorphName(value);
  return plurals[normalized] ?? (normalized.endsWith("s") && !normalized.endsWith("ss")
    ? normalized.slice(0, -1)
    : normalized);
}

function findRequestedMorphId(morphIds, targetName) {
  const selector = String(targetName ?? "").trim().toLowerCase();
  const exactId = morphIds.find(morphId => morphId.toLowerCase() === selector);
  if (exactId) return exactId;

  const playerRequest = /^(?:player)\s+(?:(?:named|called)\s+)?(.+)$/.exec(selector);
  const entityRequest = /^(?:mob|entity|creature)\s+(?:(?:named|called)\s+)?(.+)$/.exec(selector);
  const name = normalizeMorphName(playerRequest?.[1] ?? entityRequest?.[1] ?? selector);

  if (playerRequest) {
    return morphIds.find(morphId => {
      const morph = Morph.parse(morphId, { allowOmnitrix: true });
      return morph.entityType === "minecraft:player" && normalizeMorphName(morph.playerName) === name;
    });
  }

  const entityId = morphIds.find(morphId => {
    const morph = Morph.parse(morphId, { allowOmnitrix: true });
    if (morph.entityType === "minecraft:player") return false;
    const entityType = morph.entityType.toLowerCase();
    if (name.includes(":")) {
      const separator = name.indexOf(":");
      const requestedNamespace = name.slice(0, separator);
      const requestedType = name.slice(separator + 1);
      const typeSeparator = entityType.indexOf(":");
      return entityType.slice(0, typeSeparator) === requestedNamespace &&
        singularMorphType(entityType.slice(typeSeparator + 1)) === singularMorphType(requestedType);
    }
    return singularMorphType(entityType.slice(entityType.indexOf(":") + 1)) === singularMorphType(name);
  });
  if (entityId || entityRequest) return entityId;

  return morphIds.find(morphId => {
    const morph = Morph.parse(morphId, { allowOmnitrix: true });
    return morph.entityType === "minecraft:player" && normalizeMorphName(morph.playerName) === name;
  });
}

export function rosterFor(viewer) {
  requireCloneAccess(viewer);
  return state.roster.map((record, index) => {
    const slot = index + 1;
    if (slot > state.unlockedCount) return { slot, ready: false, status: `Unlocks at level ${slot * LEVELS_PER_CLONE}` };
    const actor = live.get(slot);
    const ready = isAlive(actor?.player);
    const seconds = Math.ceil(record.remaining / 20);
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    const respawnIn = [
      minutes ? `${minutes} minute${minutes === 1 ? "" : "s"}` : undefined,
      remainingSeconds ? `${remainingSeconds} second${remainingSeconds === 1 ? "" : "s"}` : undefined
    ].filter(Boolean).join(" and ");
    return {
      slot, ready, dead: seconds > 0, respawnIn,
      status: ready ? actor.brain.status : seconds > 0 ? undefined : "Waiting to spawn"
    };
  });
}

export function assignOrder(viewer, slot, order) {
  const actor = requireActor(viewer, slot);
  if (!canWork(viewer) || actor.player.dimension.id !== OVERWORLD) throw new LocalizedError("clones.error.overworld");
  const record = getRecord(slot);
  clearTarget(actor.brain);
  stopActions(actor.player, actor.brain);
  actor.brain = newBrain();
  actor.retryAt = undefined;
  actor.nextWarning = 0;
  record.order = order.kind === "stop" ? undefined : {
    ...order, anchor: order.kind === "stay" ? blockPosition(actor.player.location) : order.anchor
  };
  actor.brain.status = record.order ? "Order received" : "Waiting";
  saveState();
}

export function orderCloneMorph(viewer, slot, targetName) {
  const actor = requireActor(viewer, slot);
  if (!canWork(viewer) || actor.player.dimension.id !== OVERWORLD) {
    throw new LocalizedError("clones.error.overworld");
  }
  if (actor.paused || actor.player.getDynamicProperty(INVSEE_ACTIVE) === true) return { status: "busy" };

  const activeOmnitrix = findActiveOmnitrix(actor.player);
  if (activeOmnitrix === undefined) return { status: "no_omnitrix" };

  const itemSlot = activeOmnitrix.inventory.getSlot(activeOmnitrix.slot);
  const morphIds = getMorphMenuMorphIds(
    actor.player,
    itemSlot,
    activeOmnitrix.itemStack,
    morphId => isHiddenSpecialMorph(morphId, actor.player)
  );
  const morphId = findRequestedMorphId(morphIds, targetName);
  if (morphId === undefined) return { status: "unavailable" };
  if (!requestSimulatedPlayerMorph(actor.player, morphId)) return { status: "busy" };
  return { status: "started", morphId };
}

export function replyAsClone(viewer, slot, message) {
  simulatedPlayerChat(requireActor(viewer, slot).player, message);
}

export function cloneReport(viewer, slot) {
  const { player, brain, paused, wasPaused } = requireActor(viewer, slot);
  const health = player.getComponent(EntityComponentTypes.Health);
  return {
    status: brain.status,
    order: getRecord(slot).order,
    problem: brain.problem,
    recentWork: brain.recentWork,
    paused: paused || wasPaused,
    level: player.level,
    xp: player.getTotalXp(),
    health: health.currentValue,
    maxHealth: health.effectiveMax,
    hunger: player.getComponent(EntityComponentTypes.Hunger)?.currentValue,
    location: player.location,
    dimension: player.dimension.id,
    inventory: inventoryOf(player),
    enderChest: enderOf(player),
    omnitrix: !!findActiveOmnitrix(player)
  };
}

export function activateCloneOmnitrix(viewer, slot) {
  const actor = requireActor(viewer, slot);
  if (findActiveOmnitrix(actor.player)) return;
  const inventory = inventoryOf(actor.player);
  const candidate = inventoryEntries(inventory).find(({ item }) => item.typeId === "dark7mc:omnitrix");
  if (!candidate) throw new LocalizedError("clones.error.omnitrix");
  if (selectSlot(actor.player, inventory, candidate.slot) === undefined) throw new LocalizedError("clones.error.inventory");
  handleOmnitrixUse({ source: actor.player });
  if (!findActiveOmnitrix(actor.player)) throw new LocalizedError("clones.error.omnitrix");
  retryCheckpoint(actor);
}

export async function withCloneInventory(viewer, slot, action) {
  const actor = requireActor(viewer, slot);
  if (actor.paused || actor.player.getDynamicProperty(INVSEE_ACTIVE) === true) throw new LocalizedError("clones.error.busy");
  actor.paused = true;
  try {
    stopActions(actor.player, actor.brain);
    return await action(actor.player);
  } finally {
    actor.paused = false;
    retryCheckpoint(actor);
  }
}

export function collectCloneXp(viewer, slot) {
  requireCloneAccess(viewer, slot);
  const actors = slot === undefined ? live.values() : [requireActor(viewer, slot)];
  let collected = 0;
  for (const actor of actors) {
    if (!isAlive(actor.player)) continue;
    const clone = actor.player;
    while (true) {
      const cloneBefore = clone.getTotalXp();
      const amount = Math.min(cloneBefore, XP_LIMIT);
      if (!amount) break;
      const viewerBefore = viewer.getTotalXp();
      clone.addExperience(-amount);
      const debited = Math.max(0, cloneBefore - clone.getTotalXp());
      if (!debited) break;
      let credited = 0;
      try {
        viewer.addExperience(debited);
        credited = Math.min(debited, Math.max(0, viewer.getTotalXp() - viewerBefore));
      } finally {
        if (credited < debited) clone.addExperience(debited - credited);
        getRecord(actor.slot).xp = clone.getTotalXp();
        saveState();
      }
      collected += credited;
      if (debited < amount || credited < debited) break;
    }
  }
  return collected;
}
