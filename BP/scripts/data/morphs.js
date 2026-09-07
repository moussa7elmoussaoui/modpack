import minecraftMorphs from "./morphs/minecraft";
import dark7mcMorphs from "./morphs/dark7mc";

export const vanillaMorphEntityTypes = Object.keys(minecraftMorphs);
export const moddedMorphEntityTypes = Object.keys(dark7mcMorphs);

const morphs = { ...minecraftMorphs, ...dark7mcMorphs };

export function getMorphEntityType(entity) {
  const moddedMorphId = entity.getProperty("dark7mc:modded_morph_id");
  if (moddedMorphId > 0) return moddedMorphEntityTypes[moddedMorphId - 1];
  return vanillaMorphEntityTypes[entity.getProperty("dark7mc:vanilla_morph_id")];
}

export function setMorphEntityType(entity, entityType) {
  const moddedMorphId = moddedMorphEntityTypes.indexOf(entityType);
  if (moddedMorphId !== -1) {
    entity.setProperty("dark7mc:vanilla_morph_id", 0);
    entity.setProperty("dark7mc:modded_morph_id", moddedMorphId + 1);
    return;
  }

  const vanillaMorphId = vanillaMorphEntityTypes.indexOf(entityType);
  if (vanillaMorphId === -1) throw new RangeError("Unknown morph type: " + entityType);
  entity.setProperty("dark7mc:modded_morph_id", 0);
  entity.setProperty("dark7mc:vanilla_morph_id", vanillaMorphId);
}

export default morphs;
