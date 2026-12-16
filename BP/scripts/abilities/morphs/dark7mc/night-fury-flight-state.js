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
const TICKS_PER_SECOND = 20;
const HOVER_MAX_HORIZONTAL_SPEED = 4.0;
const GLIDE_DIVE_MIN_HORIZONTAL_SPEED = 16.0;
const HOVER_MIN_VERTICAL_SPEED = -1.0;
const DIVE_ENTER_MAX_VERTICAL_SPEED = -1.0;
const GLIDE_ENTER_MAX_VERTICAL_SPEED = 1.0;
const HOVER_EXIT_BLEND_TICKS = 0.2 * TICKS_PER_SECOND;
const FLIGHT_STATE_SYNC_BUFFER_TICKS = 2;
const GROUND_APPROACH_LOOKAHEAD_TICKS =
  HOVER_EXIT_BLEND_TICKS + CHECK_INTERVAL_TICKS + FLIGHT_STATE_SYNC_BUFFER_TICKS;
const MIN_HORIZONTAL_LOOKAHEAD_BLOCKS = 0.3;
const MAX_VERTICAL_LOOKAHEAD_BLOCKS = 32;
const MAX_HORIZONTAL_LOOKAHEAD_BLOCKS = 6;

const TICKS_PER_SECOND_SQ = TICKS_PER_SECOND ** 2;
const HOVER_MAX_SPEED_SQ = HOVER_MAX_HORIZONTAL_SPEED ** 2;
const GLIDE_DIVE_MIN_SPEED_SQ = GLIDE_DIVE_MIN_HORIZONTAL_SPEED ** 2;

const flightStates = new Map();

const PROBE_RADIUS_SQ = MAX_GROUND_PROBE_RADIUS ** 2;

function createGroundProbeColumns() {
  const range = Math.ceil(MAX_GROUND_PROBE_RADIUS);
  const columns = [];

  for (let dx = -range; dx <= range; dx++) {
    for (let dz = -range; dz <= range; dz++) {
      columns.push({ dx, dz, distanceSquared: dx * dx + dz * dz });
    }
  }

  columns.sort((a, b) => a.distanceSquared - b.distanceSquared);
  return columns;
}

const GROUND_PROBE_COLUMNS = createGroundProbeColumns();
const PROBE_COLUMN_DX = GROUND_PROBE_COLUMNS.map((column) => column.dx);
const PROBE_COLUMN_DZ = GROUND_PROBE_COLUMNS.map((column) => column.dz);
const PROBE_COLUMN_COUNT = GROUND_PROBE_COLUMNS.length;

const RAY_DIRECTION = { x: 0, y: -1, z: 0 };
const rayOrigin = { x: 0, y: 0, z: 0 };
const rayOptions = {
  includeLiquidBlocks: false,
  includePassableBlocks: false,
  usePreciseRaycast: true,
  maxDistance: 0
};

function setNightFuryFlightState(player, flightState) {
  player.setProperty(NIGHT_FURY_FLIGHT_STATE_PROPERTY, flightState);
  flightStates.set(player.id, flightState);
}

function getNightFuryFlightState(player) {
  const storedState = player.getProperty(NIGHT_FURY_FLIGHT_STATE_PROPERTY);
  return Number.isInteger(storedState) && storedState >= FLIGHT_STATE.NONE && storedState <= FLIGHT_STATE.DIVING
    ? storedState
    : FLIGHT_STATE.NONE;
}

function getNextNightFuryFlightState(currentState, horizontalSpeedSq, verticalSpeed, nearGround) {
  const canHover = !nearGround
    && horizontalSpeedSq < HOVER_MAX_SPEED_SQ
    && verticalSpeed > HOVER_MIN_VERTICAL_SPEED;

  if (currentState === FLIGHT_STATE.HOVERING && nearGround) return FLIGHT_STATE.FLYING;
  if (canHover) return FLIGHT_STATE.HOVERING;

  const isFast = horizontalSpeedSq >= GLIDE_DIVE_MIN_SPEED_SQ;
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

function hasGroundWithinProbeRange(dimension, x, z, startY, maxDistance, skipX, skipZ) {
  const baseX = Math.floor(x) + 0.5;
  const baseZ = Math.floor(z) + 0.5;
  const hasSkipPoint = skipX !== undefined;

  rayOptions.maxDistance = maxDistance;
  rayOrigin.y = startY;

  for (let i = 0; i < PROBE_COLUMN_COUNT; i++) {
    const columnX = baseX + PROBE_COLUMN_DX[i];
    const columnZ = baseZ + PROBE_COLUMN_DZ[i];
    const dx = columnX - x;
    const dz = columnZ - z;
    if (dx * dx + dz * dz > PROBE_RADIUS_SQ) continue;

    if (hasSkipPoint) {
      const skipDx = columnX - skipX;
      const skipDz = columnZ - skipZ;
      if (skipDx * skipDx + skipDz * skipDz <= PROBE_RADIUS_SQ) continue;
    }

    rayOrigin.x = columnX;
    rayOrigin.z = columnZ;
    if (dimension.getBlockFromRay(rayOrigin, RAY_DIRECTION, rayOptions) !== undefined) return true;
  }

  return false;
}

function isNightFuryNearGround(player, velocity) {
  const location = player.location;
  const dimension = player.dimension;
  const { min, max } = dimension.heightRange;

  const requestedStartY = location.y + GROUND_RAY_START_OFFSET;
  const startY = Math.min(requestedStartY, max - 0.01);
  if (startY < min + 1) return true;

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
  const maxDistance = Math.min(requestedDistance, startY - min);

  if (hasGroundWithinProbeRange(dimension, location.x, location.z, startY, maxDistance)) return true;

  const horizontalLookahead = Math.sqrt(velocity.x * velocity.x + velocity.z * velocity.z)
    * GROUND_APPROACH_LOOKAHEAD_TICKS;
  if (horizontalLookahead < MIN_HORIZONTAL_LOOKAHEAD_BLOCKS) return false;

  const boundedHorizontalLookahead = Math.min(MAX_HORIZONTAL_LOOKAHEAD_BLOCKS, horizontalLookahead);
  const lookaheadScale = boundedHorizontalLookahead / horizontalLookahead;
  const lookaheadX = location.x + velocity.x * GROUND_APPROACH_LOOKAHEAD_TICKS * lookaheadScale;
  const lookaheadZ = location.z + velocity.z * GROUND_APPROACH_LOOKAHEAD_TICKS * lookaheadScale;

  return hasGroundWithinProbeRange(
    dimension, lookaheadX, lookaheadZ, startY, maxDistance, location.x, location.z
  );
}

function shouldCheckNightFuryNearGround(flightState, horizontalSpeedSq) {
  return flightState === FLIGHT_STATE.HOVERING
    || horizontalSpeedSq < HOVER_MAX_SPEED_SQ;
}

function updateNightFuryFlightState(player) {
  let currentState = flightStates.get(player.id);
  if (currentState === undefined) {
    currentState = getNightFuryFlightState(player);
    flightStates.set(player.id, currentState);
  }

  let nextState = FLIGHT_STATE.NONE;

  if (getMorphEntityType(player) === NIGHT_FURY && !player.isOnGround && !player.isSleeping) {
    const velocity = player.getVelocity();
    const horizontalSpeedSq = (velocity.x * velocity.x + velocity.z * velocity.z) * TICKS_PER_SECOND_SQ;
    const verticalSpeed = velocity.y * TICKS_PER_SECOND;
    const nearGround = shouldCheckNightFuryNearGround(currentState, horizontalSpeedSq)
      && isNightFuryNearGround(player, velocity);

    nextState = getNextNightFuryFlightState(currentState, horizontalSpeedSq, verticalSpeed, nearGround);
  }

  if (nextState !== currentState) setNightFuryFlightState(player, nextState);
}

world.afterEvents.playerLeave.subscribe(({ playerId }) => {
  flightStates.delete(playerId);
});

system.runInterval(() => {
  for (const player of world.getPlayers()) updateNightFuryFlightState(player);
}, CHECK_INTERVAL_TICKS);
