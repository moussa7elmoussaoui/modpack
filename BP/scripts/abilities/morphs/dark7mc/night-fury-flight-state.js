import { system, world } from "@minecraft/server";
import { getMorphEntityType } from "../../../data/morphs";

const NIGHT_FURY = "dark7mc:night_fury";
const NIGHT_FURY_FLIGHT_STATE_PROPERTY = "dark7mc:night_fury_flight_state";
const FLIGHT_STATE = Object.freeze({
  NONE: 0,
  FLYING: 1,
  HOVERING: 2,
  GLIDING: 3,
  DIVING: 4
});
const CHECK_INTERVAL_TICKS = 1;
const HOVER_GROUND_CHECK_DEPTH = 1.8;
const GROUND_CLEARANCE_MARGIN = 0.1;
const GROUND_RAY_START_OFFSET = 0.1;
const MAX_GROUND_PROBE_RADIUS = 4.0;
const GROUND_PROBE_SPACING = 0.75;
const TICKS_PER_SECOND = 20;
const HOVER_MAX_HORIZONTAL_SPEED = 4.0;
const GLIDE_DIVE_MIN_HORIZONTAL_SPEED = 16.0;
const DIVE_ENTER_MAX_VERTICAL_SPEED = -1.0;
const GLIDE_ENTER_MAX_VERTICAL_SPEED = 1.0;
const HOVER_EXIT_BLEND_TICKS = 0.2 * TICKS_PER_SECOND;
const FLIGHT_STATE_SYNC_BUFFER_TICKS = 2;
const GROUND_APPROACH_LOOKAHEAD_TICKS =
  HOVER_EXIT_BLEND_TICKS + CHECK_INTERVAL_TICKS + FLIGHT_STATE_SYNC_BUFFER_TICKS;
const MAX_VERTICAL_LOOKAHEAD_BLOCKS = 32;
const MAX_HORIZONTAL_LOOKAHEAD_BLOCKS = 6;
const GROUND_PROBE_RAY_OPTIONS = {
  includeLiquidBlocks: false,
  includePassableBlocks: false,
  usePreciseRaycast: true
};

const flightStates = new Map();

function createGroundProbeOffsets() {
  const offsets = [];
  const maxIndex = Math.ceil(MAX_GROUND_PROBE_RADIUS / GROUND_PROBE_SPACING);
  const radiusSquared = MAX_GROUND_PROBE_RADIUS ** 2;

  for (let xIndex = -maxIndex; xIndex <= maxIndex; xIndex++) {
    for (let zIndex = -maxIndex; zIndex <= maxIndex; zIndex++) {
      const x = xIndex * GROUND_PROBE_SPACING;
      const z = zIndex * GROUND_PROBE_SPACING;

      if (x * x + z * z <= radiusSquared) offsets.push({ x, z });
    }
  }

  return offsets;
}

const GROUND_PROBE_OFFSETS = createGroundProbeOffsets();

function setNightFuryFlightState(player, flightState) {
  if (player.getProperty(NIGHT_FURY_FLIGHT_STATE_PROPERTY) !== flightState) {
    player.setProperty(NIGHT_FURY_FLIGHT_STATE_PROPERTY, flightState);
  }
}

function getNightFuryFlightState(player) {
  const storedState = player.getProperty(NIGHT_FURY_FLIGHT_STATE_PROPERTY);
  return Number.isInteger(storedState) && storedState >= FLIGHT_STATE.NONE && storedState <= FLIGHT_STATE.DIVING
    ? storedState
    : FLIGHT_STATE.NONE;
}

function getNextNightFuryFlightState(currentState, horizontalSpeed, verticalSpeed, nearGround) {
  const canHover = !nearGround
    && horizontalSpeed < HOVER_MAX_HORIZONTAL_SPEED;

  if (currentState === FLIGHT_STATE.HOVERING && nearGround) return FLIGHT_STATE.FLYING;
  if (canHover) return FLIGHT_STATE.HOVERING;

  const isFast = horizontalSpeed >= GLIDE_DIVE_MIN_HORIZONTAL_SPEED;
  const absVerticalSpeed = Math.abs(verticalSpeed);
  const canDive = isFast && verticalSpeed < DIVE_ENTER_MAX_VERTICAL_SPEED;
  const canGlide = isFast && absVerticalSpeed <= GLIDE_ENTER_MAX_VERTICAL_SPEED;

  if (currentState === FLIGHT_STATE.GLIDING) {
    if (canDive) return FLIGHT_STATE.DIVING;
    if (canGlide) return FLIGHT_STATE.GLIDING;
    return FLIGHT_STATE.FLYING;
  }

  if (currentState === FLIGHT_STATE.DIVING) {
    if (canGlide) return FLIGHT_STATE.GLIDING;
    if (canDive) return FLIGHT_STATE.DIVING;
    return FLIGHT_STATE.FLYING;
  }

  if (canDive) return FLIGHT_STATE.DIVING;
  if (canGlide) return FLIGHT_STATE.GLIDING;
  return FLIGHT_STATE.FLYING;
}

function getGroundRayBounds(dimension, location, velocity) {
  const { min, max } = dimension.heightRange;
  const requestedStartY = location.y + GROUND_RAY_START_OFFSET;

  if (requestedStartY < min + 1) return { nearGround: true };

  const startY = Math.min(requestedStartY, max - 0.01);
  if (startY < min + 1) return { nearGround: true };

  const verticalLookahead = Math.min(
    MAX_VERTICAL_LOOKAHEAD_BLOCKS,
    Math.max(0, -velocity.y) * GROUND_APPROACH_LOOKAHEAD_TICKS
  );
  const requestedDistance = HOVER_GROUND_CHECK_DEPTH
    + GROUND_CLEARANCE_MARGIN
    + GROUND_RAY_START_OFFSET
    + verticalLookahead
    + requestedStartY
    - startY;

  return {
    startY,
    maxDistance: Math.min(requestedDistance, startY - min)
  };
}

function hasGroundWithinProbeRange(dimension, location, startY, maxDistance) {
  const rayOptions = { ...GROUND_PROBE_RAY_OPTIONS, maxDistance };

  for (const offset of GROUND_PROBE_OFFSETS) {
    const hit = dimension.getBlockFromRay(
      {
        x: location.x + offset.x,
        y: startY,
        z: location.z + offset.z
      },
      { x: 0, y: -1, z: 0 },
      rayOptions
    );

    if (hit !== undefined) return true;
  }

  return false;
}

function isNightFuryNearGround(player, velocity) {
  const location = player.location;
  const dimension = player.dimension;
  const bounds = getGroundRayBounds(dimension, location, velocity);

  if (bounds.nearGround) return true;
  if (hasGroundWithinProbeRange(dimension, location, bounds.startY, bounds.maxDistance)) return true;

  const horizontalLookahead = Math.hypot(velocity.x, velocity.z) * GROUND_APPROACH_LOOKAHEAD_TICKS;
  if (horizontalLookahead < 0.3) return false;

  const boundedHorizontalLookahead = Math.min(MAX_HORIZONTAL_LOOKAHEAD_BLOCKS, horizontalLookahead);
  const lookaheadScale = boundedHorizontalLookahead / horizontalLookahead;
  const lookaheadLocation = {
    x: location.x + velocity.x * GROUND_APPROACH_LOOKAHEAD_TICKS * lookaheadScale,
    y: location.y,
    z: location.z + velocity.z * GROUND_APPROACH_LOOKAHEAD_TICKS * lookaheadScale
  };

  return hasGroundWithinProbeRange(dimension, lookaheadLocation, bounds.startY, bounds.maxDistance);
}

function shouldCheckNightFuryNearGround(flightState, horizontalSpeed) {
  return flightState === FLIGHT_STATE.HOVERING
    || horizontalSpeed < HOVER_MAX_HORIZONTAL_SPEED;
}

function updateNightFuryFlightState(player) {
  if (getMorphEntityType(player) !== NIGHT_FURY) {
    flightStates.delete(player.id);
    setNightFuryFlightState(player, FLIGHT_STATE.NONE);
    return;
  }

  let currentState = flightStates.get(player.id);
  if (currentState === undefined) {
    currentState = getNightFuryFlightState(player);
    flightStates.set(player.id, currentState);
  }

  if (player.isSleeping) {
    if (currentState !== FLIGHT_STATE.NONE) {
      setNightFuryFlightState(player, FLIGHT_STATE.NONE);
      flightStates.set(player.id, FLIGHT_STATE.NONE);
    }
    return;
  }

  const velocity = player.getVelocity();
  const horizontalSpeed = Math.hypot(velocity.x, velocity.z) * TICKS_PER_SECOND;
  const verticalSpeed = velocity.y * TICKS_PER_SECOND;
  const isOnGround = player.isOnGround;
  let nearGround = isOnGround;

  if (!isOnGround && shouldCheckNightFuryNearGround(currentState, horizontalSpeed)) {
    nearGround = isNightFuryNearGround(player, velocity);
  }

  const nextState = isOnGround
    ? FLIGHT_STATE.NONE
    : getNextNightFuryFlightState(currentState, horizontalSpeed, verticalSpeed, nearGround);

  if (nextState !== currentState) {
    setNightFuryFlightState(player, nextState);
    flightStates.set(player.id, nextState);
  }
}

system.runInterval(() => {
  const activePlayerIds = new Set();

  for (const player of world.getPlayers()) {
    activePlayerIds.add(player.id);
    updateNightFuryFlightState(player);
  }

  for (const playerId of flightStates.keys()) {
    if (!activePlayerIds.has(playerId)) flightStates.delete(playerId);
  }
}, CHECK_INTERVAL_TICKS);
