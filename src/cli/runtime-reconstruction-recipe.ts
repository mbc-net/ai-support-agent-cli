import { readFile } from "node:fs/promises";

export interface ReconstructionRecipe {
  environmentId: string;
  baselineObservationId: string;
  baselineDigest: string;
  baseImageId: string;
  entrypoint: string;
  startup: string;
  workers: string;
  business: string;
}

export async function readReconstructionRecipe(
  path: string,
  environmentId: string,
  observationId: string,
): Promise<ReconstructionRecipe> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new Error("Invalid reconstruction recipe");
  const recipe = parsed as Record<string, unknown>;
  const {
    baselineDigest,
    baseImageId,
    entrypoint,
    startup,
    workers,
    business,
  } = recipe;
  if (
    recipe.environmentId !== environmentId ||
    !environmentId ||
    recipe.baselineObservationId !== observationId ||
    !/^[a-f0-9]{64}$/.test(observationId)
  ) {
    throw new Error(
      "Recipe does not match the selected environment and baseline observation",
    );
  }
  if (
    typeof baselineDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(baselineDigest) ||
    typeof baseImageId !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(baseImageId) ||
    typeof entrypoint !== "string" ||
    !entrypoint ||
    typeof startup !== "string" ||
    typeof workers !== "string" ||
    typeof business !== "string"
  ) {
    throw new Error("Invalid reconstruction recipe");
  }
  return {
    environmentId,
    baselineObservationId: observationId,
    baselineDigest,
    baseImageId,
    entrypoint,
    startup,
    workers,
    business,
  };
}
